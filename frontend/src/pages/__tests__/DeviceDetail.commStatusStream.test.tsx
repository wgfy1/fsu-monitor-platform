/**
 * 网关详情页 · 子设备通信状态实时推送
 *
 * 覆盖：
 *   1) 首次进入只查询一次完整状态，页面停留期间不再按 30 秒轮询；
 *   2) 收到当前网关的 SSE 推送后更新子设备状态；
 *   3) 其它网关的推送不会污染当前页面；
 *   4) 浏览器回到前台时补拉一次，并触发立即重连；
 *   5) 断线重连后补拉一次；
 *   6) 页面卸载时关闭 SSE 连接。
 *
 * 运行：cd frontend && CI=true npx react-scripts test --watchAll=false
 */
import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

const NOW = 1730000000000;
const DEVICE_ID = '00534c080213';

const initialCommStatus = {
  deviceId: DEVICE_ID,
  lastHeartbeatAt: NOW,
  subDevices: [
    { devId: '1061001', devName: '48V蓄电池', status: 'online', lastHeartbeatAt: NOW },
    { devId: '1064001', devName: '48V交流屏_JJ', status: 'offline', lastHeartbeatAt: NOW },
  ],
};

jest.mock('../../services/api', () => {
  const ok = (data: any) => () => Promise.resolve({ code: 0, data, message: 'ok' });
  const subDeviceCommStatus = jest.fn();
  const alarmList = jest.fn();

  return {
    deviceApi: {
      detail: ok({
        id: '00534c080213', name: '台州电信13', status: 'online', activationStatus: 'active',
        softwareVersion: 'V1.0.0', device_sn: '00534c080213', last_seen: NOW,
        last_heartbeat: NOW, latestMeters: {}, site_name: 'XX路基站',
        tenant_name: '测试租户', protocol_type: 'vendor', terminalType: null,
      }),
      subDeviceCommStatus,
      ntpConfig: ok({ enabled: false, intervalHours: 24, intervalOptions: [1, 2, 4, 8, 12, 24] }),
      remoteMeterOptions: ok({ options: [], dictAvailable: false }),
      fsuHistory: ok([]),
      update: ok({}), updateNtpConfig: ok({}),
    },
    alarmApi: { list: alarmList, resolve: ok({}), stats: ok({}) },
    siteApi: ok([]), tenantApi: ok([]), notifyApi: ok({}), usersApi: ok([]),
    configApi: ok({}), authApi: ok({}), healthApi: ok({}), regionApi: ok([]),
    default: {},
  };
});

jest.mock('../../auth', () => ({
  getStoredUser: () => ({ id: 1, username: 'admin', role: 'admin', tenant_id: null }),
  getToken: () => 't', setAuth: () => {}, clearAuth: () => {},
}));

