import { computeSiteStatusCounts } from '../siteStats';

/** 造站点：只关心 status，其余字段与统计无关 */
const site = (status: 'normal' | 'alarm' | 'offline' | 'unassigned') => ({ status });

describe('computeSiteStatusCounts', () => {
  describe('无站点', () => {
    it('全部为 0，不出现 NaN', () => {
      const c = computeSiteStatusCounts([]);
      expect(c).toEqual({ normal: 0, alarm: 0, offline: 0, unassigned: 0, total: 0 });
      expect(JSON.stringify(c)).not.toMatch(/NaN|Infinity/);
    });
  });

  describe('单一状态', () => {
    it('全部正常', () => {
      const c = computeSiteStatusCounts([site('normal'), site('normal')]);
      expect(c).toMatchObject({ normal: 2, alarm: 0, offline: 0, total: 2 });
    });

    it('全部告警', () => {
      const c = computeSiteStatusCounts([site('alarm')]);
      expect(c).toMatchObject({ normal: 0, alarm: 1, offline: 0, total: 1 });
    });

    it('全部离线', () => {
      const c = computeSiteStatusCounts([site('offline'), site('offline'), site('offline')]);
      expect(c).toMatchObject({ normal: 0, alarm: 0, offline: 3, total: 3 });
    });
  });

  describe('混合状态', () => {
    it('正常 2 / 告警 1 / 离线 3', () => {
      const c = computeSiteStatusCounts([
        site('normal'), site('normal'),
        site('alarm'),
        site('offline'), site('offline'), site('offline'),
      ]);
      expect(c).toMatchObject({ normal: 2, alarm: 1, offline: 3, unassigned: 0, total: 6 });
    });

    it('未分配站点单独计数，不混入正常/告警/离线', () => {
      const c = computeSiteStatusCounts([
        site('normal'), site('unassigned'), site('unassigned'),
      ]);
      expect(c).toMatchObject({ normal: 1, alarm: 0, offline: 0, unassigned: 2, total: 3 });
      // 首页展示的三块之和小于总数，这是既定口径（unassigned 不展示）
      expect(c.normal + c.alarm + c.offline).toBe(1);
      expect(c.total).toBe(3);
    });
  });

  describe('统计口径约束', () => {
    it('每个站点只计一次，四类之和恒等于总数', () => {
      const list = [
        site('normal'), site('alarm'), site('offline'), site('unassigned'),
        site('normal'), site('alarm'),
      ];
      const c = computeSiteStatusCounts(list);
      expect(c.normal + c.alarm + c.offline + c.unassigned).toBe(c.total);
      expect(c.total).toBe(list.length);
    });

    it('不修改入参', () => {
      const list = [site('normal'), site('alarm')];
      const snapshot = JSON.stringify(list);
      computeSiteStatusCounts(list);
      expect(JSON.stringify(list)).toBe(snapshot);
    });

    it('未识别的状态值不计入任何一类，但计入总数', () => {
      const c = computeSiteStatusCounts([{ status: 'whatever' as any }]);
      expect(c).toMatchObject({ normal: 0, alarm: 0, offline: 0, unassigned: 0, total: 1 });
    });
  });
});
