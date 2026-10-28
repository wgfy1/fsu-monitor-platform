/**
 * 子设备辅助函数测试
 *
 * 重点验证：
 *   1) 未恢复告警分页取全（修复原详情页 limit=50 导致漏判的问题）；
 *   2) 告警判定规则不变：只看 resolved=0 且 alarms.type === devId；
 *   3) 字典/心跳无数据时，列表回退到 latest_meters 且通信状态保持 unknown（不推断）。
 */
import { alarmApi } from '../../services/api';
import {
  buildSubDeviceList,
  fetchUnresolvedAlarms,
  hasUnresolvedAlarmFor,
} from '../subDevice';

jest.mock('../../services/api', () => ({
  alarmApi: { list: jest.fn() },
}));

const mockedList = alarmApi.list as unknown as jest.Mock;

function alarmOf(id: number, type: string, resolved = 0) {
  return {
    id, device_id: 'GW-001', type, severity: 'vendor', message: 'm', value: '1',
    resolved, resolved_at: null, created_at: Math.floor(Date.now() / 1000),
  };
}

beforeEach(() => {
  mockedList.mockReset();
});

it('未恢复告警按 500/页分页取全，不会因 50 条截断漏判', async () => {
  const ALL = Array.from({ length: 1200 }, (_, i) => alarmOf(i + 1, `dev-${(i % 5) + 1}`));
  mockedList.mockImplementation((params: any) => {
    const offset = Number(params.offset ?? 0);
    const limit = Number(params.limit ?? 0);
    return Promise.resolve({
      code: 0,
      message: 'ok',
      data: { items: ALL.slice(offset, offset + limit), total: ALL.length },
    });
  });

  const result = await fetchUnresolvedAlarms('GW-001');

  expect(result.items).toHaveLength(1200);
  expect(result.total).toBe(1200);
  expect(mockedList.mock.calls.map((c) => c[0].offset)).toEqual([0, 500, 1000]);
  for (const call of mockedList.mock.calls) {
    expect(call[0].deviceId).toBe('GW-001');
    expect(call[0].resolved).toBe(0);
    expect(call[0].limit).toBe(500);
  }
});

it('告警状态判定规则不变：resolved=0 且 type===devId', () => {
  const alarms = [
    alarmOf(1, '1061001', 0),
    alarmOf(2, '1061001', 1),
    alarmOf(3, '1064001', 0),
  ] as any[];

  expect(hasUnresolvedAlarmFor(alarms, '1061001')).toBe(true);
  expect(hasUnresolvedAlarmFor(alarms, '1064001')).toBe(true);
  expect(hasUnresolvedAlarmFor(alarms, '1120001')).toBe(false);
});

it('字典/心跳为空时回退 latest_meters + 旧版 5 个入口，状态保持 unknown', () => {
  const device: any = {
    latestMeters: {
      '1061001': { '13061001001': '53.2' },
      '1064001': { '23060001001': '408.5' },
    },
  };
  const list = buildSubDeviceList([], device);
  expect(list.map((d) => d.devId)).toEqual([
    '1061001', '1064001', '1120001', '1246001', '2060001',
  ]);
  expect(list.every((d) => d.status === 'unknown')).toBe(true);
  // 快照里的 devId 在旧版名称映射中存在时，名称一并补回
  expect(list.find((d) => d.devId === '1061001')?.devName).toBe('电池');
  expect(list.find((d) => d.devId === '1064001')?.devName).toBe('交流');
  expect(list.find((d) => d.devId === '1246001')?.devName).toBe('门磁');
});

it('五个固定 devId 显示业务名称，厂家原始名称保留在 vendorDevName', () => {
  const entries = [
    { devId: '1061001', devName: '48V蓄电池', status: 'offline' as const, lastHeartbeatAt: null },
    { devId: '1064001', devName: '48V交流屏_JJ', status: 'offline' as const, lastHeartbeatAt: null },
    { devId: '1120001', devName: '数字温湿度_CT_JJ', status: 'offline' as const, lastHeartbeatAt: null },
    { devId: '1246001', devName: '门磁_CT_JJ', status: 'offline' as const, lastHeartbeatAt: null },
    { devId: '2060001', devName: '48V直流屏_JJ', status: 'offline' as const, lastHeartbeatAt: null },
  ];
  const list = buildSubDeviceList(entries, null);
  expect(list.map((d) => d.devId)).toEqual([
    '1061001', '1064001', '1120001', '1246001', '2060001',
  ]);
  expect(list.map((d) => d.devName)).toEqual([
    '电池', '交流', '温湿度', '门磁', '直流',
  ]);
  expect(list.map((d) => d.vendorDevName)).toEqual([
    '48V蓄电池', '48V交流屏_JJ', '数字温湿度_CT_JJ', '门磁_CT_JJ', '48V直流屏_JJ',
  ]);
  expect(list.every((d) => d.status === 'offline')).toBe(true);
});

it('devName 为空时使用旧版/业务名称；非固定 devId 保留厂家名称', () => {
  const entries = [
    { devId: '1061001', devName: null, status: 'unknown' as const, lastHeartbeatAt: null },
    { devId: '1064001', devName: '', status: 'offline' as const, lastHeartbeatAt: null },
    { devId: '1120001', devName: '厂家温湿度', status: 'online' as const, lastHeartbeatAt: 1 },
    { devId: '9000001', devName: '厂家新设备', status: 'online' as const, lastHeartbeatAt: 1 },
  ];
  const list = buildSubDeviceList(entries, null);
  expect(list.find((d) => d.devId === '1061001')?.devName).toBe('电池');
  expect(list.find((d) => d.devId === '1064001')?.devName).toBe('交流');
  // 固定 devId 使用业务名称，但厂家原始名称仍保留
  expect(list.find((d) => d.devId === '1120001')?.devName).toBe('温湿度');
  expect(list.find((d) => d.devId === '1120001')?.vendorDevName).toBe('厂家温湿度');
  // 非固定 devId 使用厂家名称
  expect(list.find((d) => d.devId === '9000001')?.devName).toBe('厂家新设备');
  // unknown 不影响名称
  expect(list.find((d) => d.devId === '1061001')?.status).toBe('unknown');
  expect(list.find((d) => d.devId === '1061001')?.devName).toBe('电池');
});

it('后端返回字典驱动的子设备时，不再追加旧版固定清单', () => {
  const entries = [{
    devId: '9000001', devName: '厂家新设备', status: 'online' as const, lastHeartbeatAt: 1,
  }];
  const list = buildSubDeviceList(entries, { latestMeters: {} } as any);
  expect(list.map((d) => d.devId)).toEqual(['9000001']);
  expect(list[0].devName).toBe('厂家新设备');
  expect(list[0].vendorDevName).toBe('厂家新设备');
});
