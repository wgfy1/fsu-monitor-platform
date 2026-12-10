import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Table, Button, Select, Tag, DatePicker, message, Empty, Alert, Tooltip } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import {
  BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid,
  Tooltip as RTooltip, ResponsiveContainer, Legend,
} from 'recharts';
import dayjs, { Dayjs } from 'dayjs';
import PageContainer from '../../components/PageContainer';
import { ReportStat, ReportStatRow, ReportChartCard, ReportTableCard } from '../../components/reports/ReportKit';
import { alarmApi, deviceApi, siteApi } from '../../services/api';
import { Alarm, Device, Site } from '../../types';
import { alarmTotalDisplay, disabledFiltersWhenTruncated } from '../../utils/reportMetrics';

/**
 * 报警报表
 *
 * 数据来源：现有 /api/alarms（分页拉取，最多 5000 条 CSV 之外的窗口内数据）
 *          + /api/devices、/api/sites 用于筛选与名称显示。
 *
 * **告警级别口径完全沿用平台现有定义**：使用后端返回的厂家协议 alarmLevel（1~5），
 * 不在前端另建一套分类。告警中心的筛选与统计也用这同一个字段。
 *
 * 已知限制（不掩盖）：
 *   - 后端 /api/alarms 目前不支持按站点、按告警级别筛选，因此站点与级别筛选
 *     在本页按**已拉取的数据**在前端过滤；当窗口内告警超过拉取上限时，
 *     前端筛选结果会不完整。芯片顶部有明确提示。
 */
const MAX_FETCH = 2000;
const PAGE = 200;

const LEVEL_COLOR = ['#cf1322', '#fa541c', '#fa8c16', '#faad14', '#8c8c8c'];
const levelName = (lv: number) => `级别 ${lv}`;

