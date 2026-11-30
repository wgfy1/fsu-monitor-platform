import React, { useState } from 'react';
import { DatePicker, Segmented, Space } from 'antd';
import dayjs, { Dayjs } from 'dayjs';
import PageContainer from '../../components/PageContainer';
import { ReportStat, ReportStatRow, ReportChartCard } from '../../components/reports/ReportKit';

/**
 * 用电趋势（统计分析 → 用电趋势）
 *
 * ⚠ 平台当前没有 kWh 数据源，本页只搭建结构：
 * 指标显示「—」、趋势图显示空状态，**不生成任何模拟电量/同比/环比数据**。
 * 时间范围与粒度切换保留交互（属于框架的一部分），但不会产生任何统计结果。
 */
const EnergyTrend: React.FC = () => {
  const [granularity, setGranularity] = useState<'day' | 'month'>('day');
  const [range] = useState<[Dayjs, Dayjs]>([dayjs().subtract(30, 'day'), dayjs()]);

  return (
    <PageContainer title="用电趋势">
      <Space wrap style={{ marginBottom: 16 }}>
        <Segmented
          value={granularity}
          onChange={(v) => setGranularity(v as 'day' | 'month')}
          options={[
            { value: 'day', label: '日趋势' },
            { value: 'month', label: '月趋势' },
          ]}
        />
        {/* 电量数据源接入前，时间范围不参与任何计算，禁用避免假交互 */}
        <DatePicker.RangePicker
          value={range}
          disabled
          allowClear={false}
          style={{ width: 260 }}
          placeholder={['开始日期', '结束日期']}
        />
      </Space>

      <ReportStatRow>
        <ReportStat label="区间用电量" value={null} unit="kWh" hint="待接入电量数据源" />
        <ReportStat label="同期变化" value={null} hint="待接入电量数据源" />
        <ReportStat label="统计粒度" value={granularity === 'day' ? '按天' : '按月'} hint="当前选择" />
        <ReportStat label="数据来源" value="—" hint="平台尚未采集 kWh" />
      </ReportStatRow>

      <ReportChartCard
        title={granularity === 'day' ? '日用电趋势' : '月用电趋势'}
        meta={granularity === 'day' ? '按天 · 单位：kWh' : '按月 · 单位：kWh'}
        empty
        emptyText="暂无电量数据"
        height={320}
      />
    </PageContainer>
  );
};

export default EnergyTrend;
