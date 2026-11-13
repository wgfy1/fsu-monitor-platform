/**
 * 设备管理 · 从详情返回时恢复列表状态 —— 组件级验证
 *
 * 唯一状态来源是 URL query，验证的是**真实路由跳转**下的行为：
 *   1) 核心：第 2 页进入详情，按钮返回 / 浏览器后退都仍停在第 2 页；
 *   2) 核心：第 2 页 + 搜索/租户/站点/状态/pageSize，返回后全部保留；
 *   3) 第 5 页、第 3 页+关键词等其它页码与组合；
 *   4) 直接通过 URL 打开详情页 → 返回普通列表（不带旧页码）；
 *   5) 多级导航（详情 → 子设备 → 详情 → 列表）fromList 全程不丢；
 *   6) 分页组件完全受控于 URL：翻页/筛选只改 URL，不重置其它参数。
 *
 * 运行：cd frontend && CI=true npx react-scripts test --watchAll=false
 */
import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Routes, Route, useNavigate, useLocation } from 'react-router-dom';
import DeviceList from '../DeviceList';
import DeviceDetail from '../DeviceDetail';
import SubDeviceDetail from '../SubDeviceDetail';
import { deviceApi, tenantApi, siteApi } from '../../services/api';
import { Device } from '../../types';

jest.mock('../../services/api', () => ({
  deviceApi: {
    list: jest.fn(),
    detail: jest.fn(),
    subDeviceCommStatus: jest.fn(),
    ntpConfig: jest.fn(),
    remoteMeterOptions: jest.fn(),
    update: jest.fn(),
    updateNtpConfig: jest.fn(),
  },
  siteApi: { list: jest.fn() },
  tenantApi: { list: jest.fn() },
  alarmApi: { list: jest.fn(), resolve: jest.fn(), stats: jest.fn() },
  notifyApi: {}, authApi: {}, usersApi: {}, regionApi: {}, configApi: {}, healthApi: {},
}));

/**
 * 当前登录用户：默认平台管理员（归属筛选用「租户」）。
 * 部分用例切换为租户账号，以覆盖「归属站点」筛选的恢复。
 */
let mockCurrentUser: Record<string, unknown> = {
  id: 1, username: 'admin', role: 'admin', tenant_id: null,
};

jest.mock('../../auth', () => ({
  getStoredUser: () => mockCurrentUser,
  getToken: () => 'test-token',
  clearAuth: jest.fn(),
}));

// 详情页挂载时会订阅 SSE；测试中不建立真实长连接
// 注意：CRA 的 jest 配置开了 resetMocks，工厂里的实现会在每个用例前被清空，
// 因此具体的返回对象在 beforeEach 里重设（与 DeviceDetail 现有测试一致）。
jest.mock('../../services/commStatusStream', () => ({
  openCommStatusStream: jest.fn(),
}));

const mockedList = deviceApi.list as unknown as jest.Mock;
const mockedDetail = deviceApi.detail as unknown as jest.Mock;
// ESM import 会被 babel-jest 提升到 jest.mock 之前，这里用 require 取到的才是被替换后的 jest.fn
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mockedOpenStream = require('../../services/commStatusStream').openCommStatusStream as jest.Mock;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mockedAlarmList = require('../../services/api').alarmApi.list as jest.Mock;

/**
 * 60 台设备 → 默认 pageSize=10 时共 6 页（够测"第 5 页"）。
 * 前 30 台 DEV-xxx、后 30 台 FSU-xxx，让关键词 "DEV" 真的能筛掉一半。
 * 序号为奇数的设备在线（DEV-001/003/...、FSU-001/003/...），共 30 台 → 3 页。
 */
const DEVICES: Device[] = [
  ...Array.from({ length: 30 }, (_, i) => i),
  ...Array.from({ length: 30 }, (_, i) => i),
].map((i, idx) => {
  const prefix = idx < 30 ? 'DEV' : 'FSU';
  const seq = String((idx % 30) + 1).padStart(3, '0');
  return {
    id: `${prefix}-${seq}`,
    name: `设备${prefix}${seq}`,
    status: (idx % 30) % 2 === 0 ? 'online' : 'offline',
    activationStatus: 'active',
    // 统一归属站点 7：供「归属站点筛选」用例验证筛选条件随 URL 恢复
    site_id: 7,
  } as unknown as Device;
});

let container: HTMLDivElement;
let root: Root;
/** 用来在测试里触发 router 的 history.back() */
let back: () => void = () => {};

