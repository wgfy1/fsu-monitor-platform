/**
 * 设备管理「设备状态」筛选 —— 组件级验证
 *
 * 验证的不是"能不能编译"，而是筛选行为本身：
 *   1) 默认「全部状态」显示全部设备；
 *   2) 选「在线」只显示 status === 'online' 的设备；
 *   3) 选「离线」只显示 status === 'offline' 的设备；
 *   4) 状态与设备ID关键词同时生效（AND，不互相覆盖）；
 *   5) 筛选后总数与分页正确（前端分页基于全量过滤结果）；
 *   6) 切换状态后页码回到第 1 页；
 *   7) 无匹配设备时显示空状态；
 *   8) 未知/异常 status 值不会被归入「离线」。
 *
 * 状态口径：直接复用 devices.status（后端 DeviceService 维护），
 * 本测试不重新定义在线规则，只验证前端按该字段过滤是否正确。
 *
 * 运行：cd frontend && CI=true npx react-scripts test --watchAll=false
 */
import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import DeviceList from '../DeviceList';
import { deviceApi, tenantApi } from '../../services/api';
import { Device } from '../../types';

jest.mock('../../services/api', () => ({
  deviceApi: {
    list: jest.fn(),
    updateTenant: jest.fn(),
    delete: jest.fn(),
    deleteBatch: jest.fn(),
  },
  // 平台管理员会调用 tenantApi.list（租户下拉选项）；siteApi.list 不调用但需存在。
  // 注意：CRA 的 jest 配置 resetMocks: true 会在每次测试前清空实现，
  // 因此具体返回值在 beforeEach 里设置，这里只声明 jest.fn()。
  siteApi: { list: jest.fn() },
  tenantApi: { list: jest.fn() },
  notifyApi: {},
  alarmApi: {},
  authApi: {},
  usersApi: {},
  regionApi: {},
  configApi: {},
  healthApi: {},
}));

/**
 * 固定为「平台管理员」：
 *   - 走 matchTenant 分支（不调用 siteApi.list）
 *   - 决定列集合（归属租户列）与批量操作按钮可见性
 */
jest.mock('../../auth', () => ({
  getStoredUser: () => ({ id: 1, username: 'admin', role: 'admin', tenant_id: null }),
  getToken: () => 'test-token',
  clearAuth: jest.fn(),
}));

const mockedList = deviceApi.list as unknown as jest.Mock;

/** 造设备：只关心 id / status / activationStatus，其余字段与筛选无关 */
const makeDevice = (
  id: string,
  status: 'online' | 'offline',
  activationStatus: 'active' | 'inactive' = 'active',
): Device => ({
  id,
  name: `设备${id}`,
  status,
  activationStatus,
} as unknown as Device);

/**
 * 测试数据集：14 台在线 + 6 台离线 = 20 台
 *
 * 数据量刻意 > 默认 pageSize(10)，保证**默认状态就有第 2 页**，
 * 才能真实验证「在第 2 页切换筛选后回到第 1 页」（7 台时只有 1 页，
 * 断言"当前页是 1"恒成立，等于没验证）。
 *
 * 其中：
 *   - ON-001 ~ ON-014 → online（ON-004 额外标为未激活，见下）
 *   - OFF-001 ~ OFF-006 → offline
 *   - ON-004 的 activationStatus='inactive'，但 status 仍是 'online'，
 *     用于验证"按 status 字段筛选"而不是按展示标签筛选
 */
const ONLINE_COUNT = 14;
const OFFLINE_COUNT = 6;
const TOTAL_COUNT = ONLINE_COUNT + OFFLINE_COUNT; // 20 → 2 页（pageSize=10）

