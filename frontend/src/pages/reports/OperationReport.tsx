import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Table, Button, Select, Tag, DatePicker, message, Empty } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip as RTooltip, ResponsiveContainer } from 'recharts';
import dayjs, { Dayjs } from 'dayjs';
import PageContainer from '../../components/PageContainer';
import { ReportStat, ReportStatRow, ReportChartCard, ReportTableCard } from '../../components/reports/ReportKit';
import { deviceApi, siteApi } from '../../services/api';
import { Device, Site } from '../../types';
import { computeDeviceStatusStats } from '../../utils/deviceStats';
import { bucketByLastSeen, countInRange } from '../../utils/reportMetrics';

/**
 * 运行报表
 *
 * 数据来源：现有 /api/devices（含 status、last_seen、site_id）与 /api/sites。
 * **不调用任何新接口**，也不需要后端新增能力。
 *
 * 口径说明（与设备管理页、首页完全同源，不在这里另立一套判定）：
 *   - 在线 / 离线：devices.status，由后端维护（online / offline）
 *   - 在线率：online / total × 100%，无设备时为「—」
 *   - 在线率趋势：平台**没有历史在线率快照**，因此这里按 last_seen
 *     （最后一次通信时间）做时间窗统计，得到"该时间点仍在线"的设备数占比，
 *     并在图表标题中明确写明这是"按最后通信时间推算"，不冒充实测历史在线率。
 */
