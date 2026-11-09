/**
 * 子设备详情页 · Tab / 子设备切换 / 数据归属
 *
 * 覆盖：
 *   1) 默认进入设备数据 Tab，展示当前子设备的测点；
 *   2) 切换子设备后，设备数据同步切换，不残留上一个子设备的值；
 *   3) Tab 状态写入 URL，直接访问 `?tab=history` / `?tab=alarms` 可恢复；
 *   4) 历史数据仍按 devId 调现有 fsu-history 接口，测点多选/快捷档位/自定义时间/表格均在；
 *   5) 告警详情按 deviceId + devId 服务端过滤，展示厂家原始级别，不出现 vendor/严重程度映射。
 *
 * 运行：cd frontend && CI=true npx react-scripts test --watchAll=false
 */
import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

const NOW = 1730000000000;

const mockMeterOptions = [
  { devId: '1061001', devName: '48V蓄电池', meterId: '13061001001', meterName: '电池组总电压', meterType: 1 },
  { devId: '1061001', devName: '48V蓄电池', meterId: '13061002001', meterName: '电池组电流', meterType: 1 },
  { devId: '1064001', devName: '48V交流屏_JJ', meterId: '23060001001', meterName: '线电压 Uab', meterType: 1 },
];

jest.mock('../../services/api', () => {
  const ok = (data: any) => () => Promise.resolve({ code: 0, data, message: 'ok' });

  const device = {
    id: 'GW-001', name: '台州电信13', status: 'online', activationStatus: 'active',
    softwareVersion: 'V1.0.0', last_seen: NOW, last_heartbeat: NOW,
    site_name: 'XX路基站', tenant_name: '测试租户', protocol_type: 'vendor', terminalType: null,
    latestMeters: {
      '1061001': { '13061001001': '53.2', '13061002001': '12.5' },
      '1064001': { '23060001001': '408.5' },
    },
  };

  // 实现由 beforeEach 设置（CRA 的 resetMocks 会在每个用例前清空 jest.fn 实现）
  const fsuHistory = jest.fn();
  const fsuLatest = jest.fn();
  const remoteMeterOptions = jest.fn();
  const alarmList = jest.fn();

  return {
    deviceApi: {
      detail: ok(device),
      subDeviceCommStatus: ok({
        deviceId: 'GW-001',
        lastHeartbeatAt: NOW,
        subDevices: [
          { devId: '1061001', devName: '48V蓄电池', status: 'online', lastHeartbeatAt: NOW },
          { devId: '1064001', devName: '48V交流屏_JJ', status: 'offline', lastHeartbeatAt: NOW },
        ],
      }),
      remoteMeterOptions,
      fsuHistory,
      fsuLatest,
      remoteGetData: ok({ code: 0, devices: [], latestMeters: null, unknownPoints: [], applied: true }),
    },
    alarmApi: { list: alarmList, resolve: ok({}) },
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
const SubDeviceDetail = require('../SubDeviceDetail').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { deviceApi, alarmApi } = require('../../services/api');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mockedOpenStream = require('../../services/commStatusStream').openCommStatusStream as jest.Mock;

const mockedHistory = deviceApi.fsuHistory as jest.Mock;
const mockedLatest = deviceApi.fsuLatest as jest.Mock;
const mockedMeterOptions = deviceApi.remoteMeterOptions as jest.Mock;
const mockedAlarms = alarmApi.list as jest.Mock;
const mockStreamHandle = { close: jest.fn(), reconnectNow: jest.fn() };

const historyData = (_deviceId: string, params: any) =>
  Promise.resolve({
    code: 0,
    message: 'ok',
    data: String(params?.devId ?? '').includes('1061001')
      ? [
          { devId: '1061001', meterId: '13061001001', value: '53.2', dataTimestamp: NOW - 1000, isHistory: 0 },
          { devId: '1061001', meterId: '13061002001', value: '12.5', dataTimestamp: NOW - 1000, isHistory: 0 },
        ]
      : [
          { devId: '1064001', meterId: '23060001001', value: '408.5', dataTimestamp: NOW - 1000, isHistory: 0 },
        ],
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

async function renderAt(path: string) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/devices/:id/sub/:devId" element={<SubDeviceDetail />} />
        </Routes>
      </MemoryRouter>
    );
  });
  for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); });
  return { container, root: root!, cleanup: async () => {
    await act(async () => { root!.unmount(); });
    container.remove();
  } };
}