const DEVICES: Device[] = [
  ...Array.from({ length: ONLINE_COUNT }, (_, i) => {
    const seq = String(i + 1).padStart(3, '0');
    // 第 4 台在线设备标为未激活（status 仍是 online）
    return makeDevice(`ON-${seq}`, 'online', i === 3 ? 'inactive' : 'active');
  }),
  ...Array.from({ length: OFFLINE_COUNT }, (_, i) =>
    makeDevice(`OFF-${String(i + 1).padStart(3, '0')}`, 'offline')),
];

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  // React 18 并发模式下 jsdom 需要显式声明 act 环境
  (global as any).IS_REACT_ACT_ENVIRONMENT = true;
  // antd v5 在 jsdom 下需要这两个浏览器 API
  (global as any).ResizeObserver = class {
    observe() {} unobserve() {} disconnect() {}
  };
  (window as any).matchMedia = (window as any).matchMedia || ((query: string) => ({
    matches: false, media: query, onchange: null,
    addListener() {}, removeListener() {},
    addEventListener() {}, removeEventListener() {},
    dispatchEvent() { return false; },
  }));
});

/** 等待所有挂起的 Promise 落地 */
const flush = async () => {
  for (let i = 0; i < 6; i++) {
    await act(async () => { await Promise.resolve(); });
  }
};

const render = async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => {
    root = createRoot(container);
    root.render(
      <MemoryRouter>
        <DeviceList />
      </MemoryRouter>,
    );
  });
  await flush();
};

/** 当前表格里渲染出的设备ID（按行取出） */
const renderedIds = (): string[] =>
  Array.from(container.querySelectorAll('.ant-table-tbody tr.ant-table-row'))
    .map((tr) => {
      const tds = tr.querySelectorAll('td');
      // 列顺序：勾选(可选) / 设备名称 / 设备ID / ...
      // 设备ID 列的取值：测试数据统一为 "前缀-数字"（ON-/OFF-/BAD-）
      const idCell = Array.from(tds).find((td) =>
        /^[A-Z]+-\d+$/.test(td.textContent?.trim() || ''));
      return idCell?.textContent?.trim() || '';
    })
    .filter(Boolean);

/** 表格下方的「共 N 台设备」总数 */
const totalText = (): string =>
  container.querySelector('.ant-pagination-total-text')?.textContent?.trim() || '';

/**
 * 打开「设备状态」下拉并选中指定项
 * antd Select 需要真实点击：点开选择器 → 点击选项
 */