const OperationReport: React.FC = () => {
  const navigate = useNavigate();

  const [devices, setDevices] = useState<Device[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [loading, setLoading] = useState(false);
  const [siteId, setSiteId] = useState<number | 'all'>('all');
  const [deviceId, setDeviceId] = useState<string | 'all'>('all');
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
    } catch (error: any) {
      message.error(error.message || '加载运行数据失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  /** 站点筛选后的设备 */
  const scopedDevices = useMemo(() => {
    if (siteId === 'all') return devices;
    return devices.filter((d) => d.site_id === siteId);
  }, [devices, siteId]);

  /** 设备下拉：跟随站点筛选 */
  const deviceOptions = useMemo(
    () => scopedDevices.map((d) => ({ value: d.id, label: d.name ? `${d.name}（${d.id}）` : d.id })),
    [scopedDevices]
  );

  /** 选中设备后，指标只统计该设备 */
  const finalDevices = useMemo(() => {
    if (deviceId === 'all') return scopedDevices;
    return scopedDevices.filter((d) => d.id === deviceId);
  }, [scopedDevices, deviceId]);

  const stats = useMemo(() => computeDeviceStatusStats(finalDevices), [finalDevices]);

  /**
   * 最后通信时间分布（**受时间范围筛选**）
   *
   * 口径：统计「最后通信时间落在所选范围内」的设备，按该时间距**范围结束时刻**
   * （而不是"距今"）分档。这样切换时间范围会真正改变图表内容：
   *   - 选了历史区间时，分档基准是区间右端，不是"现在"；
   *   - 最后通信时间不在该区间内的设备不计入（它们在区间内没有通信记录）。
   *
   * 明确说明：这不是历史在线率。平台没有每天是否在线的快照表，
   * 本图只反映"设备的最后一次通信发生在什么时候"。
   */
  const lastSeenBuckets = useMemo(() => {
    const rangeEndMs = range[1].endOf('day').valueOf();
    const rangeStartMs = range[0].startOf('day').valueOf();
    return bucketByLastSeen(finalDevices, rangeStartMs, rangeEndMs)
      .map((b) => ({ 分档: b.name, 设备数: b.count }));
  }, [finalDevices, range]);

  /** 所选范围内有通信记录的设备数（图表口径提示与空状态共用） */
  const devicesInRangeCount = useMemo(() => {
    const startMs = range[0].startOf('day').valueOf();
    const endMs = range[1].endOf('day').valueOf();
    return countInRange(finalDevices, startMs, endMs);
  }, [finalDevices, range]);

  /** 图表是否要画：所选范围内没有任何通信记录时不画 */
  const hasLastSeen = useMemo(
    () => devicesInRangeCount > 0,
    [devicesInRangeCount]
  );

  const offlineDevices = useMemo(
    () => finalDevices.filter((d) => d.status === 'offline'),
    [finalDevices]
  );

  const columns = [
    {
      title: '设备ID',
      dataIndex: 'id',
      key: 'id',
      width: 170,
      render: (id: string) => (
        <a onClick={() => navigate(`/devices/${id}`)} style={{ fontFamily: 'var(--font-mono)' }}>
          {id}
        </a>
      ),
    },
    { title: '设备名称', dataIndex: 'name', key: 'name', width: 160, render: (n: string | null) => n || '—' },
    {
      title: '站点',
      key: 'site',
      width: 150,
      render: (_: any, r: Device) => sites.find((s) => s.id === r.site_id)?.name || '未分配',
    },
    {
      title: '运行状态',
      dataIndex: 'status',
      key: 'status',
      width: 100,
      render: (s: Device['status']) =>
        s === 'online' ? <Tag color="success">在线</Tag> : <Tag color="default">离线</Tag>,
    },
    {
      title: '最后通信时间',
      dataIndex: 'last_seen',
      key: 'last_seen',
      width: 180,
      render: (ts: number) => (
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 13 }}>
          {ts ? dayjs(ts).format('YYYY-MM-DD HH:mm:ss') : '—'}
        </span>
      ),
    },
    {
      title: '离线时长',
      key: 'offlineFor',
      width: 140,
      render: (_: any, r: Device) => {
        if (r.status === 'online' || !r.last_seen) return '—';
        const mins = Math.max(0, Math.floor((Date.now() - Number(r.last_seen)) / 60000));
        if (mins < 60) return `${mins} 分钟`;
        if (mins < 1440) return `${Math.floor(mins / 60)} 小时`;
        return `${Math.floor(mins / 1440)} 天`;
      },
    },
  ];

  return (
    <PageContainer
      title="运行报表"
      /* 与运行统计页一致：不套用列表页的 fill 高度链，卡片随内容自然增高，
         由浏览器页面整体纵向滚动（见 global.css 的 .app-layout--document-scroll 段）。 */
      fill={false}
      className="operation-report"
      actions={
        <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
          刷新
        </Button>
      }
      filters={
        <>
          <Select
            value={siteId}
            onChange={(v) => { setSiteId(v); setDeviceId('all'); }}
            style={{ width: 180 }}
            options={[
              { value: 'all', label: '全部站点' },
              ...sites.map((s) => ({ value: s.id, label: s.name })),
            ]}
          />
          <Select
            value={deviceId}
            onChange={setDeviceId}
            style={{ width: 220 }}
            showSearch
            optionFilterProp="label"
            options={[{ value: 'all', label: '全部设备' }, ...deviceOptions]}
          />
          <DatePicker.RangePicker
            value={range}
            onChange={(v) => { if (v?.[0] && v?.[1]) setRange([v[0], v[1]]); }}
            allowClear={false}
            placeholder={['开始日期', '结束日期']}
            style={{ width: 260 }}
            presets={[
              { label: '近7天', value: [dayjs().subtract(7, 'day'), dayjs()] },
              { label: '近30天', value: [dayjs().subtract(30, 'day'), dayjs()] },
              { label: '近90天', value: [dayjs().subtract(90, 'day'), dayjs()] },
            ]}
          />
        </>
      }
    >
      {/* 指标行的口径固定为「当前设备状态快照」，不受时间范围影响；
          需要按时间范围统计的数据在下方图表中，且标题写明分档基准。 */}
      <ReportStatRow>
        <ReportStat label="设备总数" value={stats.total} unit="台" hint="当前筛选范围" />
        <ReportStat label="在线设备" value={stats.online} unit="台" hint="当前实时状态" />
        <ReportStat label="离线设备" value={stats.offline} unit="台" hint="当前实时状态" />
        <ReportStat
          label="在线率"
          value={stats.onlineRate}
          unit="%"
          hint="在线 / 总数"
        />
      </ReportStatRow>

      <ReportChartCard
        title="最后通信时间分布"
        meta={`按距 ${range[1].format('MM-DD')} 的分档 · 单位：台`}
        empty={finalDevices.length === 0 || !hasLastSeen}
        emptyText={finalDevices.length === 0 ? '所选范围内没有设备' : '所选时间范围内没有通信记录'}
        height={240}
        extra={
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            仅统计最后通信时间在所选范围内的设备（{devicesInRangeCount} 台）
          </span>
        }
      >
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={lastSeenBuckets} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
            <XAxis dataKey="分档" tick={{ fontSize: 12 }} />
            <YAxis tick={{ fontSize: 12 }} allowDecimals={false} width={44} />
            <RTooltip formatter={(v: any) => [`${v} 台`, '设备数']} />
            <Bar dataKey="设备数" fill="#1677ff" radius={[3, 3, 0, 0]} maxBarSize={64} />
          </BarChart>
        </ResponsiveContainer>
      </ReportChartCard>

      <div style={{ marginTop: 16 }}>
        <ReportTableCard title="离线设备" meta={`共 ${offlineDevices.length} 台`}>
          <Table
            columns={columns}
            dataSource={offlineDevices}
            rowKey="id"
            size="small"
            pagination={{ pageSize: 10, showTotal: (t) => `共 ${t} 台` }}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前筛选范围内没有离线设备" /> }}
          />
        </ReportTableCard>
      </div>

      <div style={{ marginTop: 16 }}>
        <ReportTableCard title="设备运行明细" meta={`共 ${finalDevices.length} 台`}>
          <Table
            columns={columns}
            dataSource={finalDevices}
            rowKey="id"
            size="small"
            loading={loading}
            pagination={{ pageSize: 10, showSizeChanger: true, showTotal: (t) => `共 ${t} 台` }}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无设备" /> }}
          />
        </ReportTableCard>
      </div>
    </PageContainer>
  );
};

export default OperationReport;
