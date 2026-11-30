import React, { useEffect, useMemo, useState } from 'react';
import { Table, Select, DatePicker, Empty, Alert, Tag, Tooltip } from 'antd';
import dayjs, { Dayjs } from 'dayjs';
import PageContainer from '../../components/PageContainer';
import { ReportStat, ReportStatRow, ReportChartCard, ReportTableCard } from '../../components/reports/ReportKit';
import { deviceApi, siteApi } from '../../services/api';
import { Device, Site } from '../../types';

/**
 * 用电报表
 *
 * ⚠ 数据可得性：平台当前**没有电量（kWh）数据源**。
 *
 * 设备上报的点位字典（gw/v1/uploadDevInfo，实测 79 个点位）只有电压、电流、
 * 温度、湿度、通信状态等模拟量/告警量，没有电能累计值（kWh）或脉冲计量点；
 * 后端也没有任何按站点/设备聚合用电量的接口。
 *
 * 因此本页：
 *   - 只提供完整的筛选与表格**结构**（时间范围 / 站点 / 设备 / 导出入口）
 *   - 统计值一律显示「—」，图表显示空状态
 *   - **不生成任何模拟用电数据**
 *   - 页面顶部明确说明缺少什么数据源，而不是用大段说明文字填充
 *
 * 接入后端所需（见汇报）：
 *   1. 设备侧提供电能累计/脉冲计量点位，或第三方电表接入
 *   2. 后端按 站点 × 设备 × 时间粒度 提供用电量聚合接口
 *   3. 导出接口（或前端基于聚合结果生成 CSV）
 */
const EnergyReport: React.FC = () => {
  const [devices, setDevices] = useState<Device[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [siteId, setSiteId] = useState<number | 'all'>('all');
  const [deviceId, setDeviceId] = useState<string | 'all'>('all');
  // 固定展示近 7 天占位值；控件已禁用，接入数据源后再改为可交互
  const [range] = useState<[Dayjs, Dayjs]>([dayjs().subtract(7, 'day'), dayjs()]);

  useEffect(() => {
    deviceApi.list().then((r) => setDevices(r.data ?? [])).catch(() => setDevices([]));
    siteApi.list().then((r) => setSites(r.data ?? [])).catch(() => setSites([]));
  }, []);

  const scopedDevices = useMemo(() => {
    let list = devices;
    if (siteId !== 'all') list = list.filter((d) => d.site_id === siteId);
    if (deviceId !== 'all') list = list.filter((d) => d.id === deviceId);
    return list;
  }, [devices, siteId, deviceId]);

  const deviceOptions = useMemo(() => {
    const list = siteId === 'all' ? devices : devices.filter((d) => d.site_id === siteId);
    return list.map((d) => ({ value: d.id, label: d.name ? `${d.name}（${d.id}）` : d.id }));
  }, [devices, siteId]);

  const columns = [
    {
      title: '设备ID',
      dataIndex: 'id',
      key: 'id',
      width: 170,
      render: (v: string) => <span style={{ fontFamily: 'var(--font-mono)' }}>{v}</span>,
    },
    { title: '设备名称', dataIndex: 'name', key: 'name', width: 160, render: (v: string | null) => v || '—' },
    {
      title: '站点',
      key: 'site',
      width: 150,
      render: (_: any, r: Device) => sites.find((s) => s.id === r.site_id)?.name || '未分配',
    },
    {
      title: '用电量（kWh）',
      key: 'energy',
      width: 140,
      render: () => <span style={{ color: 'var(--text-disabled)' }}>—</span>,
    },
    {
      title: '数据状态',
      key: 'status',
      width: 120,
      render: () => <Tag>无数据源</Tag>,
    },
  ];

  return (
    <PageContainer
      title="用电报表"
      actions={
        <Select
          value="csv"
          disabled
          style={{ width: 110 }}
          options={[{ value: 'csv', label: '导出 CSV' }]}
        />
      }
      filters={
        <>
          <Select
            value={siteId}
            onChange={(v) => { setSiteId(v); setDeviceId('all'); }}
            style={{ width: 170 }}
            options={[
              { value: 'all', label: '全部站点' },
              ...sites.map((s) => ({ value: s.id, label: s.name })),
            ]}
          />
          <Select
            value={deviceId}
            onChange={setDeviceId}
            style={{ width: 210 }}
            showSearch
            optionFilterProp="label"
            options={[{ value: 'all', label: '全部设备' }, ...deviceOptions]}
          />
          {/* 电量数据源接入前，时间范围无法参与任何统计。
              按审查要求：不保留"看似生效"的假交互 —— 直接禁用并说明原因。 */}
          <Tooltip title="电量数据源接入后，时间范围筛选才会生效">
            <span>
              <DatePicker.RangePicker
                value={range}
                disabled
                allowClear={false}
                placeholder={['开始日期', '结束日期']}
                style={{ width: 260 }}
              />
            </span>
          </Tooltip>
        </>
      }
    >
      <Alert
        type="warning"
        showIcon
        style={{ marginBottom: 16 }}
        message="平台尚未采集电量数据，本页暂无法统计用电量。"
        description="设备上报点位中不含电能累计值（kWh）或脉冲计量点；后端也暂无用电量聚合接口。筛选与表格结构已就绪，数据源接入后即可展示。"
      />

      <ReportStatRow>
        <ReportStat label="总用电量" value={null} unit="kWh" hint="待接入电量数据源" />
        <ReportStat label="日均用电量" value={null} unit="kWh" hint="待接入电量数据源" />
        <ReportStat label="参与统计设备" value={scopedDevices.length} unit="台" hint="当前筛选范围" />
        <ReportStat label="统计粒度" value="按天" hint="时间范围筛选待电量数据源接入" />
      </ReportStatRow>

      {/* 无数据源：只渲染空状态，图表区不画任何坐标轴或假曲线 */}
      <ReportChartCard
        title="用电趋势"
        meta="按天 · 单位：kWh"
        empty
        emptyText="暂无电量数据"
        height={260}
      />

      <div style={{ marginTop: 16 }}>
        <ReportTableCard title="用电明细" meta={`共 ${scopedDevices.length} 台设备`}>
          <Table
            columns={columns}
            dataSource={scopedDevices}
            rowKey="id"
            size="small"
            pagination={{ pageSize: 10, showSizeChanger: true, showTotal: (t) => `共 ${t} 台` }}
            locale={{
              emptyText: (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="当前筛选范围内没有设备"
                />
              ),
            }}
          />
        </ReportTableCard>
      </div>
    </PageContainer>
  );
};

export default EnergyReport;
