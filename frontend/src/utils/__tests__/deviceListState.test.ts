/**
 * 设备列表状态工具 —— 纯函数级验证
 *
 * 覆盖：
 *   1) URL query 解析：合法值原样保留，非法/缺省值一律回落默认（不抛错）；
 *   2) 序列化：默认值不写入地址，地址保持可读；
 *   3) 往返一致：parse(stringify(x)) === x；
 *   4) 地址校验：只接受站内设备列表地址，拒绝跨站/设备详情/其它模块；
 *   5) pickDeviceListContext：多级导航透传，非法 fromList 丢弃；
 *   6) resolveDeviceDetailBackUrl：有合法 fromList 用它，否则回列表首页。
 *
 * 运行：cd frontend && CI=true npx react-scripts test --watchAll=false
 */
import {
  DEFAULT_DEVICE_LIST_QUERY,
  buildDeviceListUrl,
  deviceListQueryParams,
  normalizeDeviceListUrl,
  parseDeviceListQuery,
  pickDeviceListContext,
  resolveDeviceDetailBackUrl,
  stringifyDeviceListQuery,
} from '../deviceListState';

describe('parseDeviceListQuery', () => {
  it('缺省参数全部回落默认值', () => {
    expect(parseDeviceListQuery('')).toEqual(DEFAULT_DEVICE_LIST_QUERY);
    expect(parseDeviceListQuery('?')).toEqual(DEFAULT_DEVICE_LIST_QUERY);
  });

  it('解析完整查询参数', () => {
    expect(parseDeviceListQuery('?page=5&pageSize=20&q=FSU&tenant=__platform__&site=3&status=online'))
      .toEqual({ page: 5, pageSize: 20, q: 'FSU', tenant: '__platform__', site: '3', status: 'online' });
  });

  it('非法值回落：page<1 / pageSize 不在档位 / 未知 status', () => {
    expect(parseDeviceListQuery('?page=0&pageSize=999&status=unknown')).toEqual({
      ...DEFAULT_DEVICE_LIST_QUERY,
    });
    expect(parseDeviceListQuery('?page=abc&pageSize=abc&status=')).toEqual(DEFAULT_DEVICE_LIST_QUERY);
  });

  it('page=3.7 取整为 3', () => {
    expect(parseDeviceListQuery('?page=3.7').page).toBe(3);
  });
});

describe('stringifyDeviceListQuery / buildDeviceListUrl', () => {
  it('默认值不写入地址', () => {
    expect(stringifyDeviceListQuery(DEFAULT_DEVICE_LIST_QUERY)).toBe('');
    expect(buildDeviceListUrl(DEFAULT_DEVICE_LIST_QUERY)).toBe('/devices');
  });

  it('非默认值按固定顺序写入', () => {
    expect(stringifyDeviceListQuery({
      page: 5, pageSize: 20, q: 'FSU', tenant: '', site: '3', status: 'offline',
    })).toBe('page=5&pageSize=20&q=FSU&site=3&status=offline');
  });

  it('解析与序列化往返一致', () => {
    const query = { page: 7, pageSize: 50, q: 'A B', tenant: 't1', site: '', status: 'online' };
    expect(parseDeviceListQuery(stringifyDeviceListQuery(query))).toEqual(query);
  });

  it('deviceListQueryParams 返回可交给 setSearchParams 的对象', () => {
    const params = deviceListQueryParams({ ...DEFAULT_DEVICE_LIST_QUERY, page: 2 });
    expect(params.get('page')).toBe('2');
    expect(params.get('status')).toBeNull();
  });
});

describe('normalizeDeviceListUrl（地址校验）', () => {
  it('接受本站列表地址，返回 pathname + search', () => {
    expect(normalizeDeviceListUrl('/devices')).toBe('/devices');
    expect(normalizeDeviceListUrl('/devices?page=2&status=online')).toBe('/devices?page=2&status=online');
  });

  it('拒绝跨站 / 协议相对 / 非列表路径', () => {
    expect(normalizeDeviceListUrl('https://evil.example/devices?page=2')).toBeNull();
    expect(normalizeDeviceListUrl('//evil.example/devices')).toBeNull();
    expect(normalizeDeviceListUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeDeviceListUrl('/devices/123')).toBeNull();
    expect(normalizeDeviceListUrl('/alarms?page=2')).toBeNull();
    expect(normalizeDeviceListUrl('')).toBeNull();
    expect(normalizeDeviceListUrl(null)).toBeNull();
    expect(normalizeDeviceListUrl(123)).toBeNull();
  });
});

describe('pickDeviceListContext（多级导航透传）', () => {
  it('带出合法的 fromList', () => {
    expect(pickDeviceListContext({ fromList: '/devices?page=2&q=DEV' }))
      .toEqual({ fromList: '/devices?page=2&q=DEV' });
  });

  it('返回对象只含 fromList 一个字段', () => {
    const ctx = pickDeviceListContext({ fromList: '/devices?page=2', deviceListVisit: 'ignored' });
    expect(ctx).toEqual({ fromList: '/devices?page=2' });
    expect(Object.keys(ctx!)).toEqual(['fromList']);
  });

  it('没有合法 fromList 时返回 null（不透传、也不把当前设备详情当作列表地址）', () => {
    expect(pickDeviceListContext(undefined)).toBeNull();
    expect(pickDeviceListContext(null)).toBeNull();
    expect(pickDeviceListContext({})).toBeNull();
    expect(pickDeviceListContext({ fromList: '/devices/123/sub/1' })).toBeNull();
    expect(pickDeviceListContext({ fromList: 'https://evil.example/devices' })).toBeNull();
  });
});

describe('resolveDeviceDetailBackUrl', () => {
  it('有合法 fromList → 回到该地址（含页码与筛选）', () => {
    expect(resolveDeviceDetailBackUrl({ fromList: '/devices?page=2&q=DEV&status=online' }))
      .toBe('/devices?page=2&q=DEV&status=online');
  });

  it('直接打开详情（无 state）→ 列表首页', () => {
    expect(resolveDeviceDetailBackUrl(undefined)).toBe('/devices');
    expect(resolveDeviceDetailBackUrl(null)).toBe('/devices');
    expect(resolveDeviceDetailBackUrl({})).toBe('/devices');
  });

  it('fromList 非法（跨站 / 非列表地址）→ 列表首页', () => {
    expect(resolveDeviceDetailBackUrl({ fromList: 'https://evil.example/x' })).toBe('/devices');
    expect(resolveDeviceDetailBackUrl({ fromList: '//evil.example/devices' })).toBe('/devices');
    expect(resolveDeviceDetailBackUrl({ fromList: '/devices/123' })).toBe('/devices');
  });
});