/** 当前 router 地址（含 query），用于断言 URL 是否完整恢复 */
let currentLocation = '';

/** 挂在路由里的探测组件：暴露 navigate(-1) 与当前 location 给测试 */
const RouteProbe: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  back = () => navigate(-1);
  currentLocation = `${location.pathname}${location.search}`;
  return null;
};

const routerLocation = (): string => currentLocation;

/** 当前表格渲染出的设备ID */
const renderedIds = (): string[] =>
  Array.from(container.querySelectorAll('.ant-table-tbody tr.ant-table-row'))
    .map((tr) => {
      const td = Array.from(tr.querySelectorAll('td')).find((c) =>
        /^[A-Z]+-\d+$/.test(c.textContent?.trim() || ''));
      return td?.textContent?.trim() || '';
    })
    .filter(Boolean);

const activePage = (): string =>
  container.querySelector('.ant-pagination-item-active')?.textContent?.trim() || '';

// 本套件包含多级导航（列表→详情→子设备→详情→列表）与 60 行表格渲染，
// 单用例耗时明显高于默认 5s；放宽到 30s，避免 CI 机器较慢时假失败。
jest.setTimeout(30000);

const flush = async () => {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await Promise.resolve(); });
  }
};

/**
 * 渲染应用
 * @param initialEntry 起始地址
 * @param state        该历史条目携带的 location.state
 *                     （模拟"从详情页返回列表"时透传的 fromList；
 *                      或直接打开详情页时的空 state）
 */
