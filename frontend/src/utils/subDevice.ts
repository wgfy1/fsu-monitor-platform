import { Alarm, Device, SubDeviceCommStatus, SubDeviceCommStatusEntry } from '../types';
import { alarmApi } from '../services/api';
import {
  DEV_BATTERY, DEV_DC, DEV_DOOR, DEV_ENV, DEV_RECTIFIER,
} from './meterMapping';

/**
 * 旧版详情页的 5 个子设备入口（仅在**后端字典/心跳都没有数据**时兜底）
 *
 * 作用：厂家字典尚未上报的老设备仍能进入子设备页，并使用 HistoryChart 的
 * SUB_DEVICE_SERIES 旧测点配置查询历史。只要后端返回了字典驱动的子设备清单，
 * 就不会再使用这份固定配置。
 */
/**
 * 子设备业务名称（唯一映射入口，仅前端展示）
 *
 * 同时作为：
 *   - 列表/详情页主显示名称；
 *   - 无字典旧设备的兜底名称。
 *
 * 厂家原始 devName 仍保留在接口/字典/数据库及 vendorDevName 字段中，
 * 这里只决定展示名称，不改变任何状态或数据逻辑。
 */
const SUB_DEVICE_BUSINESS_NAMES = new Map<string, string>([
  [DEV_BATTERY, '电池'],
  [DEV_RECTIFIER, '交流'],
  [DEV_ENV, '温湿度'],
  [DEV_DOOR, '门磁'],
  [DEV_DC, '直流'],
]);

/** 旧版兜底入口直接由同一份业务名称映射派生，避免重复维护 */
const LEGACY_SUB_DEVICES: Array<{ devId: string; devName: string }> =
  Array.from(SUB_DEVICE_BUSINESS_NAMES, ([devId, devName]) => ({ devId, devName }));

const businessNameOf = (devId: string): string | null =>
  SUB_DEVICE_BUSINESS_NAMES.get(devId) ?? null;

/** 列表主显示名称：业务名称优先（同时作为旧版兜底），其次厂家原始名称 */
const displayNameOf = (devId: string, vendorName: string | null): string | null =>
  businessNameOf(devId) ?? vendorName;

/** 供页面在仅有 devId 时获取展示名称（不修改任何原始数据） */
export const getSubDeviceDisplayName = (devId: string, vendorName: string | null = null): string | null =>
  displayNameOf(devId, vendorName);

/**
 * 子设备列表项（页面展示用）
 *
 * 数据来源优先级：
 *   1) 后端 GET /devices/:id/sub-device-comm-status（厂家字典动态识别的功能子设备 + 心跳三态）
 *   2) 该接口无数据时，回退到 devices.latest_meters 中实际出现过的 devId（名称/心跳均未知）
 *
 * 前端**不推断**通信状态：回退项的 status 固定为 unknown，绝不默认在线或离线。
 */
export interface SubDeviceListItem {
  devId: string;
  /** 列表主显示名称（业务名称优先） */
  devName: string | null;
  /** 厂家原始 devName，仅内部保留，不覆盖接口/字典数据 */
  vendorDevName: string | null;
  status: SubDeviceCommStatus;
  lastHeartbeatAt: number | null;
}

/** 把后端返回的子设备状态整理成页面列表（去重、稳定排序） */
export function buildSubDeviceList(
  entries: SubDeviceCommStatusEntry[],
  device: Device | null
): SubDeviceListItem[] {
  const map = new Map<string, SubDeviceListItem>();

  for (const e of entries) {
    if (!e?.devId || map.has(e.devId)) continue;
    const vendorDevName = e.devName && e.devName.trim() ? e.devName.trim() : null;
    map.set(e.devId, {
      devId: e.devId,
      devName: displayNameOf(e.devId, vendorDevName),
      vendorDevName,
      status: e.status ?? 'unknown',
      lastHeartbeatAt: e.lastHeartbeatAt ?? null,
    });
  }

  // 字典/心跳都尚未上报时的兜底：
  //   1) 展示实时快照里确实存在的 devId，并补上旧版名称（若有）；
  //   2) 再补上旧版 5 个子设备入口，保证老设备仍能进入历史兜底页。
  // 不据此推断在线状态（一律 unknown），也不在内置清单之外臆造名称。
  if (map.size === 0) {
    for (const devId of Object.keys(device?.latestMeters ?? {})) {
      if (!devId || map.has(devId)) continue;
      map.set(devId, {
        devId,
        devName: displayNameOf(devId, null),
        vendorDevName: null,
        status: 'unknown',
        lastHeartbeatAt: null,
      });
    }
    for (const legacy of LEGACY_SUB_DEVICES) {
      if (map.has(legacy.devId)) continue;
      map.set(legacy.devId, {
        devId: legacy.devId,
        devName: displayNameOf(legacy.devId, null),
        vendorDevName: null,
        status: 'unknown',
        lastHeartbeatAt: null,
      });
    }
  }

  return Array.from(map.values()).sort((a, b) =>
    a.devId.localeCompare(b.devId, undefined, { numeric: true })
  );
}

/** 单页拉取条数（后端未限制 limit 上限，取 500 以减少往返） */
const ALARM_PAGE_SIZE = 500;
/** 最多翻页数（防御异常数据，避免无限循环；500 × 20 = 10000 条） */
const ALARM_MAX_PAGES = 20;

/**
 * 拉取某网关的**全部未恢复告警**
 *
 * 背景：原详情页只请求 `limit: 50`，未恢复告警超过 50 条时前端归类会漏判
 * 某些子设备的告警状态。这里改为分页取全，但**判定规则完全不变**：
 * 仍然只看 `resolved = 0` + `alarms.type === devId`。
 *
 * 只读取现有 GET /api/alarms，不新增后端接口，不改变后端判定。
 */
export async function fetchUnresolvedAlarms(deviceId: string): Promise<{
  items: Alarm[];
  total: number;
}> {
  const items: Alarm[] = [];
  let offset = 0;
  let total = 0;

  for (let page = 0; page < ALARM_MAX_PAGES; page += 1) {
    const res = await alarmApi.list({
      deviceId,
      resolved: 0,
      limit: ALARM_PAGE_SIZE,
      offset,
    });
    const batch = res.data?.items ?? [];
    total = res.data?.total ?? total;
    items.push(...batch);
    offset += batch.length;
    if (batch.length < ALARM_PAGE_SIZE || offset >= total) break;
  }

  return { items, total };
}

/** 子设备是否存在未恢复告警（现有规则：alarms.type === devId 且 resolved = 0） */
export function hasUnresolvedAlarmFor(alarms: Alarm[], devId: string): boolean {
  return alarms.some((a) => !a.resolved && a.type === devId);
}

/** 网关告警概况（只取 total 计数，不拉取整表） */
export async function fetchAlarmOverview(deviceId: string): Promise<{
  unresolved: number;
  total: number;
  resolved: number;
}> {
  const [unresolvedRes, totalRes] = await Promise.all([
    alarmApi.list({ deviceId, resolved: 0, limit: 1 }),
    alarmApi.list({ deviceId, limit: 1 }),
  ]);
  const unresolved = unresolvedRes.data?.total ?? 0;
  const total = totalRes.data?.total ?? 0;
  return { unresolved, total, resolved: Math.max(0, total - unresolved) };
}