const selectStatus = async (label: string) => {
  /**
   * 找「设备状态」下拉框。
   *
   * 不能靠当前值文本匹配 —— 选中「离线」后控件显示的是"离线"，
   * 再想选回「全部状态」就会找不到；也不能靠 DOM 索引（selectors[0]），
   * 那样未来调整筛选区顺序就会静默选错控件。
   *
   * 这里按 **placeholder 文本**定位：antd Select 在未选中/显示 placeholder 时
   * 会把文案渲染在 `.ant-select-selection-placeholder` 里。
   * 但选中后 placeholder 节点消失，因此同时兼容：
   *   1) 优先在工具栏筛选区内按 placeholder 文案找；
   *   2) 找不到时（已选中某项）按 `title` 属性找；
   *   3) 仍找不到则报错，而不是随便取一个控件。
   */
  const STATUS_PLACEHOLDER = '设备状态';
  // 只在工具栏筛选区内查找，避免误选页面其他区域的 Select
  const scope = container.querySelector('.page-toolbar__filters') || container;
  const selectors = Array.from(scope.querySelectorAll('.ant-select')) as HTMLElement[];

  const byPlaceholder = selectors.find((el) =>
    el.querySelector('.ant-select-selection-placeholder')?.textContent?.trim() === STATUS_PLACEHOLDER);
  // 已选中时 placeholder 节点不存在，退化为按 title（antd 会把当前值写入 title）
  const byTitle = selectors.find((el) =>
    el.querySelector('.ant-select-selection-item')?.getAttribute('title') !== null
    && (el.getAttribute('title') === STATUS_PLACEHOLDER
      || el.querySelector('.ant-select-selection-placeholder')?.textContent?.trim() === STATUS_PLACEHOLDER));

  // 已选中的「设备状态」控件：它的选项集合含「全部状态/在线/离线」，
  // 用它来兜底识别（比 DOM 顺序可靠）
  const byKnownOptions = selectors.find((el) => {
    const opts = Array.from(el.querySelectorAll('.ant-select-selection-item, .ant-select-selection-placeholder'));
    const text = opts.map((o) => o.textContent?.trim()).join('|');
    return /全部状态|在线|离线/.test(text);
  });

  const target = byPlaceholder || byTitle || byKnownOptions;
  if (!target) {
    throw new Error(
      `未找到「设备状态」下拉框（筛选区共 ${selectors.length} 个 Select）`,
    );
  }

  // 展开下拉
  await act(async () => {
    const selector = target.querySelector('.ant-select-selector') as HTMLElement;
    selector.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  await flush();

  // 选项渲染在 body 末尾（antd 默认 getPopupContainer）
  const options = Array.from(document.querySelectorAll('.ant-select-item-option')) as HTMLElement[];
  const opt = options.find((o) => (o.textContent || '').trim() === label);
  if (!opt) throw new Error(`未找到选项「${label}」，现有：${options.map((o) => o.textContent).join(',')}`);

  await act(async () => {
    opt.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
};

beforeEach(async () => {
  jest.clearAllMocks();
  mockedList.mockResolvedValue({ data: DEVICES });
  // 平台管理员的租户下拉（返回空列表即可，本测试不依赖租户选项）
  (tenantApi.list as jest.Mock).mockResolvedValue({ data: [] });
  // 清理上一轮可能残留到 body 的下拉浮层
  document.querySelectorAll('.ant-select-dropdown').forEach((n) => n.remove());
  await render();
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  document.querySelectorAll('.ant-select-dropdown').forEach((n) => n.remove());
});

describe('设备管理 · 设备状态筛选', () => {
  it('默认「全部状态」显示全部设备', () => {
    expect(totalText()).toContain(`共 ${TOTAL_COUNT} 台设备`);
    // 首页只渲染 pageSize(10) 台
    expect(renderedIds().length).toBe(10);
  });

  it('选择「在线」只显示在线设备', async () => {
    await selectStatus('在线');
    const ids = renderedIds();
    // 14 台在线 → 首页 10 台
    expect(ids.length).toBe(10);
    expect(ids.every((id) => id.startsWith('ON-'))).toBe(true);
    expect(totalText()).toContain(`共 ${ONLINE_COUNT} 台设备`);
  });

  it('选择「离线」只显示离线设备', async () => {
    await selectStatus('离线');
    const ids = renderedIds();
    // 6 台离线 → 不足一页，全部渲染
    expect(ids.length).toBe(OFFLINE_COUNT);
    expect(ids.every((id) => id.startsWith('OFF-'))).toBe(true);
    expect(totalText()).toContain(`共 ${OFFLINE_COUNT} 台设备`);
  });

  it('在线设备总数与实际一致', async () => {
    await selectStatus('在线');
    expect(totalText()).toContain(
      `共 ${DEVICES.filter((d) => d.status === 'online').length} 台设备`,
    );
  });

  it('离线设备总数与实际一致', async () => {
    await selectStatus('离线');
    expect(totalText()).toContain(
      `共 ${DEVICES.filter((d) => d.status === 'offline').length} 台设备`,
    );
  });

  it('设备ID关键词 + 在线筛选同时生效', async () => {
    // 先按关键词过滤到 ON-001，再叠加在线
    const searchInput = container.querySelector('.ant-input-search input, .ant-input') as HTMLInputElement;
    expect(searchInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(searchInput, 'ON-001');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    await selectStatus('在线');
    const ids = renderedIds();
    expect(ids).toEqual(['ON-001']);
  });

  it('设备ID关键词 + 离线筛选：关键词命中的在线设备不出现', async () => {
    const searchInput = container.querySelector('.ant-input-search input, .ant-input') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(searchInput, 'ON');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    await selectStatus('离线');
    // 关键词 ON 只匹配在线设备；再叠加离线 → 空
    expect(renderedIds().length).toBe(0);
  });

  it('无匹配设备时显示空状态', async () => {
    const searchInput = container.querySelector('.ant-input-search input, .ant-input') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(searchInput, 'NOT-EXIST');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    expect(renderedIds().length).toBe(0);
    expect(container.querySelector('.ant-empty')).toBeTruthy();
  });

  /**
   * 页码重置的真实验证
   *
   * 关键设计：**筛选后必须仍然有多页**，否则测不出 useEffect 的作用 ——
   * antd Table 在 current 超出总页数时会自己回退到第 1 页渲染，
   * 于是"筛完显示第 1 页"在 useEffect 被删掉时也照样成立（假通过）。
   *
   * 因此这里用「在线」筛选：14 台在线 → 仍有 2 页，antd 不会自动回退，
   * 只有 useEffect 把 pagination.current 置回 1，断言才会通过。
   */
  it('在第 2 页切换状态筛选后，页码回到第 1 页（筛选后仍为多页）', async () => {
    // ── 前置：默认 20 台 / pageSize 10 → 2 页 ──
    const pageItems = Array.from(container.querySelectorAll('.ant-pagination-item')) as HTMLElement[];
    expect(pageItems.length).toBeGreaterThanOrEqual(2);

    // ── 步骤 1：真实点击分页 UI，进入第 2 页 ──
    const page2 = pageItems.find((el) => el.textContent?.trim() === '2');
    expect(page2).toBeTruthy();
    await act(async () => {
      page2!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    // ── 步骤 2：证明当前确实在第 2 页（而不是"本来就在第 1 页"）──
    expect(container.querySelector('.ant-pagination-item-active')?.textContent?.trim()).toBe('2');
    expect(renderedIds().length).toBe(TOTAL_COUNT - 10); // 第 2 页 10 台

    // ── 步骤 3：在第 2 页上选择「在线」（14 台 → 2 页，antd 不会自动回退）──
    await selectStatus('在线');

    // ── 步骤 4：页码必须回到第 1 页（这一步才真正依赖 useEffect）──
    expect(container.querySelector('.ant-pagination-item-active')?.textContent?.trim()).toBe('1');

    // ── 步骤 5：确认筛选后仍有第 2 页，反证上一步不是 antd 自动回退 ──
    const pagesAfterFilter = container.querySelectorAll('.ant-pagination-item');
    expect(pagesAfterFilter.length).toBe(2);

    // ── 步骤 6：数据与总数都符合「在线」筛选 ──
    const idsAfterFilter = renderedIds();
    expect(idsAfterFilter.length).toBe(10); // 首页 10 台
    expect(idsAfterFilter.every((id) => id.startsWith('ON-'))).toBe(true);
    expect(totalText()).toContain(`共 ${ONLINE_COUNT} 台设备`);
  });

  it('未激活设备的 status 仍按 online 归类（按字段筛，不按展示标签）', async () => {
    // ON-004 的 activationStatus='inactive'，但 status='online'
    await selectStatus('在线');
    expect(renderedIds()).toContain('ON-004');
  });

  it('status 取值域外的设备不会被归入「离线」，只计入「全部状态」', async () => {
    // 造一台 status 异常的设备（模拟脏数据）
    mockedList.mockResolvedValue({
      data: [...DEVICES, { ...makeDevice('BAD-001', 'online'), status: 'unknown' as any }],
    });
    // 重新渲染拿到新数据
    await act(async () => { root.unmount(); });
    container.remove();
    document.querySelectorAll('.ant-select-dropdown').forEach((n) => n.remove());
    await render();

    // 全部状态：21 台（20 + 1 台脏数据），脏数据**计入总数**
    expect(totalText()).toContain(`共 ${TOTAL_COUNT + 1} 台设备`);

    // 离线：只应有 6 台真正的 OFF-*，脏数据不计入
    await selectStatus('离线');
    expect(totalText()).toContain(`共 ${OFFLINE_COUNT} 台设备`);
    const ids = renderedIds();
    expect(ids.length).toBe(OFFLINE_COUNT);
    expect(ids.every((id) => id.startsWith('OFF-'))).toBe(true);
    expect(ids).not.toContain('BAD-001');

    // 在线：只应有 14 台 ON-*，脏数据同样不计入
    await selectStatus('在线');
    expect(totalText()).toContain(`共 ${ONLINE_COUNT} 台设备`);
    expect(renderedIds().every((id) => id.startsWith('ON-'))).toBe(true);
    expect(renderedIds()).not.toContain('BAD-001');
  });
});
