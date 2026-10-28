/**
 * 历史数据组件 · 测点筛选与时间范围
 *
 * 覆盖：
 *   1) 按 devId + 候选 meterId 调用现有 fsu-history 接口；
 *   2) 测点多选筛选仍在：默认前 3 条，未勾选的测点不出现在明细表；
 *   3) 24小时 / 7天 / 30天 档位仍生效（通过请求窗口验证）；
 *   4) 自定义开始/结束时间控件仍在。
 *
 * 运行：cd frontend && CI=true npx react-scripts test --watchAll=false
 */
import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import dayjs from 'dayjs';
import HistoryChart from '../HistoryChart';
import { deviceApi } from '../../services/api';

jest.mock('../../services/api', () => ({
  deviceApi: { fsuHistory: jest.fn() },
}));

const mockedHistory = deviceApi.fsuHistory as unknown as jest.Mock;
const NOW = 1730000000000;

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

async function flush() {
  for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); });
}

describe('HistoryChart 测点筛选与时间范围', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    mockedHistory.mockReset();
    mockedHistory.mockImplementation(() =>
      Promise.resolve({
        code: 0,
        message: 'ok',
        data: [
          { devId: '9990001', meterId: 'm1', value: '1', dataTimestamp: NOW - 3000, isHistory: 0 },
          { devId: '9990001', meterId: 'm2', value: '2', dataTimestamp: NOW - 2000, isHistory: 0 },
          { devId: '9990001', meterId: 'm3', value: '3', dataTimestamp: NOW - 1000, isHistory: 0 },
          { devId: '9990001', meterId: 'm4', value: '4', dataTimestamp: NOW, isHistory: 0 },
        ],
      })
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container);
      root.render(
        <HistoryChart
          deviceId="GW-001"
          devId="9990001"
          meters={[
            { meterId: 'm1', label: '测点1' },
            { meterId: 'm2', label: '测点2' },
            { meterId: 'm3', label: '测点3' },
            { meterId: 'm4', label: '测点4' },
          ]}
        />
      );
    });
    await flush();
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
  });

  it('按 devId 查询，默认只展示前 3 个测点，未勾选测点不出现在明细表', () => {
    const call = mockedHistory.mock.calls[0];
    expect(call[0]).toBe('GW-001');
    expect(call[1].devId).toBe('9990001');
    // 候选 meterId 下推，保持每个测点独立取数
    expect(call[1].meterId).toBe('m1,m2,m3,m4');
    expect(call[1].limit).toBe(5000);

    const text = container.textContent || '';
    expect(text).toContain('测点1');
    expect(text).toContain('测点2');
    expect(text).toContain('测点3');
    expect(text).not.toContain('测点4');

    // 曲线、表格、分页仍在
    expect(text).toContain('历史数据曲线');
    expect(text).toContain('时间');
    expect(text).toContain('测量点');
    expect(text).toContain('测量值');
    expect(container.querySelector('.ant-table')).toBeTruthy();
    expect(container.querySelector('.ant-pagination')).toBeTruthy();

    // 多选筛选与自定义时间控件都在
    expect(container.querySelector('.ant-select-multiple')).toBeTruthy();
    expect(container.querySelectorAll('.ant-picker input').length).toBeGreaterThanOrEqual(2);
    expect((text || '').replace(/\s/g, '')).toContain('查询');
  });

  it('多选下拉可追加测点，明细表随之更新', async () => {
    const selector = container.querySelector('.ant-select-selector') as HTMLElement;
    await act(async () => {
      selector.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    const option = Array.from(document.querySelectorAll('.ant-select-item-option'))
      .find((n) => (n.textContent || '').includes('测点4')) as HTMLElement;
    expect(option).toBeTruthy();
    await act(async () => {
      option.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    await flush();

    expect(container.textContent).toContain('测点4');
  });

  it('allowLegacyFallback=false 时只使用传入的字典测点，不加入旧版固定测点', async () => {
    await act(async () => { root.unmount(); });
    container.remove();

    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container);
      root.render(
        <HistoryChart
          deviceId="GW-001"
          devId="1061001"                 // 有旧版电池配置
          allowLegacyFallback={false}     // 字典存在：不得回退旧清单
          meters={[{ meterId: 'new-x', label: '新增测点' }]}
        />
      );
    });
    await flush();

    const selector = container.querySelector('.ant-select-selector') as HTMLElement;
    await act(async () => {
      selector.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    const labels = Array.from(document.querySelectorAll('.ant-select-item-option-content'))
      .map((n) => (n.textContent || '').trim());

    expect(labels).toEqual(['新增测点']);
    expect(container.textContent).not.toContain('电池组总电压');
    expect(container.textContent).not.toContain('单体1');
  });

  it('交流屏历史按 13060059001 / 13060061001 两个 meterId 查询并分别显示', async () => {
    await act(async () => { root.unmount(); });
    container.remove();

    mockedHistory.mockImplementation(() =>
      Promise.resolve({
        code: 0,
        message: 'ok',
        data: [
          { devId: '1064001', meterId: '12060029001', value: '9999', dataTimestamp: NOW - 3000, isHistory: 0 },
          { devId: '1064001', meterId: '13060059001', value: '53.6', dataTimestamp: NOW - 2000, isHistory: 0 },
          { devId: '1064001', meterId: '13060061001', value: '56.4', dataTimestamp: NOW - 1000, isHistory: 0 },
        ],
      })
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container);
      root.render(
        <HistoryChart
          deviceId="GW-002"
          devId="1064001"
          allowLegacyFallback={false}
          meters={[
            { meterId: '13060059001', label: '浮充电压设定值' },
            { meterId: '13060061001', label: '均充电压设定值' },
          ]}
        />
      );
    });
    await flush();

    const call = mockedHistory.mock.calls.find((c) => c[1]?.devId === '1064001');
    expect(call).toBeTruthy();
    expect(call![0]).toBe('GW-002');
    expect(call![1].meterId).toBe('13060059001,13060061001');

    const text = container.textContent || '';
    expect(text).toContain('浮充电压设定值');
    expect(text).toContain('均充电压设定值');
    expect(text).toContain('53.6');
    expect(text).toContain('56.4');
    // 旧状态点既不在候选中，也不进入明细表
    expect(text).not.toContain('均/浮充状态');
    expect(text).not.toContain('9999');
  });

  it('选择自定义开始/结束时间后，点“查询”使用新窗口请求', async () => {
    const inputs = Array.from(container.querySelectorAll('.ant-picker input')) as HTMLInputElement[];
    const setNativeValue = (el: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    await act(async () => {
      inputs[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      inputs[0].focus();
      setNativeValue(inputs[0], '2026-10-01 00:00:00');
      inputs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    });
    await flush();
    await act(async () => {
      setNativeValue(inputs[1], '2026-10-02 12:00:00');
      inputs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    });
    await flush();

    const searchBtn = Array.from(container.querySelectorAll('button'))
      .find((b) => (b.textContent || '').replace(/\s/g, '') === '查询') as HTMLElement;
    expect(searchBtn).toBeTruthy();
    mockedHistory.mockClear();
    await act(async () => { searchBtn.click(); });
    await flush();

    expect(mockedHistory).toHaveBeenCalled();
    const last = mockedHistory.mock.calls[mockedHistory.mock.calls.length - 1];
    expect(last[1].start).toBe(dayjs('2026-10-01 00:00:00').startOf('second').valueOf());
    expect(last[1].end).toBe(dayjs('2026-10-02 12:00:00').endOf('second').valueOf());
  });

  it('切换到 30天档位后，查询窗口仍由现有 start/end 参数表达', async () => {
    const btn = Array.from(container.querySelectorAll('.ant-radio-button-wrapper'))
      .find((n) => (n.textContent || '').trim() === '30天') as HTMLElement;
    expect(btn).toBeTruthy();
    await act(async () => { btn.click(); });
    await flush();

    const last = mockedHistory.mock.calls[mockedHistory.mock.calls.length - 1];
    const span = last[1].end - last[1].start;
    expect(Math.abs(span - 30 * 24 * 60 * 60 * 1000)).toBeLessThan(5000);
  });
});
