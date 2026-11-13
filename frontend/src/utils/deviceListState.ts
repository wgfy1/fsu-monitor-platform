/**
 * 设备管理列表页的「返回还原」状态
 *
 * 问题：列表 → 设备详情 → 返回列表，分页/搜索/筛选被重置回第 1 页。
 * 根因：这些状态原本只存在 DeviceList 组件的 useState 里，路由切换时组件卸载，
 * 状态随组件一起销毁；返回列表是重新挂载，一切回到初值。
 *
 * 方案（唯一状态来源 = URL query）：
 *   1) 页码 / pageSize / 关键词 / 租户 / 站点 / 状态全部写进 URL query，
 *      列表组件只读 URL —— 地址不变，状态就不丢；刷新、复制链接、浏览器后退
 *      都天然还原。
 *   2) 进入详情时把完整列表地址作为路由 state（fromList）带过去，
 *      详情页「返回列表」据此导航；多级导航（详情 → 子设备 → 详情）原样透传。
 *   3) 没有 fromList（地址栏直接打开、外部链接、新标签页）→ 回到默认列表首页。
 *
 * 不再使用 sessionStorage / 访问标识 / 模块级标记：
 *   分页与筛选本就能从 URL 完整恢复，额外状态只会带来"旧记录被误认领"的风险。
 */

export const DEVICE_LIST_PATH = '/devices';

/** 列表查询状态（与 URL query 一一对应） */
export interface DeviceListQuery {
  /** 当前页码，从 1 开始 */
  page: number;
  /** 每页条数 */
  pageSize: number;
  /** 设备ID关键词 */
  q: string;
  /** 归属租户（仅平台管理员；`__all__` / `__platform__` / 租户ID） */
  tenant: string;
  /** 归属站点（普通租户；`__all__` / 站点ID） */
  site: string;
  /** 设备状态：all / online / offline */
  status: string;
}

/** 缺省值：任何非法/缺失参数都回落到这里，保证 URL 干净可分享 */
export const DEFAULT_DEVICE_LIST_QUERY: DeviceListQuery = {
  page: 1,
  pageSize: 10,
  q: '',
  tenant: '',
  site: '',
  status: 'all',
};

/** 每页条数只接受分页器提供的档位，防止 URL 里出现荒谬值 */
const PAGE_SIZES = [10, 20, 50, 100];
/** 设备状态的合法取值（与 DeviceList 的 DeviceStatusFilter 一致） */
const STATUS_VALUES = ['all', 'online', 'offline'];

/** 从 URL query（可带或不带前导 '?'）解析列表状态；非法值一律回落，绝不抛错 */
export function parseDeviceListQuery(search: string): DeviceListQuery {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);

  const rawPage = Number(params.get('page'));
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;

  const rawPageSize = Number(params.get('pageSize'));
  const pageSize = PAGE_SIZES.includes(rawPageSize)
    ? rawPageSize
    : DEFAULT_DEVICE_LIST_QUERY.pageSize;

  const rawStatus = params.get('status') || '';
  const status = STATUS_VALUES.includes(rawStatus) ? rawStatus : 'all';

  return {
    page,
    pageSize,
    q: params.get('q') || '',
    tenant: params.get('tenant') || '',
    site: params.get('site') || '',
    status,
  };
}

/** 转为 URLSearchParams；默认值不写入，保持地址可读 */
export function deviceListQueryParams(query: DeviceListQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== DEFAULT_DEVICE_LIST_QUERY.pageSize) {
    params.set('pageSize', String(query.pageSize));
  }
  if (query.q) params.set('q', query.q);
  if (query.tenant) params.set('tenant', query.tenant);
  if (query.site) params.set('site', query.site);
  if (query.status && query.status !== 'all') params.set('status', query.status);
  return params;
}

/** 序列化为 query 字符串（不带前导 '?'）；默认值不写入，保持地址可读 */
export function stringifyDeviceListQuery(query: DeviceListQuery): string {
  return deviceListQueryParams(query).toString();
}

/** 完整列表地址（当前列表页所在地址） */
export function buildDeviceListUrl(query: DeviceListQuery): string {
  const search = stringifyDeviceListQuery(query);
  return search ? `${DEVICE_LIST_PATH}?${search}` : DEVICE_LIST_PATH;
}

/**
 * 只接受本平台的设备列表地址，拒绝外部/异常值。
 * 返回 pathname + search（不含 origin），保证 navigate 只会得到站内路径。
 */
export function normalizeDeviceListUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const url = new URL(raw, window.location.origin);
    if (url.origin !== window.location.origin) return null;
    if (url.pathname !== DEVICE_LIST_PATH) return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

/** 设备详情页携带的列表来源（只含一个字段：完整列表地址） */
export interface DeviceListContext {
  fromList: string;
}

/**
 * 取出可继续向下游透传的列表上下文
 *
 * 用于「设备详情 → 子设备详情」这类中途跳转：子设备页只是过路页，
 * 不能把设备详情 URL 当成最终列表地址，也不该把列表来源弄丢。
 * 地址同样经过 normalizeDeviceListUrl 校验，非法值一律丢弃。
 */
export function pickDeviceListContext(locationState: unknown): DeviceListContext | null {
  const fromList = normalizeDeviceListUrl((locationState as Record<string, unknown> | null)?.fromList);
  return fromList ? { fromList } : null;
}

/**
 * 设备详情页「返回列表」的目标地址
 *
 * 唯一依据是本次导航显式携带的 `fromList`（已经过校验）。
 * 没有它（地址栏直接打开、外部链接、新标签页）→ 回到默认列表首页。
 */
export function resolveDeviceDetailBackUrl(locationState: unknown): string {
  return normalizeDeviceListUrl((locationState as Record<string, unknown> | null)?.fromList)
    || DEVICE_LIST_PATH;
}
