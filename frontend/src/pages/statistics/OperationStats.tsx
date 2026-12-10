import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Table, Select, Tag, Button, Empty, message, Space } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { PieChart, Pie, Cell, Tooltip as RTooltip, ResponsiveContainer, Legend } from 'recharts';
import dayjs from 'dayjs';
import PageContainer from '../../components/PageContainer';
import { ReportStat, ReportStatRow, ReportChartCard, ReportTableCard } from '../../components/reports/ReportKit';
import { deviceApi, siteApi } from '../../services/api';
import { Device, Site } from '../../types';
import { computeDeviceStatusStats } from '../../utils/deviceStats';

/**
 * 运行统计（统计分析 → 运行统计）
 *
 * 数据来源：现有 /api/devices（含 status / site_id / last_seen）与 /api/sites。
 * 在线/离线口径完全复用 computeDeviceStatusStats，与首页、设备管理页同源。
 */
const OperationStats: React.FC = () => {
  const [devices, setDevices] = useState<Device[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [loading, setLoading] = useState(false);
  const [siteId, setSiteId] = useState<number | 'all'>('all');
  const [deviceId, setDeviceId] = useState<string | 'all'>('all');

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

  const scopedDevices = useMemo(
    () => (siteId === 'all' ? devices : devices.filter((d) => d.site_id === siteId)),
    [devices, siteId],
  );
  const finalDevices = useMemo(
    () => (deviceId === 'all' ? scopedDevices : scopedDevices.filter((d) => d.id === deviceId)),
    [scopedDevices, deviceId],
  );

  const stats = useMemo(() => computeDeviceStatusStats(finalDevices), [finalDevices]);

  const stateData = useMemo(
    () => [
      { name: '在线', value: stats.online, color: '#389e0d' },
      { name: '离线', value: stats.offline, color: '#cf1322' },
    ],
    [stats],
  );

  const columns = [
    {
      title: '设备ID', dataIndex: 'id', key: 'id', width: 170,
      render: (v: string) => <span style={{ fontFamily: 'var(--font-mono)' }}>{v}</span>,
    },
    { title: '设备名称', dataIndex: 'name', key: 'name', width: 160, render: (v: string | null) => v || '—' },
    {
      title: '站点', key: 'site', width: 150,
      render: (_: any, r: Device) => sites.find((s) => s.id === r.site_id)?.name || '未分配',
    },
    {
      title: '运行状态', dataIndex: 'status', key: 'status', width: 100,
      render: (s: Device['status']) => (s === 'online' ? <Tag color="success">在线</Tag> : <Tag>离线</Tag>),
    },
    {
      title: '最后通信时间', dataIndex: 'last_seen', key: 'last_seen', width: 180,
      render: (ts: number) => (
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 13 }}>
          {ts ? dayjs(ts).format('YYYY-MM-DD HH:mm:ss') : '—'}
        </span>
      ),
    },
  ];

  return (
    <PageContainer
      title="运行统计"
      actions={<Button icon={<ReloadOutlined />} onClick={load} loading={loading}>刷新</Button>}
      /* 本页是「指标 + 图表 + 明细表」的长页面：不套用列表页的 fill 高度链，
         卡片随内容自然增高，由浏览器页面整体纵向滚动（见 global.css 的
         .app-layout--document-scroll / .operation-stats 段）。 */
      fill={false}
      className="operation-stats"
    >
      <Space wrap style={{ marginBottom: 16 }}>
        <Select
          value={siteId}
          onChange={(v) => { setSiteId(v); setDeviceId('all'); }}
          style={{ width: 170 }}
          options={[{ value: 'all', label: '全部站点' }, ...sites.map((s) => ({ value: s.id, label: s.name }))]}
        />
        <Select
          value={deviceId}
          onChange={setDeviceId}
          style={{ width: 220 }}
          showSearch
          optionFilterProp="label"
          options={[
            { value: 'all', label: '全部设备' },
            ...scopedDevices.map((d) => ({ value: d.id, label: d.name ? `${d.name}（${d.id}）` : d.id })),
          ]}
        />
      </Space>

      <ReportStatRow>
        <ReportStat label="设备总数" value={stats.total} unit="台" hint="当前筛选范围" />
        <ReportStat label="在线设备" value={stats.online} unit="台" hint="当前实时状态" />
        <ReportStat label="离线设备" value={stats.offline} unit="台" hint="当前实时状态" />
        <ReportStat label="设备在线率" value={stats.onlineRate} unit="%" hint="在线 / 总数" />
      </ReportStatRow>

      <ReportChartCard
        title="运行状态分布"
        meta="按设备数 · 单位：台"
        empty={stats.total === 0}
        emptyText="当前筛选范围内没有设备"
        height={260}
      >
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie
              data={stateData}
              dataKey="value"
              nameKey="name"
              cx="50%"
              cy="50%"
              innerRadius="55%"
              outerRadius="80%"
              label={(d: any) => `${d.name} ${d.value} 台`}
            >
              {stateData.map((s) => <Cell key={s.name} fill={s.color} />)}
            </Pie>
            <RTooltip formatter={(v: any) => [`${v} 台`, '设备数']} />
            <Legend wrapperStyle={{ fontSize: 12 }} />
          </PieChart>
        </ResponsiveContainer>
      </ReportChartCard>

      <div style={{ marginTop: 16 }}>
        <ReportTableCard title="设备运行明细" meta={`共 ${finalDevices.length} 台`}>
          <Table
            columns={columns}
            dataSource={finalDevices}
            rowKey="id"
            size="small"
            loading={loading}
            pagination={{ pageSize: 10, showSizeChanger: true, pageSizeOptions: ['10', '20', '50'], showTotal: (t) => `共 ${t} 台` }}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前筛选范围内没有设备" /> }}
          />
        </ReportTableCard>
      </div>
    </PageContainer>
  );
};

export default OperationStats;
