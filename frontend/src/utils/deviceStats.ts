import { Device } from '../types';

/**
 * 设备在线 / 离线统计
 *
 * 统计口径**完全沿用平台既有定义**，不在这里新增任何状态判断：
 *   devices.status 在数据库层是 TEXT NOT NULL DEFAULT 'offline'，
 *   写入侧只有两个取值（DeviceService 的 status: 'online' | 'offline'，
 *   以及各 UPDATE 语句里的字面量 'online' / 'offline'），
 *   前端 Device.status 同样是 'online' | 'offline' 联合类型。
 * 因此 total = online + offline 恒成立，不存在被丢弃的第三种状态。
 */
export interface DeviceStatusStats {
  /** 设备总数 = online + offline */
  total: number;
  /** 在线设备数 */
  online: number;
  /** 离线设备数 */
  offline: number;
  /**
   * 在线率（0~100 的百分数，保留一位小数）。
   * total 为 0 时为 **null** —— 不返回 0、NaN 或 Infinity，
   * 由调用方决定显示「—」还是隐藏，避免把"没有设备"误读成"在线率 0%"。
   */
  onlineRate: number | null;
}

/**
 * 由设备列表计算在线 / 离线统计
 *
 * 与首页原有实现保持一致：`d.status === 'online'` 计为在线，
 * 其余计为离线（原实现单独 filter 'offline'，因取值域封闭，两者结果相同；
 * 这里改成"非在线即离线"，保证 total 恒等于 online + offline，
 * 即使将来出现取值域外的脏数据也不会让三者的和与总数对不上）。
 */
export function computeDeviceStatusStats(devices: readonly Pick<Device, 'status'>[]): DeviceStatusStats {
  const total = devices.length;
  const online = devices.filter((d) => d.status === 'online').length;
  const offline = total - online;

  return {
    total,
    online,
    offline,
    onlineRate: total > 0 ? Math.round((online / total) * 1000) / 10 : null,
  };
}

/**
 * 在线率的展示文本：null（无设备）→ 「—」，其余 → 「xx.x%」
 * 只做格式化，不参与任何业务判断。
 */
export function formatOnlineRate(rate: number | null): string {
  return rate === null ? '—' : `${rate}%`;
}
