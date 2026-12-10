import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Table, Button, Select, Tag, DatePicker, message, Empty, Space } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import {
  BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid,
  Tooltip as RTooltip, ResponsiveContainer,
} from 'recharts';
import dayjs, { Dayjs } from 'dayjs';
import PageContainer from '../../components/PageContainer';
import { ReportStat, ReportStatRow, ReportChartCard, ReportTableCard } from '../../components/reports/ReportKit';
import { alarmApi, deviceApi, siteApi } from '../../services/api';
import { Alarm, Device, Site } from '../../types';

/**
 * 报警统计（统计分析 → 报警统计）
 *
 * 数据来源：现有 /api/alarms（分页拉取）+ /api/devices、/api/sites。
 * 告警级别沿用厂家原始 alarmLevel（1~5），与告警中心、报警报表同一口径。
 */
const MAX_FETCH = 2000;
const PAGE = 200;
const LEVEL_COLOR = ['#cf1322', '#fa541c', '#fa8c16', '#faad14', '#8c8c8c'];
const levelName = (lv: number) => `级别 ${lv}`;

/** 告警时间戳归一化（created_at 为秒级，兼容历史毫秒数据） */
const toMs = (ts: number) => (typeof ts === 'number' && ts > 0 && ts < 1e12 ? ts * 1000 : ts);

