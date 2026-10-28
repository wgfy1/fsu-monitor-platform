import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, DatePicker, Empty, Radio, Select, Space, Spin, Table, message } from 'antd';
import { Dayjs } from 'dayjs';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer
} from 'recharts';
import { deviceApi } from '../services/api';
import {
  buildChartTicks, formatTickLabel, formatTimestamp, toQueryWindow,
  resolveHistoryWindow, ChartRange,
} from '../utils/date';
import {
  BATTERY_METERS, AC_METERS, AC_SETPOINT_METERS, DC_METERS, MODULE_METERS,
  ENV_METERS, getCellVoltageMeterIds,
} from '../utils/meterMapping';

/**
 * 厂家 FSU 子设备历史数据（曲线 + 明细表）
 *
 * 数据源：GET /api/devices/:id/fsu-history（fsu_data_history 表）
 * 只按 **厂家 devId + meterId** 取数，不经过任何旧物模型字段。
 *
 * 本组件同时支持两种调用方式：
 *   1) 旧版：传 subDevice key（battery / ac / dc / env / door），使用 SUB_DEVICE_SERIES；
 *   2) 新版子设备详情页：传厂家 devId + 字典推导出的 meters[]。
 *
 * 测点列表合并规则：旧映射（SUB_DEVICE_SERIES）优先保留既有中文名/顺序，
 * 再把字典中该 devId 的新增测点追加进来。因此：
 *   - 老设备字典缺失时仍可按原配置筛选；
 *   - 新设备/新测点无需改前端代码即可出现。
 *
 * 查询按 **devId + meterId 列表** 下推数据库：只取当前子设备候选测点，
 * 每个 meterId 独立成点；前端勾选只影响展示，不会把未勾选测点的值混进曲线/明细。
 * 若没有候选测点，则退回只按 devId 查询（保持旧行为）。
 */

type Range = ChartRange;

export interface HistoryMeter {
  meterId: string;
  label: string;
}

const COLOR_PALETTE = ['#1890ff', '#52c41a', '#faad14', '#722ed1', '#13c2c2',
  '#eb2f96', '#fa541c', '#2f54eb', '#a0d911', '#08979c'];

/** 历史数据单页条数（明细按时间倒序，最新在前） */
const TABLE_PAGE_SIZE = 10;

/**
 * 各子设备的曲线配置：直接使用厂家真实 meterId
 * （来自 meterMapping 的既有映射，作为字典缺失时的兜底）
 */
export const SUB_DEVICE_SERIES: Array<{
  key: string;
  label: string;
  devId: string;
  meters: Array<{ meterId: string; label: string }>;
}> = [
  {
    key: 'battery', label: '电池', devId: '1061001',
    meters: [
      ...Object.entries(BATTERY_METERS).map(([meterId, label]) => ({ meterId, label })),
      ...getCellVoltageMeterIds().map((meterId, i) => ({ meterId, label: `单体${i + 1}` })),
    ],
  },
  {
    key: 'ac', label: '交流', devId: '1064001',
    meters: [
      ...Object.entries(AC_METERS).map(([meterId, label]) => ({ meterId, label })),
      ...Object.entries(AC_SETPOINT_METERS).map(([meterId, label]) => ({ meterId, label })),
      ...Object.entries(MODULE_METERS).map(([meterId, label]) => ({ meterId, label })),
    ],
  },
  {
    key: 'dc', label: '直流', devId: '2060001',
    meters: Object.entries(DC_METERS).map(([meterId, label]) => ({ meterId, label })),
  },
  {
    key: 'env', label: '温湿度', devId: '1120001',
    meters: Object.entries(ENV_METERS).map(([meterId, label]) => ({ meterId, label })),
  },
  {
    key: 'door', label: '门磁', devId: '1246001',
    meters: [{ meterId: '13160016001', label: '门磁状态' }],
  },
];

/** 卡片内分区小标题（与设备详情页保持同一视觉风格） */
const SectionTitle: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div style={{ fontSize: 15, fontWeight: 600, color: '#333', margin: '4px 0 10px' }}>{children}</div>
);

interface HistoryChartProps {
  /** 网关设备ID（平台设备 = gwId） */
  deviceId: string;
  /** 旧版入口：子设备 key：battery / ac / dc / env / door */
  subDevice?: string;
  /** 新版入口：厂家子设备 devId */
  devId?: string;
  /** 新版入口：该子设备下的候选测点（通常来自厂家字典） */
  meters?: HistoryMeter[];
  /**
   * 字典完全缺失的老设备是否允许回退 SUB_DEVICE_SERIES。
   * 字典存在时必须为 false，避免把字典外的旧测点重新加入列表。
   */
  allowLegacyFallback?: boolean;
}

