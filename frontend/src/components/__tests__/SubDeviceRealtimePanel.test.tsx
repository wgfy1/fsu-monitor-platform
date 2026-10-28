/**
 * 设备数据面板 · 测点筛选 / 状态量隔离 / 快照展示 / 字典状态
 *
 * 覆盖：
 *   1) 空名称 meterId=2 不展示；
 *   2) meterType=2 告警点、meterType=3/4 设置/控制点不进入普通设备数据；
 *   3) meterId=0 通信状态不重复展示；
 *   4) 有名称的 meterType=1 新测点自动展示；
 *   5) 旧映射温湿度继续展示；
 *   6) 门磁等已确认状态点单独放在「状态量」区域；旧均浮充状态点不再展示；
 *   7) 未识别的 latest_meters key 不直接展示，缺失值不补 0；
 *   8) 设备数据以 latest_meters 快照为准，不依赖 fsuLatest 历史；
 *      字符串 "0" 正常显示为 0.0；
 *   9) 离线设备只展示快照值，不再显示非实时/最后上报时间提示；
 *  10) 跨子设备整流模块测点仍保留。
 *
 * 运行：cd frontend && CI=true npx react-scripts test --watchAll=false
 */
import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import SubDeviceRealtimePanel from '../SubDeviceRealtimePanel';
import { deviceApi } from '../../services/api';

jest.mock('../../services/api', () => ({
  deviceApi: {
    fsuLatest: jest.fn(),
    remoteGetData: jest.fn(),
  },
}));

const mockedLatest = deviceApi.fsuLatest as unknown as jest.Mock;
const LAST_SEEN = 1791789220455; // 2026-10-12 15:13:40 +08:00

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
  mockedLatest.mockReset();
  // 实时展示不依赖 fsuLatest；默认返回空数组也不影响 latest_meters 快照展示
  mockedLatest.mockResolvedValue({ code: 0, message: 'ok', data: [] });
});

function deviceOf(overrides: any = {}) {
  return {
    id: 'GW-001',
    name: '测试网关',
    status: 'offline',
    activationStatus: 'active',
    last_seen: LAST_SEEN,
    latestMeters: {},
    ...overrides,
  } as any;
}

