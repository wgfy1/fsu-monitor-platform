import { clearAuth, getToken } from '../auth';
import { SubDeviceCommStatusResult } from '../types';

/**
 * 子设备通信状态实时推送客户端（SSE）
 *
 * 为什么不用浏览器原生 EventSource：
 *   - 项目的 /api 全部使用 Authorization: Bearer 鉴权；
 *   - EventSource 不能设置自定义请求头，把 Token 放进 query 会被后端请求日志记录。
 * 因此使用 fetch + ReadableStream 读取 text/event-stream（浏览器原生能力，无新增依赖）。
 *
 * 行为约定：
 *   - 只在收到 data 帧时更新页面，连接断开/超时本身**不**改变任何设备状态；
 *   - 10 秒内收不到响应头 → 中止并重连；
 *   - 60 秒内收不到任何字节（含服务端 25 秒注释 ping）→ 中止并重连；
 *   - 401：清登录态并回登录页；403/404 等永久性 4xx：停止自动重连；
 *     408/429/5xx 与网络错误：指数退避重连；
 *   - 断线后的再次连接在收到首帧数据时调用 onReconnect，由页面补拉一次完整状态；
 *   - close() 后不再重连（页面卸载 / 切换网关时调用），并清理全部定时器。
 */

export interface CommStatusStreamOptions {
  deviceId: string;
  /** 收到当前网关的最新完整状态（已按 deviceId 过滤） */
  onStatus: (payload: SubDeviceCommStatusResult) => void;
  /** 断线重连成功（收到首帧数据）时调用；首次连接不调用 */
  onReconnect?: () => void;
}

export interface CommStatusStreamHandle {
  /** 关闭连接并停止重连 */
  close: () => void;
  /** 立即重连（页面回到前台时调用）；连接健康时为空操作 */
  reconnectNow: () => void;
}

const BASE_RETRY_MS = 1000;
const MAX_RETRY_MS = 30000;
/** 建连超时：只覆盖“等到响应头”，不限制后续长连接 */
const CONNECT_TIMEOUT_MS = 10000;
/** 无数据看门狗：服务端每 25 秒 ping，正常连接不会触发 */
const IDLE_TIMEOUT_MS = 60000;
/** 看门狗检查间隔 */
const IDLE_CHECK_MS = 5000;

function streamUrl(deviceId: string): string {
  return `/api/devices/${encodeURIComponent(deviceId)}/sub-device-comm-status/stream`;
}

