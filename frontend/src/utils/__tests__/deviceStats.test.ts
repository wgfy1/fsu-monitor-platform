import { computeDeviceStatusStats, formatOnlineRate } from '../deviceStats';

/** 造设备：只关心 status，其余字段与统计无关 */
const dev = (status: 'online' | 'offline') => ({ status });

describe('computeDeviceStatusStats', () => {
  describe('设备总数为 0（空状态）', () => {
    const stats = computeDeviceStatusStats([]);

    it('总数 / 在线 / 离线都是 0', () => {
      expect(stats.total).toBe(0);
      expect(stats.online).toBe(0);
      expect(stats.offline).toBe(0);
    });

    it('在线率为 null，不是 NaN / Infinity / 0', () => {
      expect(stats.onlineRate).toBeNull();
      expect(Number.isNaN(stats.onlineRate as any)).toBe(false);
    });

    it('展示文本为占位符「—」', () => {
      expect(formatOnlineRate(stats.onlineRate)).toBe('—');
    });
  });

  describe('全部在线', () => {
    const stats = computeDeviceStatusStats([dev('online'), dev('online'), dev('online')]);

    it('在线 3 / 离线 0 / 总数 3', () => {
      expect(stats).toMatchObject({ total: 3, online: 3, offline: 0 });
    });

    it('在线率 100%', () => {
      expect(stats.onlineRate).toBe(100);
      expect(formatOnlineRate(stats.onlineRate)).toBe('100%');
    });
  });

  describe('全部离线', () => {
    const stats = computeDeviceStatusStats([dev('offline'), dev('offline')]);

    it('在线 0 / 离线 2 / 总数 2', () => {
      expect(stats).toMatchObject({ total: 2, online: 0, offline: 2 });
    });

    it('在线率 0%（有设备时的 0，不是空状态的 null）', () => {
      expect(stats.onlineRate).toBe(0);
      expect(formatOnlineRate(stats.onlineRate)).toBe('0%');
    });
  });

  describe('在线与离线混合', () => {
    it('2 在线 / 3 离线 → 总数 5，在线率 40%', () => {
      const stats = computeDeviceStatusStats([
        dev('online'), dev('online'), dev('offline'), dev('offline'), dev('offline'),
      ]);
      expect(stats).toMatchObject({ total: 5, online: 2, offline: 3 });
      expect(stats.onlineRate).toBe(40);
    });

    it('在线率保留一位小数（1/3 → 33.3%）', () => {
      const stats = computeDeviceStatusStats([dev('online'), dev('offline'), dev('offline')]);
      expect(stats.onlineRate).toBe(33.3);
      expect(formatOnlineRate(stats.onlineRate)).toBe('33.3%');
    });

    it('在线率四舍五入到一位小数（2/3 → 66.7%）', () => {
      const stats = computeDeviceStatusStats([dev('online'), dev('online'), dev('offline')]);
      expect(stats.onlineRate).toBe(66.7);
    });
  });

  describe('统计口径：总数恒等于在线 + 离线', () => {
    const CASES: { status: 'online' | 'offline' }[][] = [
      [],
      [dev('online')],
      [dev('offline')],
      [dev('online'), dev('offline')],
      Array.from({ length: 37 }, (_, i) => dev(i % 3 === 0 ? 'online' : 'offline')),
    ];

    // it.each 把内层数组当作「参数列表」，所以每个用例要再包一层，否则传进去的是单个设备对象
    it.each(CASES.map((c) => [c]))('用例 %#：total === online + offline', (list: { status: 'online' | 'offline' }[]) => {
      const stats = computeDeviceStatusStats(list);
      expect(stats.total).toBe(stats.online + stats.offline);
    });
  });

  describe('不修改入参', () => {
    it('传入的数组内容保持不变', () => {
      const list = [dev('online'), dev('offline')];
      const snapshot = JSON.stringify(list);
      computeDeviceStatusStats(list);
      expect(JSON.stringify(list)).toBe(snapshot);
    });
  });
});

describe('formatOnlineRate', () => {
  it('null → 「—」', () => {
    expect(formatOnlineRate(null)).toBe('—');
  });

  it('0 → 「0%」（不是占位符）', () => {
    expect(formatOnlineRate(0)).toBe('0%');
  });

  it('100 → 「100%」', () => {
    expect(formatOnlineRate(100)).toBe('100%');
  });

  it('小数原样带出（33.3 → 「33.3%」）', () => {
    expect(formatOnlineRate(33.3)).toBe('33.3%');
  });
});