jest.mock('../../services/commStatusStream', () => ({
  openCommStatusStream: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const DeviceDetail = require('../DeviceDetail').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mockedCommStatus = require('../../services/api').deviceApi.subDeviceCommStatus as jest.Mock;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mockedAlarmList = require('../../services/api').alarmApi.list as jest.Mock;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mockedOpenStream = require('../../services/commStatusStream').openCommStatusStream as jest.Mock;

const mockStreamHandle = { close: jest.fn(), reconnectNow: jest.fn() };

beforeAll(() => {
  (global as any).IS_REACT_ACT_ENVIRONMENT = true;
  (global as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (window as any).matchMedia = (window as any).matchMedia || ((q: string) => ({
    matches: false, media: q, onchange: null,
    addListener() {}, removeListener() {},
    addEventListener() {}, removeEventListener() {},
    dispatchEvent() { return false; },
  }));
});

beforeEach(() => {
  jest.clearAllMocks();
  mockedCommStatus.mockResolvedValue({ code: 0, data: initialCommStatus, message: 'ok' });
  mockedAlarmList.mockResolvedValue({ code: 0, message: 'ok', data: { items: [], total: 0 } });
  mockedOpenStream.mockImplementation(() => mockStreamHandle);
});

const flush = async (n = 12) => {
  for (let i = 0; i < n; i++) await act(async () => { await Promise.resolve(); });
};

async function renderPage() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(
      <MemoryRouter initialEntries={[`/devices/${DEVICE_ID}`]}>
        <Routes><Route path="/devices/:id" element={<DeviceDetail />} /></Routes>
      </MemoryRouter>
    );
  });
  await flush();

  return {
    container,
    cleanup: async () => {
      await act(async () => { root!.unmount(); });
      container.remove();
    },
  };
}

const rowOf = (container: HTMLElement, devId: string) =>
  (Array.from(container.querySelectorAll('.ant-table-tbody tr')) as HTMLElement[])
    .find((r) => (r.textContent || '').includes(devId));

it('首次只查询一次、由 SSE 更新状态、离开页面关闭连接', async () => {
  const setIntervalSpy = jest.spyOn(window, 'setInterval');
  const { container, cleanup } = await renderPage();

  // 1) 首次进入只发起一次完整状态查询
  expect(mockedCommStatus).toHaveBeenCalledTimes(1);
  expect(mockedCommStatus).toHaveBeenCalledWith(DEVICE_ID);

  // 2) 不再存在 30 秒通信状态轮询
  expect(setIntervalSpy.mock.calls.some((call) => call[1] === 30000)).toBe(false);

  // 3) 已订阅当前网关
  expect(mockedOpenStream).toHaveBeenCalledTimes(1);
  const options = mockedOpenStream.mock.calls[0][0];
  expect(options.deviceId).toBe(DEVICE_ID);

  // 初始状态：1061001 在线，1064001 离线
  expect(rowOf(container, '1061001')?.textContent).toContain('在线');
  expect(rowOf(container, '1064001')?.textContent).toContain('离线');

  // 4) 收到当前网关推送 → 状态翻转
  await act(async () => {
    options.onStatus({
      deviceId: DEVICE_ID,
      lastHeartbeatAt: NOW + 1000,
      subDevices: [
        { devId: '1061001', devName: '48V蓄电池', status: 'offline', lastHeartbeatAt: NOW + 1000 },
        { devId: '1064001', devName: '48V交流屏_JJ', status: 'online', lastHeartbeatAt: NOW + 1000 },
      ],
    });
  });
  await flush(4);
  expect(rowOf(container, '1061001')?.textContent).toContain('离线');
  expect(rowOf(container, '1064001')?.textContent).toContain('在线');

  // 5) 其它网关的推送不得污染当前页面
  await act(async () => {
    options.onStatus({
      deviceId: 'OTHER-GW',
      lastHeartbeatAt: NOW + 2000,
      subDevices: [
        { devId: '1061001', devName: '48V蓄电池', status: 'online', lastHeartbeatAt: NOW + 2000 },
        { devId: '1064001', devName: '48V交流屏_JJ', status: 'offline', lastHeartbeatAt: NOW + 2000 },
      ],
    });
  });
  await flush(4);
  expect(rowOf(container, '1061001')?.textContent).toContain('离线');
  expect(rowOf(container, '1064001')?.textContent).toContain('在线');

  // 6) 断线重连成功 → 补拉一次完整状态
  const beforeReconnect = mockedCommStatus.mock.calls.length;
  await act(async () => { options.onReconnect(); });
  await flush();
  expect(mockedCommStatus).toHaveBeenCalledTimes(beforeReconnect + 1);

  // 7) 浏览器回到前台 → 补拉一次并立即重连
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'visible',
  });
  const beforeVisible = mockedCommStatus.mock.calls.length;
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await flush();
  expect(mockedCommStatus).toHaveBeenCalledTimes(beforeVisible + 1);
  expect(mockStreamHandle.reconnectNow).toHaveBeenCalledTimes(1);

  // 8) 页面卸载 → 关闭 SSE，避免残留监听
  await cleanup();
  expect(mockStreamHandle.close).toHaveBeenCalledTimes(1);

  setIntervalSpy.mockRestore();
}, 60000);