const HistoryChart: React.FC<HistoryChartProps> = ({
  deviceId,
  subDevice,
  devId,
  meters,
  allowLegacyFallback = true,
}) => {
  const [range, setRange] = useState<Range>('24h');
  const [loading, setLoading] = useState(false);
  const [points, setPoints] = useState<Array<{ devId: string; meterId: string; value: string; dataTimestamp: number }>>([]);
  /**
   * 当前查询窗口 [start, end]（毫秒）
   * 用于给 X 轴设定**固定的时间轴范围**——X 轴是参考刻度，与数据点解耦。
   */
  const [win, setWin] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  // 自定义时间范围（草稿 / 已生效）
  const [customDraft, setCustomDraft] = useState<[Dayjs, Dayjs] | null>(null);
  const [customWin, setCustomWin] = useState<{ start: number; end: number } | null>(null);
  // 请求序号：快速切换子设备/时间范围时丢弃过期响应，防止数据串设备
  const reqSeqRef = useRef(0);

  /** 旧配置（按 key 或 devId 匹配）；未匹配时不做任何"回退到第一个子设备"的猜测 */
  const legacy = useMemo(
    () =>
      SUB_DEVICE_SERIES.find(
        (d) => (devId != null && d.devId === devId) || (subDevice != null && d.key === subDevice)
      ) ?? null,
    [devId, subDevice]
  );

  const targetDevId = devId ?? legacy?.devId ?? '';

  /**
   * 合并测点：
   *   - 字典存在（allowLegacyFallback=false）：只使用传入的字典有效遥测点，
   *     名称优先沿用旧映射中已确认的中文名；
   *   - 字典完全缺失（allowLegacyFallback=true）：使用 SUB_DEVICE_SERIES 兜底。
   */
  const resolvedMeters = useMemo<HistoryMeter[]>(() => {
    const legacyByName = new Map((legacy?.meters ?? []).map((m) => [m.meterId, m]));
    const map = new Map<string, HistoryMeter>();

    if (allowLegacyFallback) {
      for (const m of legacy?.meters ?? []) {
        if (m.label.trim()) map.set(m.meterId, m);
      }
    }

    for (const m of meters ?? []) {
      const meterId = String(m?.meterId ?? '').trim();
      const label = String(m?.label ?? '').trim();
      if (!meterId || !label) continue;
      if (map.has(meterId)) continue;
      map.set(meterId, {
        meterId,
        label: legacyByName.get(meterId)?.label || label,
      });
    }

    return Array.from(map.values());
  }, [legacy, meters, allowLegacyFallback]);

  /** 下推给 fsu-history 的 meterId 列表（逗号分隔）：每个测点独立取数 */
  const meterKey = resolvedMeters.map((m) => m.meterId).join(',');

  // 默认只画前 3 条（如电池的 总电压/电流/温度）；单体等其它点由用户按需勾选。
  // 切换子设备/测点集合变化时重置勾选，避免沿用上一个子设备的选择。
  const [selected, setSelected] = useState<string[]>([]);
  useEffect(() => {
    setSelected(resolvedMeters.slice(0, 3).map((m) => m.meterId));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetDevId, meterKey]);

  const load = useCallback(async () => {
    if (!deviceId || !targetDevId) {
      setPoints([]);
      return;
    }
    const seq = ++reqSeqRef.current;
    setLoading(true);
    const { start, end } = resolveHistoryWindow(range, customWin, Date.now());
    setWin({ start, end });
    // 先清空旧数据：即使新请求较慢，也不会在界面上残留上一个子设备的数据
    setPoints([]);
    try {
      const res = await deviceApi.fsuHistory(deviceId, {
        devId: targetDevId,
        ...(meterKey ? { meterId: meterKey } : {}),
        start,
        end,
        limit: 5000,
      });
      if (seq !== reqSeqRef.current) return; // 过期响应，丢弃
      setPoints(res.data || []);
    } catch {
      if (seq === reqSeqRef.current) setPoints([]);
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [deviceId, targetDevId, meterKey, range, customWin]);

  useEffect(() => { load(); }, [load]);

  /** 应用自定义开始/结束时间（仍调用同一个 fsu-history 接口） */
  const applyCustomRange = () => {
    if (!customDraft?.[0] || !customDraft?.[1]) {
      message.warning('请选择开始时间和结束时间');
      return;
    }
    const win = toQueryWindow(customDraft[0], customDraft[1]);
    if (!win) {
      message.warning('开始时间不能晚于结束时间');
      return;
    }
    setCustomWin(win);
  };

  /** 按 dataTimestamp 聚合为曲线数据：{ time, [meterId]: number } */
  const byTime = new Map<number, Record<string, number | undefined>>();
  for (const p of points) {
    const n = Number(p.value);
    if (!Number.isFinite(n)) continue;   // 非数值点（如状态字符串）不绘图
    if (!byTime.has(p.dataTimestamp)) byTime.set(p.dataTimestamp, {});
    byTime.get(p.dataTimestamp)![p.meterId] = n;
  }
  const chartData = [...byTime.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([ts, vals]) => ({ dataTimestamp: ts, ...vals }));

  // 自定义窗口可能横跨多天：按跨度选择刻度格式，避免 24h 的 HH:mm 标签堆叠
  const tickRange: ChartRange = customWin
    ? (customWin.end - customWin.start > 2 * 24 * 60 * 60 * 1000 ? '7d' : '24h')
    : range;
  const xTicks = buildChartTicks(win.start, win.end, tickRange);

  // 只保留当前测点集合中仍存在的勾选项（切换子设备瞬间也不会画错线）
  const activeSelected = selected.filter((id) => resolvedMeters.some((m) => m.meterId === id));

  const series = resolvedMeters
    .filter((m) => activeSelected.includes(m.meterId))
    .map((m, i) => ({ ...m, color: COLOR_PALETTE[i % COLOR_PALETTE.length] }));

  // 明细表：只显示上方**已勾选**的测点（按 meterId 精确匹配，与曲线口径一致）
  const labelOf = new Map(resolvedMeters.map((m) => [m.meterId, m.label]));
  const rows = [...points]
    .filter((p) => activeSelected.includes(p.meterId))
    .sort((a, b) => b.dataTimestamp - a.dataTimestamp)
    .map((p, i) => ({ key: `${p.meterId}-${p.dataTimestamp}-${i}`, ...p }));

  if (resolvedMeters.length === 0) {
    return <Empty description="暂无可用测点" />;
  }

  return (
    <>
      <Space style={{ marginBottom: 16 }} wrap>
        <Select
          size="small"
          mode="multiple"
          style={{ minWidth: 320, maxWidth: 620 }}
          placeholder="选择测量点"
          value={activeSelected}
          onChange={setSelected}
          maxTagCount="responsive"
          options={resolvedMeters.map((m) => ({ value: m.meterId, label: m.label }))}
        />
        <Radio.Group
          value={customWin ? undefined : range}
          onChange={(e) => {
            setCustomWin(null);
            setCustomDraft(null);
            setRange(e.target.value);
          }}
          size="small"
        >
          <Radio.Button value="24h">24小时</Radio.Button>
          <Radio.Button value="7d">7天</Radio.Button>
          <Radio.Button value="30d">30天</Radio.Button>
        </Radio.Group>
        <DatePicker.RangePicker
          size="small"
          showTime={{ format: 'HH:mm:ss' }}
          format="YYYY-MM-DD HH:mm:ss"
          value={customDraft}
          onChange={(v) => setCustomDraft(v as [Dayjs, Dayjs] | null)}
          placeholder={['开始时间', '结束时间']}
          style={{ width: 360 }}
        />
        <Button size="small" type="primary" onClick={applyCustomRange}>查询</Button>
        {(customWin || customDraft) && (
          <Button
            size="small"
            onClick={() => {
              setCustomDraft(null);
              setCustomWin(null);
            }}
          >
            重置
          </Button>
        )}
      </Space>

      <SectionTitle>历史数据曲线</SectionTitle>
      {chartData.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '60px 0' }}>
          {loading ? <Spin /> : <Empty description="暂无历史数据" />}
        </div>
      ) : (
        <ResponsiveContainer width="100%" height={300}>
          <LineChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" />
            <XAxis
              dataKey="dataTimestamp"
              type="number"
              domain={[win.start, win.end]}
              ticks={xTicks}
              tickFormatter={(ts: number) => formatTickLabel(ts, tickRange)}
            />
            <YAxis domain={['auto', 'auto']} />
            <Tooltip labelFormatter={(ts: number) => formatTimestamp(ts)} />
            <Legend />
            {series.map((s) => (
              <Line
                key={s.meterId}
                type="monotone"
                dataKey={s.meterId}
                stroke={s.color}
                dot={false}
                name={s.label}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      )}

      <div style={{ marginTop: 24 }}>
        <SectionTitle>历史数据</SectionTitle>
        <Table
          columns={[
            {
              title: '时间', dataIndex: 'dataTimestamp', key: 'dataTimestamp', width: 190,
              render: (ts: number) => (
                <span style={{ fontSize: 13, color: '#666', fontFamily: 'var(--font-mono)' }}>
                  {formatTimestamp(ts)}
                </span>
              ),
            },
            {
              title: '测量点', dataIndex: 'meterId', key: 'meter',
              render: (meterId: string) => (
                <span style={{ fontSize: 13 }}>{labelOf.get(meterId) || '-'}</span>
              ),
            },
            {
              title: 'meterId', dataIndex: 'meterId', key: 'meterId', width: 140,
              render: (meterId: string) => (
                <span style={{ fontSize: 12, color: '#999', fontFamily: 'var(--font-mono)' }}>{meterId}</span>
              ),
            },
            {
              title: '测量值', dataIndex: 'value', key: 'value', width: 140,
              render: (v: string) => (
                <span style={{ fontSize: 13, fontFamily: 'var(--font-mono)' }}>{v}</span>
              ),
            },
          ]}
          dataSource={rows}
          size="small"
          loading={loading}
          pagination={{ pageSize: TABLE_PAGE_SIZE, size: 'small', showSizeChanger: false }}
          locale={{ emptyText: '暂无历史数据' }}
        />
      </div>
    </>
  );
};

export default HistoryChart;
