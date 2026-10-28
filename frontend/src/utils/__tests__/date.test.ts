/**
 * 自定义历史时间范围换算
 *
 * 开始取整秒起点、结束取整秒末尾；开始晚于结束/非法日期返回 null。
 * 组件仍使用现有 fsu-history 的 start/end 参数。
 */
import dayjs from 'dayjs';
import { resolveHistoryWindow, toQueryWindow } from '../date';

describe('toQueryWindow', () => {
  it('换算为毫秒 start/end，结束包含整秒', () => {
    const start = dayjs('2026-10-01 00:00:00');
    const end = dayjs('2026-10-02 00:00:00');
    const win = toQueryWindow(start, end);
    expect(win).not.toBeNull();
    expect(win!.start).toBe(start.startOf('second').valueOf());
    expect(win!.end).toBe(end.endOf('second').valueOf());
    expect(win!.end - win!.start).toBe(24 * 60 * 60 * 1000 + 999);
  });

  it('开始晚于结束时返回 null', () => {
    const start = dayjs('2026-10-02 00:00:00');
    const end = dayjs('2026-10-01 00:00:00');
    expect(toQueryWindow(start, end)).toBeNull();
  });

  it('非法日期返回 null', () => {
    expect(toQueryWindow(dayjs('not-a-date'), dayjs())).toBeNull();
  });
});

describe('resolveHistoryWindow', () => {
  const now = 1760000000000;

  it('24h/7d/30d 快捷档位仍按时长计算', () => {
    expect(resolveHistoryWindow('24h', null, now)).toEqual({
      start: now - 24 * 60 * 60 * 1000,
      end: now,
    });
    expect(resolveHistoryWindow('7d', null, now)).toEqual({
      start: now - 7 * 24 * 60 * 60 * 1000,
      end: now,
    });
    expect(resolveHistoryWindow('30d', null, now)).toEqual({
      start: now - 30 * 24 * 60 * 60 * 1000,
      end: now,
    });
  });

  it('已应用自定义时间时直接使用自定义 start/end', () => {
    const custom = { start: 1760000000000 - 3600000, end: 1760000000000 };
    expect(resolveHistoryWindow('24h', custom, now)).toEqual(custom);
  });
});
