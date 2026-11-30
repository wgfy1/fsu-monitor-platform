/**
 * 报表统计的纯函数（不依赖 React / 接口，便于单元测试）
 *
 * 抽出的动机：运行报表与报警报表里的分档、截断展示等逻辑，
 * 放在组件内只能用「在测试里重写一遍同样的逻辑」来验证，测不到真实代码。
 * 提到这里后，组件与测试引用同一份实现。
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface LastSeenBucket {
  /** 分档名称（展示用） */
  name: string;
  /** 该档设备数 */
  count: number;
}

/**
 * 最后通信时间分档统计（运行报表）
 *
 * @param devices   设备列表（只需 id 与 last_seen，毫秒时间戳）
 * @param rangeStartMs 所选时间范围左端（含）
 * @param rangeEndMs   所选时间范围右端（含）——**分档基准**，不是"当前时间"
 *
 * 最后通信时间不在 [rangeStartMs, rangeEndMs] 内的设备不计入：
 * 它们在所选范围内没有通信记录，计进来会得到与筛选无关的固定结果。
 */
export function bucketByLastSeen(
  devices: ReadonlyArray<{ last_seen: number }>,
  rangeStartMs: number,
  rangeEndMs: number
): LastSeenBucket[] {
  const buckets = [
    { name: '≤1 小时', min: 0, max: HOUR_MS, count: 0 },
    { name: '1~24 小时', min: HOUR_MS, max: DAY_MS, count: 0 },
    { name: '1~7 天', min: DAY_MS, max: 7 * DAY_MS, count: 0 },
    { name: '>7 天', min: 7 * DAY_MS, max: Infinity, count: 0 },
  ];
  for (const d of devices) {
    const lastSeen = Number(d.last_seen || 0);
    if (!lastSeen) continue;
    if (lastSeen < rangeStartMs || lastSeen > rangeEndMs) continue;
    const age = rangeEndMs - lastSeen;
    const b = buckets.find((x) => age >= x.min && age < x.max);
    if (b) b.count += 1;
  }
  return buckets.map((b) => ({ name: b.name, count: b.count }));
}

/** 最后通信时间落在所选范围内的设备数 */
export function countInRange(
  devices: ReadonlyArray<{ last_seen: number }>,
  rangeStartMs: number,
  rangeEndMs: number
): number {
  return devices.filter((d) => {
    const t = Number(d.last_seen || 0);
    return t >= rangeStartMs && t <= rangeEndMs;
  }).length;
}

/**
 * 告警报表「告警总数」的展示值
 *
 * 截断时**不能**继续显示为完整总数：返回下限字符串（如 ≥ 2,000），
 * 未截断时返回已加载条数（此时它就是真实总数）。
 */
export function alarmTotalDisplay(
  truncated: boolean,
  loadedCount: number,
  maxFetch: number
): number | string {
  if (!truncated) return loadedCount;
  return `≥ ${maxFetch.toLocaleString('zh-CN')}`;
}

/**
 * 截断时哪些筛选不可用
 *
 * 站点与设备筛选依赖"已加载的这批告警"，截断后结果不可靠
 * （某站点的告警可能正好在被丢掉的尾部），必须禁用。
 * 级别是单条告警自身的属性，截断后仍可正确过滤已加载数据。
 */
export function disabledFiltersWhenTruncated(truncated: boolean): {
  site: boolean;
  device: boolean;
  level: boolean;
} {
  return { site: truncated, device: truncated, level: false };
}

// ============================================================
// 下拉数据映射（电价方案「适用范围」）
// ============================================================

export interface SiteLike { id: number; name: string }
export interface TenantLike { id: string; name: string }

/** 站点 → Select 选项：value 用原始 id 的字符串形式（保存时仍写回 id） */
export function toSiteOptions(sites: ReadonlyArray<SiteLike>) {
  return sites.map((s) => ({ value: String(s.id), label: s.name }));
}

/** 租户 → Select 选项：value 用租户 id（本身即字符串） */
export function toTenantOptions(tenants: ReadonlyArray<TenantLike>) {
  return tenants.map((t) => ({ value: t.id, label: t.name }));
}

// ============================================================
// 电价类型切换判定（M1）
// ============================================================

export type PricingTypeKey = 'fixed' | 'tou' | 'tiered';

