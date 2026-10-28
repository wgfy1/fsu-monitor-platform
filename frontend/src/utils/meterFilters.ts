import { RemoteMeterOption } from '../types';
import {
  AC_DEPRECATED_METER_IDS,
  AC_SETPOINT_METERS,
  DEV_RECTIFIER,
  FIXED_MODULE_METER_IDS,
  MODULE_METERS,
  orderAcLegacyMeters,
} from './meterMapping';

/**
 * 实时/历史测点筛选规则（统一入口）
 *
 * 只接受厂家字典中：
 *   - 当前子设备 devId；
 *   - meterId 非空，且不是内部通信状态 0 / 空名称内部点 2；
 *   - meterName 非空；
 *   - meterType === 1（遥测）。
 *
 * 空名称点位绝不用 meterId 代替名称；meterType=2/3/4、meterId=0/2 均不进入普通遥测列表。
 */
const INTERNAL_METER_IDS = new Set(['0', '2']);

/**
 * 厂家字典加载状态（实时/历史统一使用）
 *
 * - loading：请求进行中，不得提前回退旧测点；
 * - error：请求失败，不得回退旧测点；
 * - ready + dictAvailable=false：明确确认该设备没有厂家字典，才允许旧清单兜底；
 * - ready + dictAvailable=true：字典存在，即使没有有效测点也不回退。
 */
export type DictionaryState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; dictAvailable: boolean; options: RemoteMeterOption[] };

export function isValidTelemetryOption(o: RemoteMeterOption, devId: string): boolean {
  if (o.devId !== devId) return false;
  const meterId = String(o.meterId ?? '').trim();
  const meterName = String(o.meterName ?? '').trim();
  return (
    !!meterId &&
    !!meterName &&
    !INTERNAL_METER_IDS.has(meterId) &&
    o.meterType === 1
  );
}

/** 历史数据页的测点候选（只保留字典中有效、有名称的遥测点） */
export function pickHistoryMeters(
  options: RemoteMeterOption[],
  devId: string
): Array<{ meterId: string; label: string }> {
  return options
    .filter((o) => isValidTelemetryOption(o, devId))
    .map((o) => ({
      meterId: String(o.meterId ?? '').trim(),
      label: String(o.meterName ?? '').trim(),
    }));
}

/**
 * 子设备历史页测点候选
 *
 * 在字典有效测点基础上，恢复交流屏的固定业务测点入口：
 *   - 整流模块电流/温度/输出电压（MODULE_METERS）；
 *   - 浮充电压设定值 13060059001、均充电压设定值 13060061001（AC_SETPOINT_METERS）。
 * 字典未覆盖时仍可被选中并查询历史；设备没有历史数据时曲线/明细为空，
 * 这里只增加“可选测点”，不会生成任何历史记录或伪造数值。
 *
 * 旧点位 12060029001「均/浮充状态」已废弃，即使字典仍下发也排除。
 */
export function pickSubDeviceHistoryMeters(
  options: RemoteMeterOption[],
  devId: string,
  devName: string | null
): Array<{ meterId: string; label: string }> {
  const isAc = devId === DEV_RECTIFIER || String(devName ?? '').includes('交流');
  const base = pickHistoryMeters(options, devId).filter(
    (m) => !isAc || !AC_DEPRECATED_METER_IDS.has(m.meterId)
  );
  if (!isAc) return base;

  // 当前 devId 字典里出现过的 meterId（含被 type/名称过滤掉的项）：
  // 已出现但不合格的测点不在前端补回，避免绕过 meterType 过滤。
  const dictionaryMeterIds = new Set(
    options
      .filter((o) => o.devId === devId)
      .map((o) => String(o.meterId ?? '').trim())
      .filter(Boolean)
  );

  const map = new Map(base.map((m) => [m.meterId, m]));
  for (const [meterId, label] of Object.entries(MODULE_METERS)) {
    const isFixedModule = FIXED_MODULE_METER_IDS.has(meterId);

    if (map.has(meterId)) {
      // 六个固定模块测点始终使用已确认的业务名称
      if (isFixedModule) map.set(meterId, { meterId, label });
      continue;
    }
    // 六个固定模块测点无论字典是否包含都必须在历史筛选中出现
    if (isFixedModule) {
      map.set(meterId, { meterId, label });
      continue;
    }
    // 其它模块点：字典已出现但被过滤时不回补
    if (dictionaryMeterIds.has(meterId)) continue;
    map.set(meterId, { meterId, label });
  }

  // 浮充/均充电压设定值是固定业务测点：无论字典是否包含都提供入口，
  // 查询结果只来自 fsu_data_history 中真实的厂家点位记录。
  for (const [meterId, label] of Object.entries(AC_SETPOINT_METERS)) {
    map.set(meterId, { meterId, label });
  }

  return orderAcLegacyMeters(Array.from(map.values()));
}