const AlarmStats: React.FC = () => {
  const [alarms, setAlarms] = useState<Alarm[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [loading, setLoading] = useState(false);
  const [truncated, setTruncated] = useState(false);

  const [siteId, setSiteId] = useState<number | 'all'>('all');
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
      setTruncated(total > all.length);
    } catch (error: any) {
      message.error(error.message || '加载告警数据失败');
    } finally {
      setLoading(false);
    }
  }, [range]);

  useEffect(() => { load(); }, [load]);

  const siteDeviceIds = useMemo(() => {
    if (siteId === 'all') return null;
    return new Set(devices.filter((d) => d.site_id === siteId).map((d) => d.id));
  }, [devices, siteId]);

  const filtered = useMemo(() => {
    return alarms.filter((a) => {
      if (siteDeviceIds && !siteDeviceIds.has(a.device_id)) return false;
      if (level === 'none') return a.alarm_level === null || a.alarm_level === undefined;
      if (level !== 'all') return Number(a.alarm_level) === Number(level);
      return true;
    });
  }, [alarms, siteDeviceIds, level]);

  const stats = useMemo(() => {
    const total = filtered.length;
    const unresolved = filtered.filter((a) => a.resolved === 0).length;
    return { total, unresolved, resolved: total - unresolved };
  }, [filtered]);

  const levelData = useMemo(() => {
    const counts: Record<string, number> = {};
    let without = 0;
    for (const a of filtered) {
      if (a.alarm_level === null || a.alarm_level === undefined) without += 1;
      else counts[String(a.alarm_level)] = (counts[String(a.alarm_level)] ?? 0) + 1;
    }
    const rows = ['1', '2', '3', '4', '5'].map((lv) => ({
      level: levelName(Number(lv)),
      告警数: counts[lv] ?? 0,
    }));
    if (without > 0) rows.push({ level: '未分级', 告警数: without });
    return rows;
  }, [filtered]);

  const trendData = useMemo(() => {
    const start = dayjs(range[0]).startOf('day');
    const end = dayjs(range[1]).startOf('day');
    const days = Math.max(1, end.diff(start, 'day') + 1);
    if (days > 120) return [];
    const buckets = new Map<string, { date: string; 总数: number }>();
    for (let i = 0; i < days; i++) {
      const key = start.add(i, 'day').format('YYYY-MM-DD');
      buckets.set(key, { date: start.add(i, 'day').format('MM-DD'), 总数: 0 });
    }
    for (const a of filtered) {
      const key = dayjs(toMs(a.created_at)).format('YYYY-MM-DD');
      const b = buckets.get(key);
      if (b) b.总数 += 1;
    }
    return Array.from(buckets.values());
  }, [filtered, range]);

  const columns = [
    {
      title: '产生时间', dataIndex: 'created_at', key: 'created_at', width: 170,
      render: (ts: number) => (
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 13 }}>
          {dayjs(toMs(ts)).format('YYYY-MM-DD HH:mm:ss')}
        </span>
      ),
    },
    {
      title: '设备ID', dataIndex: 'device_id', key: 'device_id', width: 160,
      render: (v: string) => <span style={{ fontFamily: 'var(--font-mono)' }}>{v}</span>,
    },
    { title: '设备名称', dataIndex: 'device_name', key: 'device_name', width: 140, render: (v: string | undefined) => v || '—' },
    {
      title: '级别', dataIndex: 'alarm_level', key: 'alarm_level', width: 90,
      render: (lv: number | null | undefined) =>
        lv === null || lv === undefined
          ? <Tag>未分级</Tag>
          : <Tag color={LEVEL_COLOR[Math.min(Math.max(Number(lv), 1), 5) - 1]}>{levelName(Number(lv))}</Tag>,
    },
    { title: '告警内容', dataIndex: 'message', key: 'message', ellipsis: true },
    {
      title: '状态', dataIndex: 'resolved', key: 'resolved', width: 90,
      render: (r: number) => (r ? <Tag>已处理</Tag> : <Tag color="error">未处理</Tag>),
    },
  ];

  return (
    <PageContainer
      title="报警统计"
      /* 与运行统计/运行报表一致：不套用列表页的 fill 高度链，卡片随内容自然增高，
         由浏览器页面整体纵向滚动（见 global.css 的 .app-layout--document-scroll 段）。 */
      fill={false}
      className="alarm-stats"
      actions={<Button icon={<ReloadOutlined />} onClick={load} loading={loading}>刷新</Button>}
    >
      <Space wrap style={{ marginBottom: 16 }}>
        <Select
          value={siteId}
          onChange={setSiteId}
          style={{ width: 170 }}
          options={[{ value: 'all', label: '全部站点' }, ...sites.map((s) => ({ value: s.id, label: s.name }))]}
        />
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
          style={{ width: 260 }}
          presets={[
            { label: '近7天', value: [dayjs().subtract(7, 'day'), dayjs()] },
            { label: '近30天', value: [dayjs().subtract(30, 'day'), dayjs()] },
          ]}
        />
      </Space>

      {truncated && (
        <div style={{ marginBottom: 12, fontSize: 12, color: '#ad6800' }}>
          所选范围内告警超过 {MAX_FETCH} 条，以下统计仅覆盖已加载部分。
        </div>
      )}

      <ReportStatRow>
        <ReportStat label="报警总数" value={stats.total} unit="条" hint={truncated ? '已加载数据' : undefined} />
        <ReportStat label="未处理" value={stats.unresolved} unit="条" hint={truncated ? '已加载数据' : undefined} />
        <ReportStat label="已处理" value={stats.resolved} unit="条" hint={truncated ? '已加载数据' : undefined} />
        <ReportStat
          label="级别种类"
          value={levelData.filter((d) => d.告警数 > 0).length}
          unit="类"
          hint="按厂家 alarmLevel"
        />
      </ReportStatRow>

      <div className="report-chart-grid">
        <div>
          <ReportChartCard
            title="报警趋势"
            meta="按天 · 单位：条"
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
                <Line type="monotone" dataKey="总数" stroke="#1677ff" strokeWidth={2} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          </ReportChartCard>
        </div>
        <div>
          <ReportChartCard
            title="报警级别分布"
            meta="厂家 alarmLevel · 单位：条"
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
        <ReportTableCard title="报警明细" meta={`共 ${filtered.length} 条`}>
          <Table
            columns={columns}
            dataSource={filtered}
            rowKey="id"
            size="small"
            loading={loading}
            scroll={{ x: 1100 }}
            pagination={{ pageSize: 20, showSizeChanger: true, pageSizeOptions: ['20', '50', '100'], showTotal: (t) => `共 ${t} 条` }}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="所选范围内没有告警" /> }}
          />
        </ReportTableCard>
      </div>
    </PageContainer>
  );
};

export default AlarmStats;