/**
 * 切换到目标类型时是否需要二次确认
 *
 * 只有「切到固定电价且已配置分时时段」才会丢失数据 ——
 * 固定电价不使用 periods，保存时会把它清空。
 * 切到 tou/tiered 两者共用 periods 结构，不会丢数据。
 */
export function needsConfirmForTypeSwitch(
  next: PricingTypeKey,
  periods: ReadonlyArray<unknown> | null | undefined
): boolean {
  return next === 'fixed' && Array.isArray(periods) && periods.length > 0;
}

// ============================================================
// 适用范围与 scopeIds 的一致性（A-5）
// ============================================================

export type TariffScopeKey = 'all' | 'site' | 'tenant';

/**
 * 站点/租户选项的加载状态
 *
 * 必须区分这四种，否则「接口失败」和「成功返回空数组」会被当成同一件事：
 *   - idle    尚未发起加载（弹窗未打开）
 *   - loading 加载中
 *   - loaded  加载成功（选项可能为空数组，那也是**可信的**结果）
 *   - failed  加载失败（选项不可信，不能用来校验 ID）
 */
export type ScopeOptionsStatus = 'idle' | 'loading' | 'loaded' | 'failed';

/** 保存前校验 scopeIds 的结果 */
export type ScopeIdsCheck =
  | { ok: true; ids: string[] }
  | { ok: false; reason: 'loading' | 'failed' | 'no_options' | 'invalid_ids'; message: string };

/**
 * 保存前校验并收敛 scopeIds
 *
 * 与旧版 `normalizeScopeIds` 的关键区别：**不再把「清单为空」当成「跳过校验」**。
 * 旧实现在接口失败或成功返回空数组时都会原样放行，导致未经验证的 ID 被保存。
 *
 * 规则：
 *   - all                → 始终 []（全平台不携带任何对象 ID）
 *   - site/tenant + 未加载中 → 拒绝（提示等待）
 *   - site/tenant + 失败    → 拒绝（提示重试）
 *   - site/tenant + 成功但无选项 → 拒绝非空 ID（空 ID 可保存，但表单 required 已拦截）
 *   - site/tenant + 成功有选项 → 只保留属于该清单的 ID；有非法 ID 则整体拒绝，
 *                               而不是静默丢弃（静默丢弃会让用户以为保存成功了另一批 ID）
 */
export function checkScopeIdsForSave(params: {
  scope: TariffScopeKey;
  scopeIds: ReadonlyArray<string> | null | undefined;
  status: ScopeOptionsStatus;
  validIds: ReadonlyArray<string> | null | undefined;
}): ScopeIdsCheck {
  const { scope, scopeIds, status, validIds } = params;
  const ids = Array.isArray(scopeIds)
    ? scopeIds.filter((x) => typeof x === 'string' && x.trim() !== '')
    : [];

  if (scope === 'all') return { ok: true, ids: [] };

  const label = scope === 'site' ? '站点' : '租户';

  if (status === 'idle' || status === 'loading') {
    return { ok: false, reason: 'loading', message: `${label}选项尚在加载，请稍候再保存` };
  }
  if (status === 'failed') {
    return {
      ok: false,
      reason: 'failed',
      message: `无法加载${label}列表，保存已取消。请关闭弹窗后重试`,
    };
  }

  const allowed = new Set(Array.isArray(validIds) ? validIds : []);

  // 加载成功但没有任何选项：任何非空 ID 都不可能是有效的
  if (allowed.size === 0) {
    if (ids.length === 0) {
      // 没有选任何 ID 时允许通过（是否必填由表单 required 决定）
      return { ok: true, ids: [] };
    }
    return {
      ok: false,
      reason: 'no_options',
      message: `当前没有可选的${label}，无法保存已选择的 ${ids.length} 个${label}`,
    };
  }

  const invalid = ids.filter((id) => !allowed.has(id));
  if (invalid.length > 0) {
    return {
      ok: false,
      reason: 'invalid_ids',
      message: `有 ${invalid.length} 个${label}已不存在，请重新选择`,
    };
  }

  return { ok: true, ids };
}

/**
 * 范围类型切换时该清空哪些值
 *
 * 返回 null 表示「类型没变、无需处理」——避免用户重复选择同一类型时
 * 把已选好的 ID 误清空。
 */
export function scopeIdsAfterScopeChange(
  prevScope: TariffScopeKey | undefined,
  nextScope: TariffScopeKey
): string[] | null {
  if (prevScope === nextScope) return null;
  return [];
}
