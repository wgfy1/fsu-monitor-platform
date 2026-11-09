/**
 * commStatusStream 单元测试
 *
 * 覆盖：
 *   1) Authorization 头、当前网关过滤、注释保活、close 中止且不再重连；
 *   2) 断线不改变状态；重连收到首帧后补拉一次（onReconnect）；
 *   3) 25 秒注释 ping 刷新 lastReceivedAt，60 秒无数据才触发重连；
 *   4) 10 秒建连超时后中止并进入退避重连；
 *   5) 401 清理登录态并停止重连；
 *   6) 403/404 等永久性 4xx 停止重连；
 *   7) 429/5xx 继续指数退避重连；
 *   8) 200 但非 SSE 响应停止重连；
 *   9) close 清理所有定时器与连接，卸载后不再重连；
 *  10) 建连卡住时 reconnectNow 强制中止并立即重建。
 */
import { openCommStatusStream } from '../commStatusStream';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ReadableStream } = require('stream/web');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { TextEncoder, TextDecoder } = require('util');

jest.mock('../../auth', () => ({
  getToken: () => 'token-1',
  clearAuth: jest.fn(),
}));

(global as any).TextDecoder = TextDecoder;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const mockedClearAuth = require('../../auth').clearAuth as jest.Mock;

interface FakeStream {
  stream: ReadableStream<Uint8Array>;
  push: (text: string) => void;
  close: () => void;
  abort: () => void;
}

function abortError(): Error {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

/** 可手动推送/关闭的 SSE 数据流；signal 中止时让 reader.read() reject */
function makeStream(signal?: AbortSignal): FakeStream {
  let controller: any;
  let aborted = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c: any) { controller = c; },
  });

  const abort = () => {
    if (aborted) return;
    aborted = true;
    try { controller.error(abortError()); } catch { /* 已关闭 */ }
  };
  signal?.addEventListener('abort', abort);

  return {
    stream,
    push: (text: string) => {
      if (aborted) return;
      try { controller.enqueue(new TextEncoder().encode(text)); } catch { /* 已关闭 */ }
    },
    close: () => {
      if (aborted) return;
      aborted = true;
      try { controller.close(); } catch { /* 已关闭 */ }
    },
    abort,
  };
}

function response(
  status = 200,
  body: ReadableStream<Uint8Array> | null = null,
  contentType = 'text/event-stream',
  envelope?: Record<string, unknown>,
) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? contentType : null,
    },
    body,
    // 平台错误响应约定：HTTP 200 + {code, message} 信封
    text: () => Promise.resolve(JSON.stringify(envelope ?? {})),
  };
}

const dataFrame = (deviceId: string, lastHeartbeatAt: number) =>
  `event: comm-status\ndata: ${JSON.stringify({
    deviceId,
    lastHeartbeatAt,
    subDevices: [{ devId: '1', devName: null, status: 'online', lastHeartbeatAt }],
  })}\n\n`;

const flush = async (n = 20) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

