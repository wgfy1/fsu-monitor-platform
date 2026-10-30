import { Site } from '../types';

/**
 * 站点状态统计（首页「站点状态」卡片）
 *
 * 口径**完全沿用优化前**：按后端返回的每个站点 `site.status` 归类，
 * 该字段由后端 SiteService.computeStatus 计算（无设备→unassigned、
 * 有未解决告警→alarm、设备全离线→offline、其余→normal）。
 * 前端只做计数，不用设备在线数推算，也不把设备离线等同于站点告警。
 *
 * 后端还存在第四种状态 unassigned（无关联设备的站点）。按需求本次
 * **不展示**，因此三块之和可能小于站点总数 —— 这是既定的展示口径，
 * 不是漏统计，故单独把 unassigned 也返回出来便于核对。
 */
export interface SiteStatusCounts {
  /** 正常站点 */
  normal: number;
  /** 告警站点 */
  alarm: number;
  /** 离线站点 */
  offline: number;
  /** 未分配设备的站点（后端第四种状态；首页不展示，仅用于核对口径） */
  unassigned: number;
  /** 参与统计的站点总数（= 后端返回的站点条数） */
  total: number;
}

/**
 * 由站点列表计算各状态数量
 *
 * 每个站点在数组中只出现一次，filter 计数天然不会重复统计同一站点。
 */
export function computeSiteStatusCounts(sites: readonly Pick<Site, 'status'>[]): SiteStatusCounts {
  return {
    normal: sites.filter((s) => s.status === 'normal').length,
    alarm: sites.filter((s) => s.status === 'alarm').length,
    offline: sites.filter((s) => s.status === 'offline').length,
    unassigned: sites.filter((s) => s.status === 'unassigned').length,
    total: sites.length,
  };
}
