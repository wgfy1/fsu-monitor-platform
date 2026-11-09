/**
 * 网关详情页 · 子设备列表
 *
 * 覆盖：
 *   1) 子设备列表来自后端字典动态识别的功能子设备（不是前端写死的 5 类）；
 *   2) 通信状态保留在线 / 离线 / 未知三态，缺失项显示「未知」；
 *   3) 告警状态完全沿用原规则：存在未恢复告警（resolved=0 且 type=devId）→「告警」，
 *      否则「正常」；通信状态与告警状态相互独立；
 *   4) 网关基本信息与运维入口仍在（远程操作/校时折叠保留）。
 *
 * 运行：cd frontend && CI=true npx react-scripts test --watchAll=false
 */
import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

jest.mock('../../services/api', () => {
  const ok = (data: any) => () => Promise.resolve({ code: 0, data, message: 'ok' });
  const now = Date.now();
  // 实现由 beforeEach 设置（CRA 的 resetMocks 会在每个用例前清空 jest.fn 实现）
  const alarmList = jest.fn();

  return {
    deviceApi: {
      detail: ok({
        id: '00534c080213', name: '台州电信13', status: 'online', activationStatus: 'active',
        softwareVersion: 'V1.0.0', device_sn: '00534c080213', last_seen: now,
        last_heartbeat: now, latestMeters: {}, site_name: 'XX路基站',
        tenant_name: '测试租户', protocol_type: 'vendor', terminalType: null,
      }),
      // 后端按字典返回全部功能子设备；这里返回 5 个，其中 3 个状态未知
      subDeviceCommStatus: ok({
        deviceId: '00534c080213', lastHeartbeatAt: now,
        subDevices: [
          { devId: '1061001', devName: '48V蓄电池', status: 'online', lastHeartbeatAt: now },
          { devId: '1064001', devName: '48V交流屏_JJ', status: 'offline', lastHeartbeatAt: now },
          { devId: '1120001', devName: '数字温湿度_CT_JJ', status: 'unknown', lastHeartbeatAt: now },
          { devId: '1246001', devName: '门磁_CT_JJ', status: 'unknown', lastHeartbeatAt: now },
          { devId: '2060001', devName: '48V直流屏_JJ', status: 'unknown', lastHeartbeatAt: now },
        ],
      }),
      ntpConfig: ok({ enabled: false, intervalHours: 24, intervalOptions: [1, 2, 4, 8, 12, 24] }),
      remoteMeterOptions: ok({ options: [], dictAvailable: false }),
      fsuHistory: ok([]),
      update: ok({}), updateNtpConfig: ok({}),
    },
    alarmApi: {
      list: alarmList,
      resolve: ok({}),
      stats: ok({}),
    },
    siteApi: ok([]), tenantApi: ok([]), notifyApi: ok({}), usersApi: ok([]),
    configApi: ok({}), authApi: ok({}), healthApi: ok({}), regionApi: ok([]),
    default: {},
  };
});

jest.mock('../../auth', () => ({
  getStoredUser: () => ({ id: 1, username: 'admin', role: 'admin', tenant_id: null }),
  getToken: () => 't', setAuth: () => {}, clearAuth: () => {},
}));

// 页面挂载时会订阅 SSE；测试中不建立真实长连接
jest.mock('../../services/commStatusStream', () => ({
  openCommStatusStream: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const DeviceDetail = require('../DeviceDetail').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mockedAlarmList = require('../../services/api').alarmApi.list as jest.Mock;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mockedOpenStream = require('../../services/commStatusStream').openCommStatusStream as jest.Mock;

beforeEach(() => {
  mockedOpenStream.mockImplementation(() => ({
    close: jest.fn(),
    reconnectNow: jest.fn(),
  }));
});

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

it('网关详情页展示子设备列表、通信三态与告警状态，并保留基本信息和运维入口', async () => {
  mockedAlarmList.mockImplementation((params: any) =>
    Promise.resolve({
      code: 0,
      message: 'ok',
      data: {
        // 只有 1064001 存在未恢复告警；其余子设备应显示「正常」
        items: params?.resolved === 0
          ? [{
              id: 1, device_id: '00534c080213', type: '1064001', severity: 'vendor',
              message: '交流输入过压告警', value: '23060001001', resolved: 0,
              resolved_at: null, created_at: Math.floor(Date.now() / 1000),
              alarm_level: 3, is_history: 0, dev_name: '48V交流屏_JJ',
            }]
          : [],
        total: 1,
      },
    })
  );

  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(
      <MemoryRouter initialEntries={['/devices/00534c080213']}>
        <Routes><Route path="/devices/:id" element={<DeviceDetail />} /></Routes>
      </MemoryRouter>
    );
  });
  for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); });

  const text = container.textContent || '';

  // 页面结构：网关概览 + 子设备列表 + 网关档案（折叠）+ 网关运维（折叠）
  // 「网关基本信息」改为「网关档案」内的折叠面板，字段与数据来源未变
  expect(text).toContain('网关档案');
  expect(text).toContain('查看网关基本信息');
  expect(text).toContain('子设备列表');
  expect(text).toContain('远程操作与校时');
  // 概览条：网关状态 + 子设备计数 + 告警计数（口径与优化前一致）
  expect(text).toContain('网关状态');
  expect(text).toContain('未解决告警');
  expect(text).toContain('已解决');
  expect(text).toContain('告警总数');

  // 子设备名称/编号来自后端
  expect(text).toContain('电池');
  expect(text).toContain('交流');
  // 列表主显示名称不再直接使用厂家原始名称
  expect(text).not.toContain('48V蓄电池');
  expect(text).not.toContain('48V交流屏_JJ');
  expect(text).toContain('1061001');

  // 通信状态三态完整保留
  const tags = Array.from(container.querySelectorAll('.comm-status')) as HTMLElement[];
  const statusTexts = tags.map((t) => (t.textContent || '').trim());
  expect(tags.length).toBe(5);
  expect(statusTexts.filter((t) => t === '在线').length).toBe(1);
  expect(statusTexts.filter((t) => t === '离线').length).toBe(1);
  expect(statusTexts.filter((t) => t === '未知').length).toBe(3);

  // 告警状态：只有 1064001 有未恢复告警 → 一个「告警」，其余「正常」
  const rows = Array.from(container.querySelectorAll('.ant-table-tbody tr')) as HTMLElement[];
  const rowOf = (devId: string) => rows.find((r) => (r.textContent || '').includes(devId));
  expect(rowOf('1064001')?.textContent).toContain('告警');
  expect(rowOf('1061001')?.textContent).toContain('正常');
  expect(rowOf('1061001')?.textContent).not.toContain('告警');

  // 离线不等于告警：1064001 既离线又告警；1120001 未知但正常
  expect(rowOf('1120001')?.textContent).toContain('未知');
  expect(rowOf('1120001')?.textContent).toContain('正常');

  await act(async () => { root.unmount(); });
  container.remove();
}, 60000);
