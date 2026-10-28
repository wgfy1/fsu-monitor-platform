/**
 * 实时/历史测点通用筛选规则
 *
 * 覆盖：
 *   - meterId="2"、空名称、meterType=2/3/4、meterId="0" 均不进入普通遥测/历史测点列表；
 *   - 只有当前 devId 下 meterName 非空且 meterType=1 的点有效；
 *   - 测点名称只使用字典 meterName，不用 meterId 兜底。
 */
import {
  isValidTelemetryOption,
  pickHistoryMeters,
  pickSubDeviceHistoryMeters,
} from '../meterFilters';
import { FIXED_MODULE_METER_ORDER } from '../meterMapping';

const DEV = '1120001';

function opt(overrides: any = {}) {
  return {
    devId: DEV,
    devName: '数字温湿度_CT_JJ',
    meterId: '13120003001',
    meterName: '温度',
    meterType: 1,
    ...overrides,
  } as any;
}

describe('测点筛选规则', () => {
  it('接受有名称的 meterType=1 遥测点', () => {
    expect(isValidTelemetryOption(opt(), DEV)).toBe(true);
  });

  it('排除 meterId=2 与空名称点位', () => {
    expect(isValidTelemetryOption(opt({ meterId: '2', meterName: '' }), DEV)).toBe(false);
    expect(isValidTelemetryOption(opt({ meterId: '2', meterName: '内部点' }), DEV)).toBe(false);
    expect(isValidTelemetryOption(opt({ meterName: '' }), DEV)).toBe(false);
    expect(isValidTelemetryOption(opt({ meterName: '   ' }), DEV)).toBe(false);
  });

  it('排除 meterId=0（通信状态）', () => {
    expect(isValidTelemetryOption(opt({ meterId: '0', meterName: '通信状态', meterType: 2 }), DEV)).toBe(false);
    expect(isValidTelemetryOption(opt({ meterId: '0', meterName: '通信状态', meterType: 1 }), DEV)).toBe(false);
  });

  it('排除 meterType=2/3/4', () => {
    for (const meterType of [2, 3, 4, null, undefined]) {
      expect(isValidTelemetryOption(opt({ meterType }), DEV)).toBe(false);
    }
  });

  it('排除其他 devId', () => {
    expect(isValidTelemetryOption(opt({ devId: '1061001' }), DEV)).toBe(false);
  });

  it('历史测点列表只保留有效项，名称不使用 meterId 兜底', () => {
    const meters = pickHistoryMeters([
      opt(),
      opt({ meterId: '13120004001', meterName: '湿度' }),
      opt({ meterId: '2', meterName: '' }),
      opt({ meterId: '11120005001', meterName: '温度过高告警', meterType: 2 }),
      opt({ meterId: 'set1', meterName: '设置点', meterType: 3 }),
      opt({ meterId: 'ctl1', meterName: '控制点', meterType: 4 }),
      opt({ meterId: 'empty', meterName: '' }),
      opt({ devId: '1061001', meterId: '13061001001', meterName: '电池电压' }),
    ], DEV);

    expect(meters).toEqual([
      { meterId: '13120003001', label: '温度' },
      { meterId: '13120004001', label: '湿度' },
    ]);
    expect(meters.some((m) => m.label === '2' || m.label === 'empty')).toBe(false);
  });

  it('交流屏字典只含模块一时，历史测点补回模块二/三入口', () => {
    const AC = '1064001';
    const options = [
      { devId: AC, devName: '48V交流屏_JJ', meterId: '13060001001', meterName: '整流模块电流', meterType: 1 },
      { devId: AC, devName: '48V交流屏_JJ', meterId: '13060005001', meterName: '整流模块温度', meterType: 1 },
      { devId: AC, devName: '48V交流屏_JJ', meterId: '13060025001', meterName: '48V模块输出电压', meterType: 1 },
    ];

    const meters = pickSubDeviceHistoryMeters(options, AC, '48V交流屏_JJ');
    const labels = meters.map((m) => m.label);

    // 六个固定模块测点始终使用已确认业务名称
    expect(labels).toContain('整流模块电流001');
    expect(labels).toContain('整流模块电流002');
    expect(labels).toContain('整流模块电流003');
    expect(labels).toContain('整流模块温度001');
    expect(labels).toContain('整流模块温度002');
    expect(labels).toContain('整流模块温度003');
    expect(labels).toContain('48V模块输出电压');
    // 与旧版交流屏顺序一致：模块输出电压之后是电流001/002/003 → 温度001/002/003
    const fixedStart = meters.findIndex((m) => m.meterId === FIXED_MODULE_METER_ORDER[0]);
    expect(fixedStart).toBeGreaterThan(0);
    expect(meters.slice(fixedStart, fixedStart + 6).map((m) => m.meterId))
      .toEqual(FIXED_MODULE_METER_ORDER);
    // 不重复
    expect(new Set(meters.map((m) => m.meterId)).size).toBe(meters.length);
  });

  it('交流屏字典完整包含模块一/二/三时，不重复补入口', () => {
    const AC = '1064001';
    const ids = ['13060001001', '13060001002', '13060001003', '13060005001', '13060005002', '13060005003'];
    const options = ids.map((meterId) => ({
      devId: AC,
      devName: '48V交流屏_JJ',
      meterId,
      meterName: meterId.includes('13060001') ? '整流模块电流' : '整流模块温度',
      meterType: 1,
    }));

    const meters = pickSubDeviceHistoryMeters(options, AC, '48V交流屏_JJ');
    expect(meters.filter((m) => m.label === '整流模块电流001')).toHaveLength(1);
    expect(meters.filter((m) => m.label === '整流模块电流002')).toHaveLength(1);
    expect(meters.filter((m) => m.label === '整流模块电流003')).toHaveLength(1);
    expect(meters.filter((m) => m.label === '整流模块温度001')).toHaveLength(1);
    expect(meters.filter((m) => m.label === '整流模块温度002')).toHaveLength(1);
    expect(meters.filter((m) => m.label === '整流模块温度003')).toHaveLength(1);
    const fixedStart = meters.findIndex((m) => m.meterId === FIXED_MODULE_METER_ORDER[0]);
    expect(fixedStart).toBeGreaterThanOrEqual(0);
    expect(meters.slice(fixedStart, fixedStart + 6).map((m) => m.meterId))
      .toEqual(FIXED_MODULE_METER_ORDER);
    expect(new Set(meters.map((m) => m.meterId)).size).toBe(meters.length);
  });

  it('交流屏历史测点包含浮充/均充电压设定值，旧均浮充状态点不进入候选', () => {
    const AC = '1064001';
    const options = [
      { devId: AC, devName: '48V交流屏_JJ', meterId: '23060001001', meterName: '交流输入线电压Uab', meterType: 1 },
      // 旧状态点即使被厂家标成遥测，也不再进入交流屏历史候选
      { devId: AC, devName: '48V交流屏_JJ', meterId: '12060029001', meterName: '均/浮充状态', meterType: 1 },
    ];

    const meters = pickSubDeviceHistoryMeters(options, AC, '48V交流屏_JJ');
    const byId = new Map(meters.map((m) => [m.meterId, m.label]));

    expect(byId.get('13060059001')).toBe('浮充电压设定值');
    expect(byId.get('13060061001')).toBe('均充电压设定值');
    expect(byId.has('12060029001')).toBe(false);
    // 其它交流屏测点不受影响
    expect(byId.get('23060001001')).toBe('交流输入线电压Uab');
    // 每个 meterId 只出现一次
    expect(new Set(meters.map((m) => m.meterId)).size).toBe(meters.length);
  });

  it('非交流子设备不补模块测点入口', () => {
    const meters = pickSubDeviceHistoryMeters([
      opt(),
      opt({ meterId: '13120004001', meterName: '湿度' }),
    ], DEV, '数字温湿度_CT_JJ');
    expect(meters.every((m) => !m.meterId.startsWith('130600'))).toBe(true);
  });
});