const renderApp = async (initialEntry: string, state?: Record<string, unknown>) => {
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => {
    root = createRoot(container);
    root.render(
      <MemoryRouter initialEntries={[{ pathname: initialEntry.split('?')[0], search: initialEntry.includes('?') ? `?${initialEntry.split('?')[1]}` : '', state }]}>
        <RouteProbe />
        <Routes>
          <Route path="/devices" element={<DeviceList />} />
          <Route path="/devices/:id" element={<DeviceDetail />} />
          <Route path="/devices/:id/sub/:devId" element={<SubDeviceDetail />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  await flush();
};

/** 点击列表某一行（进入详情） */
const clickRow = async (deviceId: string) => {
  const row = Array.from(container.querySelectorAll('.ant-table-tbody tr.ant-table-row'))
    .find((tr) => tr.textContent?.includes(deviceId)) as HTMLElement | undefined;
  if (!row) throw new Error(`列表中找不到设备行 ${deviceId}，当前：${renderedIds().join(',')}`);
  await act(async () => {
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
};

/** 点击详情页「返回列表」按钮 */
const clickBackButton = async () => {
  const btn = Array.from(container.querySelectorAll('button'))
    .find((b) => (b.textContent || '').includes('返回列表')) as HTMLElement | undefined;
  if (!btn) throw new Error('详情页找不到「返回列表」按钮');
  await act(async () => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
};

/** 点击分页页码 */
const clickPage = async (page: number) => {
  const item = Array.from(container.querySelectorAll('.ant-pagination-item'))
    .find((el) => el.textContent?.trim() === String(page)) as HTMLElement | undefined;
  if (!item) throw new Error(`找不到第 ${page} 页的页码按钮`);
  await act(async () => {
    item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
};

/** 在搜索框输入关键词 */
const typeSearch = async (value: string) => {
  const input = container.querySelector('.ant-input-search input, .ant-input') as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush();
};

/** 选中「设备状态」下拉项 */
const selectStatus = async (label: string) => {
  const scope = container.querySelector('.page-toolbar__filters') || container;
  const target = Array.from(scope.querySelectorAll('.ant-select'))
    .find((el) => /全部状态|在线|离线|设备状态/.test(el.textContent || '')) as HTMLElement;
  await act(async () => {
    (target.querySelector('.ant-select-selector') as HTMLElement)
      .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  await flush();
  const opt = Array.from(document.querySelectorAll('.ant-select-item-option'))
    .find((o) => (o.textContent || '').trim() === label) as HTMLElement;
  if (!opt) throw new Error(`找不到选项「${label}」`);
  await act(async () => { opt.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
};

beforeAll(() => {
  (global as any).IS_REACT_ACT_ENVIRONMENT = true;
  (global as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (window as any).matchMedia = (window as any).matchMedia || ((q: string) => ({
    matches: false, media: q, onchange: null,
    addListener() {}, removeListener() {},
    addEventListener() {}, removeEventListener() {},
    dispatchEvent() { return false; },
  }));
});

beforeEach(async () => {
  jest.clearAllMocks();
  document.querySelectorAll('.ant-select-dropdown').forEach((n) => n.remove());
  // 默认平台管理员；个别用例会改成租户账号
  mockCurrentUser = { id: 1, username: 'admin', role: 'admin', tenant_id: null };

  mockedOpenStream.mockImplementation(() => ({ close: jest.fn(), reconnectNow: jest.fn() }));

  mockedList.mockResolvedValue({ data: DEVICES });
  (tenantApi.list as jest.Mock).mockResolvedValue({ data: [] });
  (siteApi.list as jest.Mock).mockResolvedValue({ data: [] });
  // 详情页所需的最小数据
  // latestMeters 必须包含子设备编号：网关详情页的子设备表格由
  // buildSubDeviceList(commEntries, device) 构建，没有该键时表格为空、没有「查看详情」按钮。
  mockedDetail.mockImplementation((id: string) => Promise.resolve({
    code: 0, message: 'ok',
    data: { ...DEVICES.find((d) => d.id === id), latestMeters: { '1061001': {} } },
  }));
  (deviceApi.subDeviceCommStatus as jest.Mock).mockResolvedValue({
    code: 0, message: 'ok', data: { deviceId: 'x', lastHeartbeatAt: Date.now(), subDevices: [] },
  });
  (deviceApi.ntpConfig as jest.Mock).mockResolvedValue({
    code: 0, message: 'ok', data: { enabled: false, intervalHours: 24, intervalOptions: [1, 24] },
  });
  (deviceApi.remoteMeterOptions as jest.Mock).mockResolvedValue({
    code: 0, message: 'ok', data: { options: [], dictAvailable: false },
  });
  mockedAlarmList.mockResolvedValue({
    code: 0, message: 'ok', data: { items: [], total: 0 },
  });
});

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  container?.remove();
  document.querySelectorAll('.ant-select-dropdown').forEach((n) => n.remove());
});

describe('设备管理 · 分页越界钳制', () => {
  /** 重新渲染：换数据源后重新挂载（首次调用时还没有实例，跳过卸载） */
  const rerenderWith = async (devices: Device[], entry: string) => {
    if (root) await act(async () => { root.unmount(); });
    container?.remove();
    document.querySelectorAll('.ant-select-dropdown').forEach((n) => n.remove());
    jest.clearAllMocks();
    mockedList.mockResolvedValue({ data: devices });
    (tenantApi.list as jest.Mock).mockResolvedValue({ data: [] });
    (siteApi.list as jest.Mock).mockResolvedValue({ data: [] });
    mockedOpenStream.mockImplementation(() => ({ close: jest.fn(), reconnectNow: jest.fn() }));
    await renderApp(entry);
  };

  it('12 台设备 + page=6 → 分页器显示第 2 页（不空白）', async () => {
    await rerenderWith(DEVICES.slice(0, 12), '/devices?page=6');

    expect(activePage()).toBe('2');
    // 第 2 页 = 剩余 2 台
    expect(renderedIds()).toEqual(['DEV-011', 'DEV-012']);
  });

  it('12 台设备 + page=999999 → 分页器显示第 2 页', async () => {
    await rerenderWith(DEVICES.slice(0, 12), '/devices?page=999999');

    expect(activePage()).toBe('2');
    expect(renderedIds()).toEqual(['DEV-011', 'DEV-012']);
  });

  it('0 台设备 → 显示空状态，分页器不会出现 0 或越界页码', async () => {
    await rerenderWith([], '/devices?page=3');

    expect(renderedIds().length).toBe(0);
    expect(container.querySelector('.ant-empty')).toBeTruthy();

    // antd 在 total=0 时整个分页器都不渲染；关键是不能出现 "0" 或残留的 "3"
    const pageItems = Array.from(container.querySelectorAll('.ant-pagination-item'))
      .map((el) => el.textContent?.trim());
    expect(pageItems).not.toContain('0');
    expect(pageItems).not.toContain('3');
  });

  it('正常第 2 页仍显示第 2 页（钳制不影响合法页码）', async () => {
    await renderApp('/devices?page=2');
    expect(activePage()).toBe('2');
    expect(renderedIds()[0]).toBe('DEV-011');
  });

  it('筛选导致结果集缩小时同样钳制到最后一页', async () => {
    // 60 台 → 关键词 "FSU-02" 命中 10 台（FSU-021~FSU-030 中的一部分），
    // 实际命中 20 台以内：这里用更严格的 "FSU-025" 只命中 1 台
    await renderApp('/devices?page=6&q=FSU-025');

    expect(activePage()).toBe('1');
    expect(renderedIds()).toEqual(['FSU-025']);
  });

  it('钳制只影响渲染，URL 里的原始 page 保持不变', async () => {
    await rerenderWith(DEVICES.slice(0, 12), '/devices?page=6');

    // 分页器显示 2
    expect(activePage()).toBe('2');
    // 但地址栏（router location）仍是用户/历史传入的 page=6
    expect(routerLocation()).toBe('/devices?page=6');
  });
});

describe('设备管理 · 从详情返回恢复列表状态', () => {
  // ===== 核心验收：第 2 页往返 =====
  it('核心：第 2 页进入详情，点返回仍停在第 2 页', async () => {
    await renderApp('/devices?page=2');
    expect(activePage()).toBe('2');
    const idsOnPage2 = renderedIds();
    // 60 台 / pageSize=10 → 第 2 页 = DEV-011 ~ DEV-020
    expect(idsOnPage2).toEqual(['DEV-011', 'DEV-012', 'DEV-013', 'DEV-014', 'DEV-015',
      'DEV-016', 'DEV-017', 'DEV-018', 'DEV-019', 'DEV-020']);

    await clickRow('DEV-015');
    expect(container.textContent).toContain('设备详情');

    await clickBackButton();

    // 页码、行数据、URL 三者都必须是第 2 页
    expect(activePage()).toBe('2');
    expect(renderedIds()).toEqual(idsOnPage2);
    expect(routerLocation()).toBe('/devices?page=2');
  });

  it('核心：第 2 页进入详情，浏览器后退仍停在第 2 页', async () => {
    await renderApp('/devices?page=2');
    const idsOnPage2 = renderedIds();

    await clickRow('DEV-015');
    expect(container.textContent).toContain('设备详情');

    await act(async () => { back(); });
    await flush();

    expect(activePage()).toBe('2');
    expect(renderedIds()).toEqual(idsOnPage2);
    expect(routerLocation()).toBe('/devices?page=2');
  });

  it('核心：第 2 页 + 搜索/租户/状态筛选，返回后全部保留', async () => {
    // 平台管理员：归属租户 + 状态 + 关键词
    await renderApp('/devices?page=2&q=DEV&tenant=__platform__&status=online');
    const before = renderedIds();
    expect(activePage()).toBe('2');

    await clickRow(before[0]);
    expect(container.textContent).toContain('设备详情');
    await clickBackButton();

    // URL 全量恢复（页码 + 三个筛选条件）
    expect(routerLocation()).toBe('/devices?page=2&q=DEV&tenant=__platform__&status=online');
    expect(activePage()).toBe('2');
    expect(renderedIds()).toEqual(before);

    // 控件显示值与 URL 一致（不是被重置成"全部"）
    const searchInput = container.querySelector('.ant-input-search input, .ant-input') as HTMLInputElement;
    expect(searchInput.value).toBe('DEV');
  });

  it('核心：第 2 页 + 归属站点筛选（租户账号），返回后全部保留', async () => {
    mockCurrentUser = { id: 2, username: 'tenant', role: 'user', tenant_id: 't1' };
    (siteApi.list as jest.Mock).mockResolvedValue({ data: [{ id: 7, name: '一号站' }] });

    await renderApp('/devices?page=2&site=7&status=offline');
    const before = renderedIds();
    expect(activePage()).toBe('2');

    await clickRow(before[0]);
    await clickBackButton();

    expect(routerLocation()).toBe('/devices?page=2&site=7&status=offline');
    expect(activePage()).toBe('2');
    expect(renderedIds()).toEqual(before);
  });

  it('核心：第 2 页 + 自定义 pageSize，返回后 pageSize 不丢', async () => {
    await renderApp('/devices?page=2&pageSize=20');
    const before = renderedIds();
    expect(before.length).toBe(20);
    expect(activePage()).toBe('2');

    await clickRow(before[0]);
    await clickBackButton();

    expect(routerLocation()).toBe('/devices?page=2&pageSize=20');
    expect(activePage()).toBe('2');
    expect(renderedIds()).toEqual(before);
  });

  it('第 5 页进入详情再返回，仍停在第 5 页', async () => {
    // 60 台 / pageSize=10 → 共 6 页
    await renderApp('/devices?page=5');
    expect(activePage()).toBe('5');
    const idsOnPage5 = renderedIds();
    // 60 台里第 5 页 = 第 41~50 条（前 30 条是 DEV，之后是 FSU）= FSU-011 ~ FSU-020
    expect(idsOnPage5).toEqual(['FSU-011', 'FSU-012', 'FSU-013', 'FSU-014', 'FSU-015',
      'FSU-016', 'FSU-017', 'FSU-018', 'FSU-019', 'FSU-020']);

    await clickRow('FSU-013');
    // 已进入详情页
    expect(container.textContent).toContain('设备详情');

    await clickBackButton();
    expect(activePage()).toBe('5');
    expect(renderedIds()).toEqual(idsOnPage5);
  });

  it('搜索设备后进入详情再返回，页码与关键词都恢复', async () => {
    await renderApp('/devices?page=2');
    await typeSearch('FSU');
    // 关键词变化 → 回到第 1 页（既有行为不变）
    expect(activePage()).toBe('1');
    expect(renderedIds().every((id) => id.startsWith('FSU-'))).toBe(true);
    expect(renderedIds().length).toBe(10);

    await clickRow('FSU-003');
    await clickBackButton();

    expect(activePage()).toBe('1');
    const searchInput = container.querySelector('.ant-input-search input, .ant-input') as HTMLInputElement;
    expect(searchInput.value).toBe('FSU');
    expect(renderedIds().every((id) => id.startsWith('FSU-'))).toBe(true);
  });

  it('在线筛选后进入详情再返回，仍然只显示在线设备', async () => {
    await renderApp('/devices');
    await selectStatus('在线');
    const onlineIds = renderedIds();
    // 30 台在线（DEV/FSU 各 15 台）→ 首页 10 台，且全是奇数序号
    expect(onlineIds.length).toBe(10);
    expect(onlineIds).toEqual(['DEV-001', 'DEV-003', 'DEV-005', 'DEV-007', 'DEV-009',
      'DEV-011', 'DEV-013', 'DEV-015', 'DEV-017', 'DEV-019']);

    await clickRow(onlineIds[0]);
    await clickBackButton();

    expect(renderedIds()).toEqual(onlineIds);
    // 状态筛选控件仍显示「在线」（不是被清回"全部状态"）
    expect(document.querySelector('.ant-select-selection-item')?.textContent).toBe('在线');
  });

  it('第 3 页 + 搜索关键词，返回后两者同时恢复', async () => {
    // 关键词 "DEV" 命中 30 台 → pageSize=10 时共 3 页
    await renderApp('/devices?q=DEV&page=3');
    expect(activePage()).toBe('3');
    const idsOnPage3 = renderedIds();
    expect(idsOnPage3).toEqual(['DEV-021', 'DEV-022', 'DEV-023', 'DEV-024', 'DEV-025',
      'DEV-026', 'DEV-027', 'DEV-028', 'DEV-029', 'DEV-030']);

    await clickRow(idsOnPage3[0]);
    await clickBackButton();

    expect(activePage()).toBe('3');
    const searchInput = container.querySelector('.ant-input-search input, .ant-input') as HTMLInputElement;
    expect(searchInput.value).toBe('DEV');
    expect(renderedIds()).toEqual(idsOnPage3);
  });

  it('浏览器后退（不点详情页按钮）恢复原列表状态', async () => {
    await renderApp('/devices?page=4');
    expect(activePage()).toBe('4');
    const idsOnPage4 = renderedIds();
    // 第 4 页 = 第 31~40 条 = FSU-001 ~ FSU-010
    expect(idsOnPage4[0]).toBe('FSU-001');

    await clickRow(idsOnPage4[2]);
    expect(container.textContent).toContain('设备详情');

    // 模拟浏览器后退键：router 历史回退，而不是详情页按钮
    await act(async () => { back(); });
    await flush();

    expect(activePage()).toBe('4');
    expect(renderedIds()).toEqual(idsOnPage4);
  });

  it('直接通过 URL 打开详情页，返回按钮回到普通列表首页', async () => {
    await renderApp('/devices/DEV-007');
    expect(container.textContent).toContain('设备详情');

    await clickBackButton();
    // 没有历史列表地址 → /devices，默认第 1 页、无筛选
    expect(activePage()).toBe('1');
    expect(renderedIds()).toEqual(DEVICES.slice(0, 10).map((d) => d.id));
  });

  it('重新进入设备管理页面按默认状态初始化', async () => {
    // 既没有 URL 参数，也没有返回记录
    await renderApp('/devices');
    expect(activePage()).toBe('1');
    const searchInput = container.querySelector('.ant-input-search input, .ant-input') as HTMLInputElement;
    expect(searchInput.value).toBe('');
    expect(renderedIds()).toEqual(DEVICES.slice(0, 10).map((d) => d.id));
  });

  // ===== URL 是唯一状态来源：翻页/筛选只改自己那一项，不重置其它参数 =====

  it('翻页只改 page，筛选条件保持在 URL 中', async () => {
    await renderApp('/devices?q=DEV&status=online');
    expect(activePage()).toBe('1');

    await clickPage(2);

    // 页码变化，但关键词与状态条件原样保留
    expect(routerLocation()).toBe('/devices?page=2&q=DEV&status=online');
    expect(activePage()).toBe('2');
    const searchInput = container.querySelector('.ant-input-search input, .ant-input') as HTMLInputElement;
    expect(searchInput.value).toBe('DEV');
  });

  it('搜索只改 q 并回到第 1 页，状态筛选保持在 URL 中', async () => {
    await renderApp('/devices?page=3&status=offline');

    await typeSearch('FSU');

    expect(routerLocation()).toBe('/devices?q=FSU&status=offline');
    expect(activePage()).toBe('1');
  });

  it('分页组件显示的页码完全来自 URL（直接带 page=2 打开即为第 2 页）', async () => {
    await renderApp('/devices?page=2');
    expect(activePage()).toBe('2');
    const el = container.querySelector('.ant-pagination') as HTMLElement;
    expect(el).toBeTruthy();
    // 第 2 页对应 DEV-011 ~ DEV-020（而不是第 1 页的 DEV-001 ~ DEV-010）
    expect(renderedIds()[0]).toBe('DEV-011');
  });

});

describe('设备管理 · 多级详情导航透传 fromList', () => {
  /** 子设备列表接口返回一条，供"设备详情 → 子设备详情"点击 */
  beforeEach(() => {
    (deviceApi.subDeviceCommStatus as jest.Mock).mockResolvedValue({
      code: 0, message: 'ok',
      data: {
        deviceId: 'x', lastHeartbeatAt: Date.now(),
        subDevices: [{ devId: '1061001', devName: '48V蓄电池', status: 'online', lastHeartbeatAt: Date.now() }],
      },
    });
  });

  /** 点击网关详情页子设备表格里的「查看详情」 */
  const clickSubDeviceDetail = async () => {
    const btn = Array.from(container.querySelectorAll('button'))
      .find((b) => (b.textContent || '').includes('查看详情')) as HTMLElement | undefined;
    if (!btn) throw new Error('网关详情页找不到子设备「查看详情」按钮');
    await act(async () => { btn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();
  };

  /** 点击子设备详情页「返回子设备列表」 */
  const clickBackToDevice = async () => {
    const btn = Array.from(container.querySelectorAll('button'))
      .find((b) => (b.textContent || '').includes('返回子设备列表')) as HTMLElement | undefined;
    if (!btn) throw new Error('子设备详情页找不到「返回子设备列表」按钮');
    await act(async () => { btn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();
  };

  it('列表 → 设备详情 → 子设备详情 → 设备详情 → 列表：fromList 全程不丢失', async () => {
    await renderApp('/devices?page=5');
    expect(activePage()).toBe('5');
    const idsOnPage5 = renderedIds();

    // 列表 → 设备详情
    await clickRow('FSU-013');
    expect(container.textContent).toContain('设备详情');

    // 设备详情 → 子设备详情
    await clickSubDeviceDetail();
    expect(container.textContent).toContain('子设备详情');

    // 子设备详情 → 设备详情（不带 state 会丢 fromList，这里必须带回）
    await clickBackToDevice();
    expect(container.textContent).toContain('设备详情');
    expect(container.textContent).not.toContain('子设备详情');

    // 设备详情 → 列表：仍回到最初的列表页码
    await clickBackButton();
    expect(activePage()).toBe('5');
    expect(renderedIds()).toEqual(idsOnPage5);
  });

  it('直接打开设备详情再进入子设备详情：不会把设备详情 URL 当作列表地址', async () => {
    await renderApp('/devices/FSU-013');
    expect(container.textContent).toContain('设备详情');

    await clickSubDeviceDetail();
    expect(container.textContent).toContain('子设备详情');

    // 返回网关详情，再点「返回列表」→ 普通列表首页（不是 /devices/FSU-013）
    await clickBackToDevice();
    await clickBackButton();

    expect(activePage()).toBe('1');
    expect(renderedIds()).toEqual(DEVICES.slice(0, 10).map((d) => d.id));
  });
});
