import React, { useEffect, useMemo, useState } from 'react';
import { Table, Select, DatePicker, Tag, Empty, Space } from 'antd';
import dayjs, { Dayjs } from 'dayjs';
import PageContainer from '../../components/PageContainer';
import { ReportStat, ReportStatRow, ReportChartCard, ReportTableCard } from '../../components/reports/ReportKit';
import { deviceApi, siteApi } from '../../services/api';
import { Device, Site } from '../../types';

/**
 * 用电统计（统计分析 → 用电统计）
 *
 * ⚠ 平台当前没有 kWh 数据源（设备点位字典无电能累计值，后端也无聚合接口）。
 * 本页只搭建结构：指标显示「—」、图表显示空状态，**不生成任何模拟电量**。
 * 时间范围在数据源接入前不起作用，因此直接禁用而非保留假交互。
 */
const EnergyStats: React.FC = () => {
  const [devices, setDevices] = useState<Device[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [siteId, setSiteId] = useState<number | 'all'>('all');
  const [range] = useState<[Dayjs, Dayjs]>([dayjs().subtract(7, 'day'), dayjs()]);

  useEffect(() => {
    deviceApi.list().then((r) => setDevices(r.data ?? [])).catch(() => setDevices([]));
    siteApi.list().then((r) => setSites(r.data ?? [])).catch(() => setSites([]));
  }, []);

  const scopedDevices = useMemo(
    () => (siteId === 'all' ? devices : devices.filter((d) => d.site_id === siteId)),
    [devices, siteId],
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
      title: '用电量（kWh）', key: 'energy', width: 140,
      render: () => <span style={{ color: 'var(--text-disabled)' }}>—</span>,
    },
    { title: '数据状态', key: 'status', width: 120, render: () => <Tag>无数据源</Tag> },
  ];

  return (
    <PageContainer title="用电统计">
      <Space wrap style={{ marginBottom: 16 }}>
        <Select
          value={siteId}
          onChange={setSiteId}
          style={{ width: 170 }}
          options={[{ value: 'all', label: '全部站点' }, ...sites.map((s) => ({ value: s.id, label: s.name }))]}
        />
        <DatePicker.RangePicker
          value={range}
          disabled
          allowClear={false}
          style={{ width: 260 }}
          placeholder={['开始日期', '结束日期']}
        />
      </Space>

      <ReportStatRow>
        <ReportStat label="用电总量" value={null} unit="kWh" hint="待接入电量数据源" />
        <ReportStat label="日均用电量" value={null} unit="kWh" hint="待接入电量数据源" />
        <ReportStat label="参与统计设备" value={scopedDevices.length} unit="台" hint="当前筛选范围" />
        <ReportStat label="统计粒度" value="按天" hint="时间范围待数据源接入" />
      </ReportStatRow>

      <div className="report-chart-grid">
        <div>
          <ReportChartCard title="分时用电统计" meta="按日分时 · 单位：kWh" empty emptyText="暂无电量数据" height={240} />
        </div>
        <div>
          <ReportChartCard title="用电占比" meta="按站点 · 单位：kWh" empty emptyText="暂无电量数据" height={240} />
        </div>
      </div>

      <div style={{ marginTop: 16 }}>
        <ReportTableCard title="用电明细" meta={`共 ${scopedDevices.length} 台设备`}>
          <Table
            columns={columns}
            dataSource={scopedDevices}
            rowKey="id"
            size="small"
            pagination={{ pageSize: 10, showSizeChanger: true, pageSizeOptions: ['10', '20', '50'], showTotal: (t) => `共 ${t} 台` }}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前筛选范围内没有设备" /> }}
          />
        </ReportTableCard>
      </div>
    </PageContainer>
  );
};

export default EnergyStats;