describe('openCommStatusStream', () => {
  let fetchMock: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    jest.useRealTimers();
    window.history.replaceState({}, '', '/');
  });

  it('携带鉴权头、只处理当前网关数据，close 后中止且不再重连', async () => {
    let fake!: FakeStream;
    fetchMock.mockImplementationOnce((_url: string, init: any) => {
      fake = makeStream(init.signal);
      return Promise.resolve(response(200, fake.stream));
    });

    const onStatus = jest.fn();
    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus });
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/devices/GW-1/sub-device-comm-status/stream');
    expect(init.headers.Authorization).toBe('Bearer token-1');
    expect(url).not.toContain('token');

    // 当前网关：更新
    fake.push(dataFrame('GW-1', 1));
    await flush();
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(onStatus.mock.calls[0][0].deviceId).toBe('GW-1');

    // 保活注释 + 其它网关：忽略
    fake.push(': ping\n\n');
    fake.push(dataFrame('GW-2', 2));
    await flush();
    expect(onStatus).toHaveBeenCalledTimes(1);

    handle.close();
    expect(init.signal.aborted).toBe(true);
    await flush();

    // 主动关闭后即便推进到退避上限也不再发起连接
    jest.advanceTimersByTime(120000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('断线不改变状态；重连收到首帧后补拉一次（onReconnect）', async () => {
    let first!: FakeStream;
    let second!: FakeStream;
    fetchMock
      .mockImplementationOnce((_url: string, init: any) => {
        first = makeStream(init.signal);
        return Promise.resolve(response(200, first.stream));
      })
      .mockImplementationOnce((_url: string, init: any) => {
        second = makeStream(init.signal);
        return Promise.resolve(response(200, second.stream));
      });

    const onStatus = jest.fn();
    const onReconnect = jest.fn();
    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus, onReconnect });
    await flush();

    first.push(dataFrame('GW-1', 1));
    await flush();
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(onReconnect).not.toHaveBeenCalled();

    // 服务端断开：不得调用 onStatus（不能把设备标记为离线）
    first.close();
    await flush();
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 1 秒退避后重连
    jest.advanceTimersByTime(1000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 重连收到首帧：更新状态 + 通知页面补拉一次完整状态
    second.push(dataFrame('GW-1', 2));
    await flush();
    expect(onStatus).toHaveBeenCalledTimes(2);
    expect(onReconnect).toHaveBeenCalledTimes(1);

    handle.close();
    await flush();
  });

  it('25 秒注释 ping 刷新活跃时间，60 秒无数据才重连', async () => {
    let first!: FakeStream;
    let second!: FakeStream;
    fetchMock
      .mockImplementationOnce((_url: string, init: any) => {
        first = makeStream(init.signal);
        return Promise.resolve(response(200, first.stream));
      })
      .mockImplementationOnce((_url: string, init: any) => {
        second = makeStream(init.signal);
        return Promise.resolve(response(200, second.stream));
      });

    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus: jest.fn() });
    await flush();

    first.push(dataFrame('GW-1', 1));
    await flush();

    // t=25s：服务端发送注释 ping
    jest.advanceTimersByTime(25000);
    first.push(': ping\n\n');
    await flush();

    // t=65s：距上次数据/ ping 仅 40s，不应重连
    // （若 ping 未刷新 lastReceivedAt，t=60s 就会触发）
    jest.advanceTimersByTime(40000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // t=90s：距 ping 已 65s，看门狗中止；
    // 中止的 Promise 清理在假时钟推进后才执行，退避 1 秒再重连
    jest.advanceTimersByTime(25000);
    await flush();
    jest.advanceTimersByTime(1000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    handle.close();
    await flush();
  });

  it('10 秒建连超时后中止并进入退避重连', async () => {
    let firstSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url: string, init: any) => {
      firstSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(abortError()));
      });
    });

    let second!: FakeStream;
    fetchMock.mockImplementationOnce((_url: string, init: any) => {
      second = makeStream(init.signal);
      return Promise.resolve(response(200, second.stream));
    });

    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus: jest.fn() });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(10000);
    await flush();
    expect(firstSignal?.aborted).toBe(true);

    // 退避 1 秒后重连
    jest.advanceTimersByTime(1000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    handle.close();
    await flush();
  });

  it('401 清理登录态并停止重连', async () => {
    window.history.replaceState({}, '', '/login'); // 避免 jsdom 真实跳转
    fetchMock.mockResolvedValueOnce(response(401, null));

    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus: jest.fn() });
    await flush();

    expect(mockedClearAuth).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(120000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    handle.close();
  });

  [403, 404].forEach((status) => {
    it(`${status} 永久性错误停止自动重连`, async () => {
      fetchMock.mockResolvedValueOnce(response(status, null));

      const onStatus = jest.fn();
      const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus });
      await flush();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onStatus).not.toHaveBeenCalled();

      jest.advanceTimersByTime(120000);
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      handle.close();
    });
  });

  it('429/5xx 继续指数退避重连', async () => {
    let third!: FakeStream;
    fetchMock
      .mockResolvedValueOnce(response(429, null))
      .mockResolvedValueOnce(response(500, null))
      .mockImplementationOnce((_url: string, init: any) => {
        third = makeStream(init.signal);
        return Promise.resolve(response(200, third.stream));
      });

    const onStatus = jest.fn();
    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 429 → 1s 后重试
    jest.advanceTimersByTime(1000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 500 → 2s 后重试
    jest.advanceTimersByTime(2000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    third.push(dataFrame('GW-1', 1));
    await flush();
    expect(onStatus).toHaveBeenCalledTimes(1);

    handle.close();
    await flush();
  });

  it('200 但非 text/event-stream 且非 JSON 信封（如代理返回 HTML）停止重连', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => 'text/html' },
      body: null,
      text: () => Promise.resolve('<html>not found</html>'),
    });

    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus: jest.fn() });
    await flush();

    jest.advanceTimersByTime(120000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    handle.close();
  });

  // 平台约定：错误响应是 HTTP 200 + {code} 信封（utils/response.ts），
  // 前端必须以信封 code 判断，不能只看 HTTP 状态码。
  it('HTTP 200 + 信封 code=401 → 清理登录态并停止重连', async () => {
    window.history.replaceState({}, '', '/login');
    fetchMock.mockResolvedValueOnce(
      response(200, null, 'application/json; charset=utf-8', { code: 401, data: null, message: '未登录或登录已过期' }),
    );

    const onStatus = jest.fn();
    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus });
    await flush();

    expect(mockedClearAuth).toHaveBeenCalledTimes(1);
    expect(onStatus).not.toHaveBeenCalled();

    jest.advanceTimersByTime(120000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    handle.close();
  });

  it('HTTP 200 + 信封 code=403 → 停止重连，但不清理登录态、不跳转登录页', async () => {
    fetchMock.mockResolvedValueOnce(
      response(200, null, 'application/json; charset=utf-8', { code: 403, data: null, message: '无权限执行此操作' }),
    );

    // 记录导航：403 是无权限（角色/租户变化），不应视为登录失效
    const originalHref = window.location.href;
    const onStatus = jest.fn();
    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus });
    await flush();

    // 停止自动重连：推进到退避上限也不应再次请求
    jest.advanceTimersByTime(120000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 不清除登录态（与 401 区分）
    expect(mockedClearAuth).not.toHaveBeenCalled();
    // 未发生跳转
    expect(window.location.href).toBe(originalHref);
    expect(window.location.pathname).not.toBe('/login');
    // 不推送任何状态
    expect(onStatus).not.toHaveBeenCalled();

    handle.close();
  });

  it('HTTP 200 + 信封 code=404 → 停止重连', async () => {
    fetchMock.mockResolvedValueOnce(
      response(200, null, 'application/json; charset=utf-8', { code: 404, data: null, message: '设备不存在' }),
    );

    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus: jest.fn() });
    await flush();

    jest.advanceTimersByTime(120000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    handle.close();
  });

  it('HTTP 200 + 信封 code=500 → 继续退避重连', async () => {
    let second!: FakeStream;
    fetchMock
      .mockResolvedValueOnce(
        response(200, null, 'application/json; charset=utf-8', { code: 500, data: null, message: '服务器内部错误' }),
      )
      .mockImplementationOnce((_url: string, init: any) => {
        second = makeStream(init.signal);
        return Promise.resolve(response(200, second.stream));
      });

    const onStatus = jest.fn();
    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    second.push(dataFrame('GW-1', 1));
    await flush();
    expect(onStatus).toHaveBeenCalledTimes(1);

    handle.close();
    await flush();
  });

  it('close 清理所有定时器与连接，卸载后不再重连', async () => {
    let fake!: FakeStream;
    fetchMock.mockImplementationOnce((_url: string, init: any) => {
      fake = makeStream(init.signal);
      return Promise.resolve(response(200, fake.stream));
    });

    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus: jest.fn() });
    await flush();
    fake.push(dataFrame('GW-1', 1));
    await flush();

    const signal = fetchMock.mock.calls[0][1].signal;
    handle.close();
    expect(signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);

    jest.advanceTimersByTime(120000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('建连卡住时 reconnectNow 强制中止并立即重建', async () => {
    let firstSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url: string, init: any) => {
      firstSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(abortError()));
      });
    });

    let second!: FakeStream;
    fetchMock.mockImplementationOnce((_url: string, init: any) => {
      second = makeStream(init.signal);
      return Promise.resolve(response(200, second.stream));
    });

    const handle = openCommStatusStream({ deviceId: 'GW-1', onStatus: jest.fn() });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 连接尚未取得响应头（lastReceivedAt=0），页面恢复前台要求强制重建
    handle.reconnectNow();
    await flush();

    expect(firstSignal?.aborted).toBe(true);
    // 强制重建不走 1 秒退避
    expect(fetchMock).toHaveBeenCalledTimes(2);

    handle.close();
    await flush();
  });
});