const AlarmReport: React.FC = () => {
  const [alarms, setAlarms] = useState<Alarm[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [loading, setLoading] = useState(false);
  const [truncated, setTruncated] = useState(false);
  /** 后端返回的窗口内真实总数（用于截断提示） */
  const [loadedTotal, setLoadedTotal] = useState(0);

  const [siteId, setSiteId] = useState<number | 'all'>('all');
  const [deviceId, setDeviceId] = useState<string | 'all'>('all');
  const [level, setLevel] = useState<string | 'all' | 'none'>('all');
  const [range, setRange] = useState<[Dayjs, Dayjs]>([dayjs().subtract(7, 'day'), dayjs()]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [devRes, siteRes] = await Promise.all([
        deviceApi.list(),
        siteApi.list().catch(() => ({ data: [] as Site[] })),
      ]);
      setDevices(devRes.data ?? []);
      setSites((siteRes as any).data ?? []);

      // 分页拉取窗口内的告警；达到上限即停止，并标记结果被截断
      const startTime = range[0].startOf('day').unix();
      const endTime = range[1].endOf('day').unix();
      const all: Alarm[] = [];
      let offset = 0;
      let total = 0;
      for (;;) {
        const res = await alarmApi.list({ startTime, endTime, limit: PAGE, offset });
        const items = res.data?.items ?? [];
        total = res.data?.total ?? 0;
        all.push(...items);
        offset += items.length;
        if (items.length === 0 || offset >= total || all.length >= MAX_FETCH) break;
      }
      setAlarms(all);
      setLoadedTotal(total);
      setTruncated(total > all.length);
    } catch (error: any) {
      message.error(error.message || '加载告警数据失败');
    } finally {
      setLoading(false);
    }
  }, [range]);

  useEffect(() => { load(); }, [load]);

  /** 截断时站点/设备筛选不可用（级别筛选始终可用） */
  const filterAvailability = disabledFiltersWhenTruncated(truncated);

  /** 站点 / 设备筛选：先把设备范围收窄，再按设备过滤告警 */
  const scopedDeviceIds = useMemo(() => {
    let list = devices;
    if (siteId !== 'all') list = list.filter((d) => d.site_id === siteId);
    if (deviceId !== 'all') list = list.filter((d) => d.id === deviceId);
    return new Set(list.map((d) => d.id));
  }, [devices, siteId, deviceId]);

  const deviceOptions = useMemo(() => {
    const list = siteId === 'all' ? devices : devices.filter((d) => d.site_id === siteId);
    return list.map((d) => ({ value: d.id, label: d.name ? `${d.name}（${d.id}）` : d.id }));
  }, [devices, siteId]);

  /** 前端过滤（级别 + 站点/设备） */
  const filtered = useMemo(() => {
    return alarms.filter((a) => {
      if (siteId !== 'all' || deviceId !== 'all') {
        if (!scopedDeviceIds.has(a.device_id)) return false;
      }
      if (level === 'none') return a.alarm_level === null || a.alarm_level === undefined;
      if (level !== 'all') return Number(a.alarm_level) === Number(level);
      return true;
    });
  }, [alarms, scopedDeviceIds, siteId, deviceId, level]);

  /** 统计 */
  const stats = useMemo(() => {
    const total = filtered.length;
    const unresolved = filtered.filter((a) => a.resolved === 0).length;
    const byLevel: Record<string, number> = {};
    let withoutLevel = 0;
    for (const a of filtered) {
      if (a.alarm_level === null || a.alarm_level === undefined) {
        withoutLevel += 1;
      } else {
        const k = String(a.alarm_level);
        byLevel[k] = (byLevel[k] ?? 0) + 1;
      }
    }
    return { total, unresolved, resolved: total - unresolved, byLevel, withoutLevel };
  }, [filtered]);

  /** 级别分布图数据（固定 1~5 档 + 无级别，保证图表结构稳定） */
  const levelData = useMemo(() => {
    const rows = ['1', '2', '3', '4', '5'].map((lv) => ({
      level: levelName(Number(lv)),
      告警数: stats.byLevel[lv] ?? 0,
    }));
    if (stats.withoutLevel > 0) rows.push({ level: '未分级', 告警数: stats.withoutLevel });
    return rows;
  }, [stats]);

  /** 按天趋势 */
  const trendData = useMemo(() => {
    const start = dayjs(range[0]).startOf('day');
    const end = dayjs(range[1]).startOf('day');
    const days = Math.max(1, end.diff(start, 'day') + 1);
    if (days > 120) return [];
    const buckets = new Map<string, { date: string; 总数: number; 未解决: number }>();
    for (let i = 0; i < days; i++) {
      const key = start.add(i, 'day').format('YYYY-MM-DD');
      buckets.set(key, { date: start.add(i, 'day').format('MM-DD'), 总数: 0, 未解决: 0 });
    }
    for (const a of filtered) {
      const key = dayjs(normalizeSec(a.created_at)).format('YYYY-MM-DD');
      const b = buckets.get(key);
      if (!b) continue;
      b.总数 += 1;
      if (a.resolved === 0) b.未解决 += 1;
    }
    return Array.from(buckets.values());
  }, [filtered, range]);

  const siteName = (id: string) => {
    const d = devices.find((x) => x.id === id);
    if (!d?.site_id) return '未分配';
    return sites.find((s) => s.id === d.site_id)?.name || '未分配';
  };

  const columns = [
    {
      title: '产生时间',
      dataIndex: 'created_at',
      key: 'created_at',
      width: 170,
      render: (ts: number) => (
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 13 }}>
          {dayjs(normalizeSec(ts)).format('YYYY-MM-DD HH:mm:ss')}
        </span>
      ),
    },
    { title: '设备ID', dataIndex: 'device_id', key: 'device_id', width: 160, render: (v: string) => <span style={{ fontFamily: 'var(--font-mono)' }}>{v}</span> },
    { title: '设备名称', dataIndex: 'device_name', key: 'device_name', width: 140, render: (v: string | undefined) => v || '—' },
    { title: '站点', key: 'site', width: 130, render: (_: any, r: Alarm) => siteName(r.device_id) },
    {
      title: '子设备',
      dataIndex: 'dev_name',
      key: 'dev_name',
      width: 130,
      render: (v: string | null | undefined) => v || '—',
    },
    {
      title: '级别',
      dataIndex: 'alarm_level',
      key: 'alarm_level',
      width: 90,
      render: (lv: number | null | undefined) =>
        lv === null || lv === undefined
          ? <Tag>未分级</Tag>
          : <Tag color={LEVEL_COLOR[Math.min(Math.max(Number(lv), 1), 5) - 1]}>{levelName(Number(lv))}</Tag>,
    },
    { title: '告警内容', dataIndex: 'message', key: 'message', ellipsis: true },
    {
      title: '状态',
      dataIndex: 'resolved',
      key: 'resolved',
      width: 90,
      render: (r: number) => (r ? <Tag>已解决</Tag> : <Tag color="error">未解决</Tag>),
    },
  ];

  return (
    <PageContainer
      title="报警报表"
      /* 与运行报表/运行统计一致：不套用列表页的 fill 高度链，卡片随内容自然增高，
         由浏览器页面整体纵向滚动（见 global.css 的 .app-layout--document-scroll 段）。 */
      fill={false}
      className="alarm-report"
      actions={
        <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
          刷新
        </Button>
      }
      filters={
        <>
          {/* 截断时禁用站点/设备筛选：否则「选某站点 → 0 条」会被误读为该站点无告警，
              而实际上它的告警可能正好在被截断的部分中。级别筛选不受影响（单条属性）。 */}
          <Tooltip
            title={
              truncated
                ? '数据已截断，站点/设备筛选结果不可靠，已暂时禁用；请缩小时间范围后重试'
                : undefined
            }
          >
            <span>
              <Select
                value={siteId}
                onChange={(v) => { setSiteId(v); setDeviceId('all'); }}
                disabled={filterAvailability.site}
                style={{ width: 170 }}
                options={[
                  { value: 'all', label: '全部站点' },
                  ...sites.map((s) => ({ value: s.id, label: s.name })),
                ]}
              />
            </span>
          </Tooltip>
          <Tooltip
            title={truncated ? '数据已截断，设备筛选结果不可靠，已暂时禁用' : undefined}
          >
            <span>
              <Select
                value={deviceId}
                onChange={setDeviceId}
                disabled={filterAvailability.device}
                style={{ width: 210 }}
                showSearch
                optionFilterProp="label"
                options={[{ value: 'all', label: '全部设备' }, ...deviceOptions]}
              />
            </span>
          </Tooltip>
          <Select
            value={level}
            onChange={setLevel}
            style={{ width: 130 }}
            options={[
              { value: 'all', label: '全部级别' },
              ...[1, 2, 3, 4, 5].map((lv) => ({ value: String(lv), label: levelName(lv) })),
              { value: 'none', label: '未分级' },
            ]}
          />
          <DatePicker.RangePicker
            value={range}
            onChange={(v) => { if (v?.[0] && v?.[1]) setRange([v[0], v[1]]); }}
            allowClear={false}
            placeholder={['开始日期', '结束日期']}
            style={{ width: 260 }}
            presets={[
              { label: '今天', value: [dayjs().startOf('day'), dayjs()] },
              { label: '近7天', value: [dayjs().subtract(7, 'day'), dayjs()] },
              { label: '近30天', value: [dayjs().subtract(30, 'day'), dayjs()] },
            ]}
          />
        </>
      }
    >
      {/* 截断提示置于统计卡**之前**，且统计值明确标注为“已加载数据”的下限 */}
      {truncated && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="数据已截断，以下统计仅覆盖已加载部分"
          description={`所选时间范围内共 ${loadedTotal} 条告警，本页仅加载前 ${MAX_FETCH} 条。总数显示为 ≥ ${MAX_FETCH.toLocaleString('zh-CN')}，其余指标均为已加载 ${alarms.length.toLocaleString('zh-CN')} 条的统计。缩小时间范围可提高完整性。`}
        />
      )}

      {/* A-3：截断时级别筛选仍可用，但筛选结果同样只覆盖已加载数据。
          用户一旦选了具体级别，单独再提示一次，避免把部分数据当成全量。 */}
      {truncated && level !== 'all' && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="级别筛选结果仅基于已加载数据"
          description={`当前按「${level === 'none' ? '未分级' : levelName(Number(level))}」筛选的是已加载的 ${alarms.length.toLocaleString('zh-CN')} 条告警，不是所选时间范围内的全部 ${loadedTotal.toLocaleString('zh-CN')} 条。`}
        />
      )}

      <ReportStatRow>
        <ReportStat
          label="告警总数"
          value={alarmTotalDisplay(truncated, stats.total, MAX_FETCH)}
          unit="条"
          hint={truncated ? '已截断' : undefined}
        />
        <ReportStat
          label="未解决"
          value={stats.unresolved}
          unit="条"
          hint={truncated ? '已加载数据' : undefined}
        />
        <ReportStat
          label="已解决"
          value={stats.resolved}
          unit="条"
          hint={truncated ? '已加载数据' : undefined}
        />
        <ReportStat
          label="未分级"
          value={stats.withoutLevel}
          unit="条"
          hint={truncated ? '已加载数据 · 厂家未上报 alarmLevel' : '厂家未上报 alarmLevel'}
        />
      </ReportStatRow>

      <div className="report-chart-grid">
        <div>
          <ReportChartCard
            title="告警趋势"
            meta={truncated ? '按天 · 单位：条 · 已加载数据' : '按天 · 单位：条'}
            empty={filtered.length === 0 || trendData.length === 0}
            emptyText="所选范围内没有告警"
            height={240}
          >
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={trendData} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
                <XAxis dataKey="date" tick={{ fontSize: 12 }} />
                <YAxis tick={{ fontSize: 12 }} allowDecimals={false} width={44} />
                <RTooltip />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Line type="monotone" dataKey="总数" stroke="#1677ff" strokeWidth={2} dot={false} />
                <Line type="monotone" dataKey="未解决" stroke="#cf1322" strokeWidth={2} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          </ReportChartCard>
        </div>

        <div>
          <ReportChartCard
            title="告警级别分布"
            meta={truncated ? '厂家 alarmLevel · 单位：条 · 已加载数据' : '厂家 alarmLevel · 单位：条'}
            empty={filtered.length === 0}
            emptyText="所选范围内没有告警"
            height={240}
          >
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={levelData} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
                <XAxis dataKey="level" tick={{ fontSize: 12 }} />
                <YAxis tick={{ fontSize: 12 }} allowDecimals={false} width={44} />
                <RTooltip />
                <Bar dataKey="告警数" fill="#1677ff" radius={[3, 3, 0, 0]} maxBarSize={48} />
              </BarChart>
            </ResponsiveContainer>
          </ReportChartCard>
        </div>
      </div>

      <div style={{ marginTop: 16 }}>
        <ReportTableCard title="告警明细" meta={`共 ${filtered.length} 条`}>
          <Table
            columns={columns}
            dataSource={filtered}
            rowKey="id"
            size="small"
            loading={loading}
            scroll={{ x: 1200 }}
            pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (t) => `共 ${t} 条` }}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="所选范围内没有告警" /> }}
          />
        </ReportTableCard>
      </div>
    </PageContainer>
  );
};

/**
 * 告警时间戳归一化：alarms.created_at 由 DB DEFAULT strftime('%s') 生成（秒级），
 * 但历史数据里也可能是毫秒。与 utils/date.ts 的 normalizeTimestamp 同口径。
 */
function normalizeSec(ts: number): number {
  if (typeof ts === 'number' && ts > 0 && ts < 1e12) return ts * 1000;
  return ts;
}

export default AlarmReport;