describe('子设备详情页', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedOpenStream.mockImplementation(() => mockStreamHandle);
    mockedHistory.mockImplementation(historyData);
    mockedLatest.mockImplementation(historyData);
    mockedMeterOptions.mockResolvedValue({
      code: 0,
      message: 'ok',
      data: {
        deviceId: 'GW-001',
        gwId: 'GW-001',
        dictAvailable: true,
        options: mockMeterOptions,
      },
    });
    mockedAlarms.mockImplementation((params: any) =>
      Promise.resolve({
        code: 0,
        message: 'ok',
        data: params?.devId === '1061001'
          ? {
              items: [{
                id: 1, device_id: 'GW-001', type: '1061001', severity: 'vendor',
                message: '电池组总压过高告警', value: '13061001001', resolved: 0,
                resolved_at: null, created_at: Math.floor(NOW / 1000),
                alarm_level: 3, is_history: 0, dev_name: '48V蓄电池',
              }, {
                id: 2, device_id: 'GW-001', type: '1061001', severity: 'vendor',
                message: '电池组电流异常告警', value: '13061002001', resolved: 1,
                resolved_at: Math.floor(NOW / 1000) - 5000, created_at: Math.floor(NOW / 1000) - 10000,
                alarm_level: 2, is_history: 0, dev_name: '48V蓄电池',
              }],
              total: 2,
            }
          : { items: [], total: 0 },
      })
    );
  });

  it('默认设备数据；切换子设备后数据同步切换，不残留旧子设备的值', async () => {
    const { container, cleanup } = await renderAt('/devices/GW-001/sub/1061001');

    let text = container.textContent || '';
    expect(text).toContain('所属网关');
    expect(text).toContain('电池');
    expect(text).toContain('1061001');
    expect(text).toContain('设备数据');
    expect(text).toContain('历史数据');
    expect(text).toContain('告警详情');
    // 电池总电压：旧映射保留 2 位小数
    expect(text).toContain('53.20');
    expect(text).not.toContain('408.5');

    // 通过顶部「切换子设备」下拉切到交流屏
    const selector = container.querySelector('.ant-select-selector') as HTMLElement;
    expect(selector).toBeTruthy();
    await act(async () => {
      selector.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    const option = Array.from(document.querySelectorAll('.ant-select-item-option'))
      .find((n) => (n.textContent || '').includes('交流')) as HTMLElement;
    expect(option).toBeTruthy();
    await act(async () => {
      option.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    for (let i = 0; i < 12; i++) await act(async () => { await Promise.resolve(); });

    text = container.textContent || '';
    expect(text).toContain('交流');
    expect(text).toContain('1064001');
    expect(text).toContain('408.5');
    // 旧子设备的数据必须已被清空
    expect(text).not.toContain('53.20');

    await cleanup();
  }, 60000);

  it('刷新式访问 ?tab=history 时停留在历史数据，并保留测点筛选与自定义时间', async () => {
    const { container, cleanup } = await renderAt('/devices/GW-001/sub/1061001?tab=history');

    const text = container.textContent || '';
    expect(text).toContain('历史数据曲线');
    expect(text).toContain('24小时');
    expect(text).toContain('7天');
    expect(text).toContain('30天');
    // antd 会在两个汉字的按钮文案间插空格（"查 询"），去掉空白再比较
    expect((text || '').replace(/\s/g, '')).toContain('查询');
    const rangeInputs = Array.from(container.querySelectorAll('.ant-picker input')) as HTMLInputElement[];
    expect(rangeInputs.some((i) => i.placeholder === '开始时间')).toBe(true);
    expect(rangeInputs.some((i) => i.placeholder === '结束时间')).toBe(true);
    expect(text).toContain('历史数据');

    // 自动限定当前子设备：请求 devId 正确，且仍走现有 fsu-history 接口
    const call = mockedHistory.mock.calls.find((c) => c[1]?.devId === '1061001');
    expect(call).toBeTruthy();
    expect(call![0]).toBe('GW-001');
    expect(call![1].limit).toBe(5000);
    expect(typeof call![1].start).toBe('number');
    expect(typeof call![1].end).toBe('number');

    // 测点多选筛选仍在
    expect(container.querySelector('.ant-select-multiple')).toBeTruthy();
    // 明细表 10 条/页
    expect(text).toContain('测量点');
    expect(text).toContain('测量值');

    await cleanup();
  }, 60000);

  it('字典请求失败时设备数据不回退旧测点', async () => {
    mockedMeterOptions.mockRejectedValue(new Error('dict failed'));

    const { container, cleanup } = await renderAt('/devices/GW-001/sub/1061001');

    const text = container.textContent || '';
    expect(text).toContain('字典加载失败');
    expect(text).not.toContain('电池组总电压');
    expect(text).not.toContain('环境温度');

    await cleanup();
  }, 60000);

  it('字典请求失败时历史数据不回退旧测点', async () => {
    mockedMeterOptions.mockRejectedValue(new Error('dict failed'));

    const { container, cleanup } = await renderAt('/devices/GW-001/sub/1061001?tab=history');

    const text = container.textContent || '';
    expect(text).toContain('字典加载失败');
    expect(text).not.toContain('暂无可用测点');
    expect(text).not.toContain('电池组总电压');

    await cleanup();
  }, 60000);

  it('明确无字典的旧设备仍回退旧测点清单', async () => {
    mockedMeterOptions.mockResolvedValue({
      code: 0,
      message: 'ok',
      data: {
        deviceId: 'GW-001',
        gwId: 'GW-001',
        dictAvailable: false,
        options: [],
      },
    });

    const { container, cleanup } = await renderAt('/devices/GW-001/sub/1061001');

    const text = container.textContent || '';
    expect(text).toContain('电池组总电压');
    expect(text).toContain('53.20V');

    await cleanup();
  }, 60000);

  it('非法 devId 显示明确提示，不渲染任何子设备数据', async () => {
    const { container, cleanup } = await renderAt('/devices/GW-001/sub/999999');

    const text = container.textContent || '';
    expect(text).toContain('子设备不存在');
    expect(text).not.toContain('53.20');
    expect(text).not.toContain('408.5');
    // 不渲染三个 Tab，避免误展示其它子设备数据
    expect(container.querySelector('.ant-tabs')).toBeNull();

    await cleanup();
  }, 60000);

  it('通信状态通过 SSE 订阅，不进行 30 秒轮询，卸载时关闭连接', async () => {
    const setIntervalSpy = jest.spyOn(window, 'setInterval');
    const { cleanup } = await renderAt('/devices/GW-001/sub/1061001');

    expect(mockedOpenStream).toHaveBeenCalled();
    expect(mockedOpenStream.mock.calls[0][0].deviceId).toBe('GW-001');
    expect(setIntervalSpy.mock.calls.some((call) => call[1] === 30000)).toBe(false);

    await cleanup();
    expect(mockStreamHandle.close).toHaveBeenCalledTimes(1);
    setIntervalSpy.mockRestore();
  }, 60000);

  it('刷新式访问 ?tab=alarms 时只请求当前子设备的告警，并显示厂家原始级别', async () => {
    const { container, cleanup } = await renderAt('/devices/GW-001/sub/1061001?tab=alarms');

    const text = container.textContent || '';
    expect(text).toContain('告警详情');
    expect(text).toContain('电池组总压过高告警');
    expect(text).toContain('电池组电流异常告警');
    expect(text).toContain('级别 3');
    expect(text).toContain('级别 2');
    expect(text).toContain('未解决');
    expect(text).toContain('已解决');
    expect(text).toContain('关联监测点');
    expect(text).toContain('恢复时间');
    // 不得出现内部严重程度枚举或平台自造的严重/警告映射
    expect(text).not.toContain('vendor');
    expect(text).not.toContain('严重');
    // 删除解释性说明文字
    expect(text).not.toContain('仅显示当前网关下该子设备');

    const call = mockedAlarms.mock.calls.find((c) => c[0]?.devId === '1061001');
    expect(call).toBeTruthy();
    expect(call![0].deviceId).toBe('GW-001');
    expect(call![0].limit).toBe(10);
    expect(call![0].offset).toBe(0);

    await cleanup();
  }, 60000);
});