export function openCommStatusStream(options: CommStatusStreamOptions): CommStatusStreamHandle {
  const { deviceId, onStatus, onReconnect } = options;

  let closed = false;
  let inFlight = false;
  let connected = false;
  let controller: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setInterval> | null = null;
  let attempt = 0;

  /** 是否已经成功收到过数据（跨连接），用于区分首次连接与重连 */
  let hasReceivedData = false;
  /** 本次连接是否已经通知过重连 */
  let reconnectNotified = false;
  /** 手动 reconnectNow 时调用方已自行补拉，消耗一次自动补拉 */
  let suppressReconnectCallback = false;
  /** 本次中止是否需要继续重连（建连超时 / 空闲超时 / 强制重建） */
  let retryOnAbort = false;
  /** reconnectNow 触发的中止：finally 中立即重建，不走退避 */
  let forceReconnect = false;
  /** 最近一次收到任意字节的时间（含 25 秒注释 ping） */
  let lastReceivedAt = 0;

  const clearRetry = (): void => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const clearConnectTimer = (): void => {
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  };

  const clearIdleTimer = (): void => {
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
  };

  const scheduleRetry = (): void => {
    if (closed || retryTimer) return;
    const delay = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** attempt);
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, delay);
  };

  /** 永久性失败（401/403/404/非 SSE 响应）：停止自动重连并清理资源 */
  const stopWithoutRetry = (): void => {
    closed = true;
    clearRetry();
    clearConnectTimer();
    clearIdleTimer();
    controller?.abort();
    controller = null;
  };

  const handleFrame = (rawFrame: string): void => {
    // 兼容 CRLF；只取 data: 行，event:/id:/retry:/注释行一律忽略
    const data = rawFrame
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) return; // 保活注释

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }

    const payload = parsed as SubDeviceCommStatusResult;
    // 只处理当前查看的网关，避免其它网关消息污染当前页面状态
    if (!payload || payload.deviceId !== deviceId || !Array.isArray(payload.subDevices)) return;

    // 收到有效数据说明连接确实可用：重置退避，并按需通知"重连成功"
    attempt = 0;
    if (!reconnectNotified) {
      reconnectNotified = true;
      if (hasReceivedData) {
        if (suppressReconnectCallback) suppressReconnectCallback = false;
        else {
          try {
            onReconnect?.();
          } catch (err) {
            console.error('[CommStatusStream] 重连回调失败:', err);
          }
        }
      } else {
        hasReceivedData = true;
      }
    }

    try {
      onStatus(payload);
    } catch (err) {
      console.error('[CommStatusStream] 状态回调失败:', err);
    }
  };

  const consumeStream = async (body: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const separator = /\r?\n\r?\n/;
    let buffer = '';

    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;

        // 任何字节（包括服务端 25 秒注释 ping）都刷新活跃时间
        lastReceivedAt = Date.now();
        buffer += decoder.decode(value, { stream: true });

        let match: RegExpExecArray | null;
        while ((match = separator.exec(buffer)) !== null) {
          const frame = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          handleFrame(frame);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* 已释放时忽略 */
      }
    }
  };

  const connect = async (): Promise<void> => {
    if (closed || inFlight || connected) return;
    inFlight = true;
    reconnectNotified = false;
    retryOnAbort = false;

    const abort = new AbortController();
    controller = abort;

    // 10 秒建连超时：只限制“等到响应头”，收到响应后立即清除
    connectTimer = setTimeout(() => {
      if (closed || connected) return;
      console.warn('[CommStatusStream] 建连超时，准备重连');
      retryOnAbort = true;
      abort.abort();
    }, CONNECT_TIMEOUT_MS);

    try {
      const token = getToken();
      const response = await fetch(streamUrl(deviceId), {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        cache: 'no-store',
        signal: abort.signal,
      });

      // 响应头已到：建连超时结束，后续交给空闲看门狗
      clearConnectTimer();
      if (closed) return;

      if (response.status === 401) {
        // 与 axios 拦截器保持一致：登录失效 → 清除登录态并回登录页
        stopWithoutRetry();
        clearAuth();
        if (window.location.pathname !== '/login') {
          window.location.href = '/login';
        }
        return;
      }

      const retryableStatus =
        response.status === 408 || response.status === 429 || response.status >= 500;

      if (!response.ok) {
        if (!retryableStatus) {
          // 403/404 等永久性 4xx：停止自动重连，避免形成无限请求循环
          console.warn(`[CommStatusStream] HTTP ${response.status} 不可恢复，停止重连`);
          stopWithoutRetry();
          return;
        }
        throw new Error(`SSE 连接失败: HTTP ${response.status}`);
      }

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('text/event-stream')) {
        // 平台错误响应约定（utils/response.ts）：HTTP 200 + {code, message} 信封，
        // axios 拦截器同样按 response.data.code 判断 401 —— 这里保持同一套语义。
        let envelopeCode: number | null = null;
        try {
          const text = await response.text();
          const parsed = JSON.parse(text) as { code?: unknown };
          envelopeCode = typeof parsed?.code === 'number' ? parsed.code : null;
        } catch {
          /* 非 JSON：按下方"非 SSE 响应"处理 */
        }

        if (envelopeCode === 401) {
          stopWithoutRetry();
          clearAuth();
          if (window.location.pathname !== '/login') {
            window.location.href = '/login';
          }
          return;
        }
        if (envelopeCode === 403 || envelopeCode === 404) {
          // 设备不存在/被移出租户等永久性错误：停止重连，避免无限请求循环
          console.warn(`[CommStatusStream] 业务码 ${envelopeCode} 不可恢复，停止重连`);
          stopWithoutRetry();
          return;
        }
        if (envelopeCode !== null) {
          // 500 等其余业务码：可重试
          throw new Error(`SSE 连接失败: 业务码 ${envelopeCode}`);
        }
        // 200 但既非 SSE 也非 JSON 信封（如被代理返回 HTML）：停止，避免空转
        console.warn('[CommStatusStream] 响应不是 text/event-stream，停止重连');
        stopWithoutRetry();
        return;
      }

      if (!response.body) {
        throw new Error('SSE 响应没有 body');
      }

      connected = true;
      lastReceivedAt = Date.now();

      // 60 秒无数据看门狗：服务端 ping 会刷新 lastReceivedAt
      idleTimer = setInterval(() => {
        if (closed || !connected) return;
        if (Date.now() - lastReceivedAt >= IDLE_TIMEOUT_MS) {
          console.warn('[CommStatusStream] 长时间未收到数据，准备重连');
          retryOnAbort = true;
          controller?.abort();
        }
      }, IDLE_CHECK_MS);

      await consumeStream(response.body);
    } catch (err: any) {
      if (closed) return;
      // 主动 close 的 AbortError 不重连；超时/半开触发的 AbortError 继续重连
      if (err?.name === 'AbortError' && !retryOnAbort) return;
      console.warn('[CommStatusStream] 连接中断，稍后重连:', err?.message || err);
    } finally {
      clearConnectTimer();
      clearIdleTimer();
      inFlight = false;
      connected = false;
      if (controller === abort) controller = null;

      if (!closed) {
        if (forceReconnect) {
          // 页面恢复前台且连接已超时/卡死：立即重建，不走退避
          forceReconnect = false;
          attempt = 0;
          void connect();
        } else {
          scheduleRetry();
        }
      }
    }
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    clearRetry();
    clearConnectTimer();
    clearIdleTimer();
    controller?.abort();
    controller = null;
  };

  const reconnectNow = (): void => {
    if (closed) return;

    if (connected || inFlight) {
      // lastReceivedAt=0 表示还没收到任何字节（可能卡在建连阶段）
      const idleFor = lastReceivedAt > 0
        ? Date.now() - lastReceivedAt
        : Number.POSITIVE_INFINITY;

      // 连接健康：页面自身会补拉一次状态，这里无需重建
      if (idleFor < IDLE_TIMEOUT_MS) return;

      // 半开/卡死连接：强制中止，由 finally 立即重建
      forceReconnect = true;
      retryOnAbort = true;
      // 调用方（页面恢复前台）会自行补拉一次，避免重连后再额外请求
      suppressReconnectCallback = true;
      controller?.abort();
      return;
    }

    suppressReconnectCallback = true;
    attempt = 0;
    clearRetry();
    void connect();
  };

  void connect();

  return { close, reconnectNow };
}