async function renderPanel(props: {
  devId: string;
  devName?: string | null;
  device: any;
  meterOptions?: any[];
  dictAvailable?: boolean;
  dictionary?: any;
}) {
  const dictionary = props.dictionary ?? {
    status: 'ready',
    dictAvailable: props.dictAvailable !== false,
    options: props.meterOptions ?? [],
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(
      <SubDeviceRealtimePanel
        deviceId="GW-001"
        devId={props.devId}
        devName={props.devName ?? null}
        device={props.device}
        dictionary={dictionary}
        onReload={() => {}}
      />
    );
  });
  for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); });
  return {
    container,
    labels: () => Array.from(container.querySelectorAll('.ant-descriptions-item-label'))
      .map((n) => (n.textContent || '').trim()),
    values: () => Array.from(container.querySelectorAll('.ant-descriptions-item-content'))
      .map((n) => (n.textContent || '').trim()),
    cleanup: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

const ENV_DEV = '1120001';
const ENV_OPTIONS = [
  { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: '0', meterName: '通信状态', meterType: 2 },
  { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: '11120005001', meterName: '温度过高告警', meterType: 2 },
  { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: '11120007001', meterName: '温度过低告警', meterType: 2 },
  { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: '11120008001', meterName: '湿度过高告警', meterType: 2 },
  { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: '11120009001', meterName: '湿度过低告警', meterType: 2 },
  { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: '13120003001', meterName: '温度', meterType: 1 },
  { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: '13120004001', meterName: '湿度', meterType: 1 },
  { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: '2', meterName: '', meterType: 1 },
  { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: 'set1', meterName: '设置点', meterType: 3 },
  { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: 'ctl1', meterName: '控制点', meterType: 4 },
];

describe('SubDeviceRealtimePanel', () => {
  it('离线设备展示快照 0 值，不再显示非实时/最后上报提示', async () => {
    const { container, labels, values, cleanup } = await renderPanel({
      devId: ENV_DEV,
      devName: '数字温湿度_CT_JJ',
      device: deviceOf({
        status: 'offline',
        latestMeters: { [ENV_DEV]: { '2': '1', '13120003001': '0', '13120004001': '0' } },
      }),
      meterOptions: ENV_OPTIONS,
    });

    const names = labels();
    expect(names).toContain('环境温度');
    expect(names).toContain('环境湿度');
    expect(names).not.toContain('2');
    expect(names).not.toContain('通信状态');
    expect(names).not.toContain('温度过高告警');
    expect(names).not.toContain('温度过低告警');
    expect(names).not.toContain('湿度过高告警');
    expect(names).not.toContain('湿度过低告警');
    expect(names).not.toContain('设置点');
    expect(names).not.toContain('控制点');

    // 以 latest_meters 快照为准，不依赖 fsuLatest 历史
    expect(values()).toEqual(['0.0°C', '0.0%']);
    const text = container.textContent || '';
    expect(text).toContain('设备数据');
    expect(text).toContain('0.0');
    expect(text).not.toContain('最后已知快照');
    expect(text).not.toContain('最后数据上报');
    expect(text).not.toContain('非实时');
    expect(mockedLatest).not.toHaveBeenCalled();

    await cleanup();
  }, 60000);

  it('latest_meters 有值且 fsuLatest 为空数组时仍显示快照数值', async () => {
    mockedLatest.mockResolvedValue({ code: 0, message: 'ok', data: [] });

    const { container, labels, values, cleanup } = await renderPanel({
      devId: ENV_DEV,
      devName: '数字温湿度_CT_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: { [ENV_DEV]: { '13120003001': '25.6', '13120004001': '50.5' } },
      }),
      meterOptions: ENV_OPTIONS,
    });

    expect(labels()).toContain('环境温度');
    expect(labels()).toContain('环境湿度');
    expect(values()).toEqual(['25.6°C', '50.5%']);
    const text = container.textContent || '';
    expect(text).toContain('25.6');
    expect(text).toContain('50.5');

    await cleanup();
  }, 60000);

  it('数值 0 正常显示为 0.0', async () => {
    const { container, values, cleanup } = await renderPanel({
      devId: ENV_DEV,
      devName: '数字温湿度_CT_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: { [ENV_DEV]: { '13120003001': '0', '13120004001': '0' } },
      }),
      meterOptions: ENV_OPTIONS,
    });

    expect(values()).toEqual(['0.0°C', '0.0%']);
    expect(container.textContent).toContain('0.0');

    await cleanup();
  }, 60000);

  it('有名称的 meterType=1 新测点按 latest_meters 自动展示；未知 key/空名称点不展示', async () => {
    const devId = '9000001';

    const { container, labels, cleanup } = await renderPanel({
      devId,
      devName: '新子设备',
      device: deviceOf({
        status: 'online',
        latestMeters: { [devId]: { new1: '12.3', '2': '1', '999': '42' } },
      }),
      meterOptions: [
        { devId, devName: '新子设备', meterId: 'new1', meterName: '新测点', meterType: 1 },
        { devId, devName: '新子设备', meterId: '2', meterName: '', meterType: 1 },
        { devId, devName: '新子设备', meterId: 'alarm1', meterName: '新告警点', meterType: 2 },
        { devId, devName: '新子设备', meterId: 'set1', meterName: '新设置点', meterType: 3 },
        { devId, devName: '新子设备', meterId: 'ctl1', meterName: '新控制点', meterType: 4 },
      ],
    });

    const names = labels();
    expect(names).toContain('新测点');
    expect(names).not.toContain('2');
    expect(names).not.toContain('999');
    expect(names).not.toContain('新告警点');
    expect(names).not.toContain('新设置点');
    expect(names).not.toContain('新控制点');

    const text = container.textContent || '';
    expect(text).toContain('12.3');
    expect(text).not.toContain('42');
    expect(text).not.toContain('最后已知快照（非实时）');

    await cleanup();
  }, 60000);

  it('字典只含模块一时，仍补齐模块二/三行并读取同网关其他 devId 的值', async () => {
    const devId = '1064001';

    const { container, labels, cleanup } = await renderPanel({
      devId,
      devName: '48V交流屏_JJ',
      device: deviceOf({
        status: 'offline',
        latestMeters: {
          [devId]: {
            '2': '1', '23060001001': '408.5',
            '13060059001': '53.6', '13060061001': '56.4',
            '12060029001': '1',
          },
          '1061001': {
            '13060001001': '5.5',
            '13060005001': '40',
            '13060025001': '53.5',
          },
          '01004006000001': {
            '13060001002': '2.2',
            '13060001003': '3.3',
            '13060005002': '41',
            '13060005003': '42',
          },
        },
      }),
      meterOptions: [
        { devId, devName: '48V交流屏_JJ', meterId: '2', meterName: '', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '12060002001', meterName: '整流模块运行告警', meterType: 2 },
        { devId, devName: '48V交流屏_JJ', meterId: '14060011001', meterName: '整流模块远程开控制', meterType: 4 },
        { devId, devName: '48V交流屏_JJ', meterId: '23060001001', meterName: '交流输入线电压Uab', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '13060059001', meterName: '浮充电压设定值', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '13060061001', meterName: '均充电压设定值', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '13060001001', meterName: '整流模块电流', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '13060005001', meterName: '整流模块温度', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '13060025001', meterName: '48V模块输出电压', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '12060029001', meterName: '48V整流设备均浮充状态', meterType: 2 },
        { devId, devName: '48V交流屏_JJ', meterId: 'new-ac', meterName: '新增交流遥测', meterType: 1 },
      ],
    });

    const names = labels();
    // 六个固定模块测点使用已确认业务名称
    expect(names).toContain('整流模块电流001');
    expect(names).toContain('整流模块电流002');
    expect(names).toContain('整流模块电流003');
    expect(names).toContain('整流模块温度001');
    expect(names).toContain('整流模块温度002');
    expect(names).toContain('整流模块温度003');
    expect(names).toContain('48V模块输出电压');
    // 浮充/均充电压设定值使用已确认业务名称
    expect(names).toContain('浮充电压设定值');
    expect(names).toContain('均充电压设定值');
    // 旧状态点即使仍在字典中也不展示
    expect(names).not.toContain('48V整流设备均浮充状态');
    // 六个模块点放在其他测点之后，固定 123 连续排列
    const fixedStart = names.indexOf('整流模块电流001');
    expect(fixedStart).toBeGreaterThan(0);
    expect(names.slice(fixedStart, fixedStart + 6)).toEqual([
      '整流模块电流001',
      '整流模块电流002',
      '整流模块电流003',
      '整流模块温度001',
      '整流模块温度002',
      '整流模块温度003',
    ]);
    expect(names).toContain('新增交流遥测');
    expect(names).not.toContain('2');
    expect(names).not.toContain('整流模块运行告警');
    expect(names).not.toContain('整流模块远程开控制');

    const text = container.textContent || '';
    expect(text).toContain('408.5');
    expect(text).toContain('5.5');
    // 浮充/均充电压按各自 meterId 直接读取当前子设备快照
    expect(text).toContain('53.6V');
    expect(text).toContain('56.4V');
    expect(text).not.toContain('均/浮充状态');
    // 模块二/三的值来自同网关其他 devId
    expect(text).toContain('2.2A');
    expect(text).toContain('3.3A');
    expect(text).toContain('41.0°C');
    expect(text).toContain('42.0°C');
    expect(text).not.toContain('跨子设备');
    expect(text).not.toContain('最后已知快照');

    await cleanup();
  }, 60000);

  it('字典存在模块一/二/三且 latest_meters 有值时，三个模块都正常显示', async () => {
    const devId = '1064001';
    // 该用例使用包含模块二/三的字典，验证过滤逻辑不会排除有效模块；
    // 当前实际网关字典只定义了模块一，不能据此声称实际设备已恢复模块二/三。
    const { container, labels, cleanup } = await renderPanel({
      devId,
      devName: '48V交流屏_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: {
          [devId]: {
            '13060001001': '1.1',
            '13060001002': '2.2',
            '13060001003': '3.3',
            '13060005001': '40',
            '13060005002': '41',
            '13060005003': '42',
            '13060025001': '53.5',
          },
        },
      }),
      meterOptions: [
        { devId, devName: '48V交流屏_JJ', meterId: '13060001001', meterName: '整流模块电流', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '13060001002', meterName: '整流模块电流', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '13060001003', meterName: '整流模块电流', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '13060005001', meterName: '整流模块温度', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '13060005002', meterName: '整流模块温度', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '13060005003', meterName: '整流模块温度', meterType: 1 },
        { devId, devName: '48V交流屏_JJ', meterId: '13060025001', meterName: '48V模块输出电压', meterType: 1 },
      ],
    });

    const names = labels();
    // 六个固定模块测点使用已确认业务名称，且每个 meterId 只生成一行
    expect(names.filter((n) => n === '整流模块电流001')).toHaveLength(1);
    expect(names.filter((n) => n === '整流模块电流002')).toHaveLength(1);
    expect(names.filter((n) => n === '整流模块电流003')).toHaveLength(1);
    expect(names.filter((n) => n === '整流模块温度001')).toHaveLength(1);
    expect(names.filter((n) => n === '整流模块温度002')).toHaveLength(1);
    expect(names.filter((n) => n === '整流模块温度003')).toHaveLength(1);
    expect(names).toContain('48V模块输出电压');

    const text = container.textContent || '';
    expect(text).toContain('1.1A');
    expect(text).toContain('2.2A');
    expect(text).toContain('3.3A');
    expect(text).toContain('41.0°C');
    expect(text).toContain('42.0°C');
    expect(text).toContain('53.5V');

    await cleanup();
  }, 60000);

  it('交流屏浮充/均充电压分别读取 13060059001 / 13060061001，旧状态点不展示', async () => {
    const devId = '1064001';

    const { container, labels, values, cleanup } = await renderPanel({
      devId,
      devName: '48V交流屏_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: {
          [devId]: {
            '13060059001': '53.6',
            '13060061001': '56.4',
            '12060029001': '1',
          },
        },
      }),
      // 字典里只有旧状态点（且被厂家标成遥测），不能据此显示浮充/均充电压；
      // 两个正确设定值即使字典缺失也要生成行并读取各自 meterId。
      meterOptions: [
        { devId, devName: '48V交流屏_JJ', meterId: '12060029001', meterName: '均/浮充状态', meterType: 1 },
      ],
    });

    const names = labels();
    const valuesByName = new Map(names.map((n, i) => [n, values()[i]]));

    expect(valuesByName.get('浮充电压设定值')).toBe('53.6V');
    expect(valuesByName.get('均充电压设定值')).toBe('56.4V');
    expect(names).not.toContain('均/浮充状态');
    // 旧状态值 1 没有被转换成电压，也没有出现在其它行
    expect(container.textContent).not.toContain('均/浮充状态');
    expect(values()).not.toContain('1.0V');

    await cleanup();
  }, 60000);

  it('交流屏电压设定值缺失显示 -，数值 0 显示为 0.0V', async () => {
    const devId = '1064001';

    const { container, labels, values, cleanup } = await renderPanel({
      devId,
      devName: '48V交流屏_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: { [devId]: { '13060059001': '0' } },
      }),
      meterOptions: [],
    });

    const names = labels();
    const valuesByName = new Map(names.map((n, i) => [n, values()[i]]));
    expect(valuesByName.get('浮充电压设定值')).toBe('0.0V');
    expect(valuesByName.get('均充电压设定值')).toBe('-');
    expect(container.textContent).toContain('0.0');
    // 不能用旧状态点替代缺失的均充电压
    expect(container.textContent).not.toContain('均/浮充状态');

    await cleanup();
  }, 60000);

  it('两个网关具有相同 devId 时，分别读取各自 latest_meters，不串数据', async () => {
    const devId = '1064001';
    const options = [
      { devId, devName: '48V交流屏_JJ', meterId: '13060001001', meterName: '整流模块电流', meterType: 1 },
    ];

    const first = await renderPanel({
      devId,
      devName: '48V交流屏_JJ',
      device: deviceOf({ status: 'online', latestMeters: { [devId]: { '13060001001': '1.1' } } }),
      meterOptions: options,
    });
    expect(first.container.textContent).toContain('1.1A');
    await first.cleanup();

    const second = await renderPanel({
      devId,
      devName: '48V交流屏_JJ',
      device: deviceOf({ status: 'online', latestMeters: { [devId]: { '13060001001': '9.9' } } }),
      meterOptions: options,
    });
    expect(second.container.textContent).toContain('9.9A');
    expect(second.container.textContent).not.toContain('1.1A');
    await second.cleanup();
  }, 60000);

  it('门磁已确认的 0/1 语义保留在独立“状态量”区域', async () => {
    const devId = '1246001';

    const { container, labels, cleanup } = await renderPanel({
      devId,
      devName: '门磁_CT_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: { [devId]: { '2': '1', '13160016001': '1' } },
      }),
      meterOptions: [
        { devId, devName: '门磁_CT_JJ', meterId: '2', meterName: '', meterType: 1 },
        { devId, devName: '门磁_CT_JJ', meterId: '12160021001', meterName: '门磁开关状态告警', meterType: 2 },
        { devId, devName: '门磁_CT_JJ', meterId: '13160016001', meterName: '门磁开关状态', meterType: 1 },
      ],
    });

    const names = labels();
    expect(names).toContain('门磁状态');
    expect(names).not.toContain('2');
    expect(names).not.toContain('门磁开关状态告警');

    const text = container.textContent || '';
    expect(text).toContain('状态量');
    expect(text).toContain('开门');

    await cleanup();
  }, 60000);

  it('latest_meters 没有对应测点时显示 “-”，不补 0', async () => {
    const { container, labels, values, cleanup } = await renderPanel({
      devId: ENV_DEV,
      devName: '数字温湿度_CT_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: { [ENV_DEV]: {} },
      }),
      meterOptions: ENV_OPTIONS,
    });

    expect(labels()).toContain('环境温度');
    expect(labels()).toContain('环境湿度');
    expect(values()).toEqual(['-', '-']);
    expect(container.textContent).not.toContain('0.0');

    await cleanup();
  }, 60000);

  it('在线时按 latest_meters 快照正常显示实时温湿度', async () => {
    const { container, labels, values, cleanup } = await renderPanel({
      devId: ENV_DEV,
      devName: '数字温湿度_CT_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: { [ENV_DEV]: { '13120003001': '25.6', '13120004001': '50.5' } },
      }),
      meterOptions: ENV_OPTIONS,
    });

    expect(labels()).toContain('环境温度');
    expect(labels()).toContain('环境湿度');
    expect(values()).toEqual(['25.6°C', '50.5%']);
    expect(container.textContent).not.toContain('最后已知快照（非实时）');

    await cleanup();
  }, 60000);

  it('getData 回写的快照值同样按 latest_meters 展示（包括 0）', async () => {
    const { container, labels, values, cleanup } = await renderPanel({
      devId: ENV_DEV,
      devName: '数字温湿度_CT_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: { [ENV_DEV]: { '13120003001': '0', '13120004001': '0' } },
      }),
      meterOptions: ENV_OPTIONS,
    });

    expect(labels()).toContain('环境温度');
    expect(labels()).toContain('环境湿度');
    expect(values()).toEqual(['0.0°C', '0.0%']);
    expect(container.textContent).toContain('0.0');

    await cleanup();
  }, 60000);

  it('字典完全缺失时回退旧版测点配置', async () => {
    const devId = '1061001';

    const { container, labels, cleanup } = await renderPanel({
      devId,
      devName: '48V蓄电池',
      device: deviceOf({
        status: 'online',
        latestMeters: { [devId]: { '2': '1', '13061001001': '52.86' } },
      }),
      meterOptions: [],
      dictAvailable: false,
    });

    expect(labels()).toContain('电池组总电压');
    expect(labels()).not.toContain('2');
    expect(container.textContent).toContain('52.86V');

    await cleanup();
  }, 60000);

  it('字典请求失败时显示失败状态，不回退旧测点', async () => {
    const { container, labels, cleanup } = await renderPanel({
      devId: ENV_DEV,
      devName: '数字温湿度_CT_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: { [ENV_DEV]: { '13120003001': '0', '13120004001': '0' } },
      }),
      dictionary: { status: 'error' },
    });

    expect(container.textContent).toContain('字典加载失败');
    expect(labels()).toEqual([]);
    expect(container.textContent).not.toContain('环境温度');
    expect(mockedLatest).not.toHaveBeenCalled();

    await cleanup();
  }, 60000);

  it('字典加载中不提前显示旧测点', async () => {
    const { container, labels, cleanup } = await renderPanel({
      devId: ENV_DEV,
      devName: '数字温湿度_CT_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: { [ENV_DEV]: { '13120003001': '0', '13120004001': '0' } },
      }),
      dictionary: { status: 'loading' },
    });

    expect(labels()).toEqual([]);
    expect(container.textContent).not.toContain('环境温度');
    expect(container.textContent).not.toContain('字典加载失败');
    expect(mockedLatest).not.toHaveBeenCalled();

    await cleanup();
  }, 60000);

  it('字典存在但只有其他 devId 的测点时，不回退旧清单', async () => {
    const { container, labels, cleanup } = await renderPanel({
      devId: ENV_DEV,
      devName: '数字温湿度_CT_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: { [ENV_DEV]: { '13120003001': '0', '13120004001': '0' } },
      }),
      dictionary: {
        status: 'ready',
        dictAvailable: true,
        options: [
          { devId: '9999999', devName: '其他设备', meterId: 'x', meterName: '其他测点', meterType: 1 },
        ],
      },
    });

    expect(labels()).toEqual([]);
    expect(container.textContent).toContain('暂无数据');
    expect(container.textContent).not.toContain('环境温度');

    await cleanup();
  }, 60000);

  it('字典存在但没有有效遥测时，不回退旧版温湿度测点', async () => {
    const { container, labels, cleanup } = await renderPanel({
      devId: ENV_DEV,
      devName: '数字温湿度_CT_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: { [ENV_DEV]: { '13120003001': '0', '13120004001': '0' } },
      }),
      meterOptions: [
        { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: '2', meterName: '', meterType: 1 },
        { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: '11120005001', meterName: '温度过高告警', meterType: 2 },
        { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: 'set1', meterName: '设置点', meterType: 3 },
        { devId: ENV_DEV, devName: '数字温湿度_CT_JJ', meterId: 'ctl1', meterName: '控制点', meterType: 4 },
      ],
    });

    expect(labels()).toEqual([]);
    expect(container.textContent).toContain('暂无数据');
    expect(container.textContent).not.toContain('环境温度');

    await cleanup();
  }, 60000);

  it('fsuLatest 请求失败也不影响 latest_meters 快照展示', async () => {
    mockedLatest.mockRejectedValue(new Error('history unavailable'));

    const { container, values, cleanup } = await renderPanel({
      devId: ENV_DEV,
      devName: '数字温湿度_CT_JJ',
      device: deviceOf({
        status: 'online',
        latestMeters: { [ENV_DEV]: { '13120003001': '25.6', '13120004001': '50.5' } },
      }),
      meterOptions: ENV_OPTIONS,
    });

    expect(values()).toEqual(['25.6°C', '50.5%']);
    const text = container.textContent || '';
    expect(text).toContain('25.6');
    expect(text).not.toContain('无法读取上报记录，数值暂不显示');
    expect(mockedLatest).not.toHaveBeenCalled();

    await cleanup();
  }, 60000);
});
