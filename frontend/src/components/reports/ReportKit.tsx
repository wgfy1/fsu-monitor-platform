import React from 'react';
import { Card, Empty } from 'antd';

/**
 * 报表统计卡（三个报表页共用）
 *
 * 显示的是**已经算好的口径值**，组件本身不做任何计算、不读接口。
 * 与首页 StatCard 的区别：本组件用于报表页的「指标行」，尺寸更紧凑、等宽排列，
 * 并且支持 `hint` 传口径说明（单位 / 统计范围），而不是趋势箭头。
 */
export interface ReportStatProps {
  /** 指标名（字段名，如「设备总数」） */
  label: string;
  /** 指标值；null 表示无数据（显示「—」而不是 0，避免把"没有"读成"是零"） */
  value: number | string | null;
  /** 单位（如 台、%、条） */
  unit?: string;
  /** 口径说明（一行，如「统计当前平台设备」） */
  hint?: string;
}

/**
 * 数值格式化：整数千分位；小数保留原样
 *
 * 统一的「值 + 单位」约定（M8）：
 *   - 所有指标只传**纯数值**，单位由 `unit` prop 单独渲染；
 *   - 因此这里不拼接百分号等任何单位字符，避免"有的单位在数值里、有的在外面"。
 */
export function formatStatValue(value: number | string | null): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value !== 'number') return value;
  if (!Number.isFinite(value)) return '—';
  return Number.isInteger(value) ? value.toLocaleString('zh-CN') : String(value);
}

export const ReportStat: React.FC<ReportStatProps> = ({ label, value, unit, hint }) => (
  <Card size="small" className="report-stat">
    <div className="report-stat__label">{label}</div>
    <div className="report-stat__value">
      {formatStatValue(value)}
      {unit && value !== null && value !== undefined ? (
        <span className="report-stat__unit">{unit}</span>
      ) : null}
    </div>
    {hint && <div className="report-stat__hint">{hint}</div>}
  </Card>
);

/** 一排等宽统计卡 */
export const ReportStatRow: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="report-stat-row">{children}</div>
);

/**
 * 报表图表卡：统一标题 + 单位/口径副标 + 图表区高度 + 空状态
 *
 * 三个报表页的图表都走这一层，保证「图表的含义、单位、时间维度」始终写在卡片头，
 * 而不是散落在页面说明文字里。
 */
export interface ReportChartCardProps {
  title: string;
  /** 单位或口径（如「单位：台」「按天统计」） */
  meta?: string;
  /** 是否没有可画的数据：为 true 时渲染空状态，不渲染图表 */
  empty?: boolean;
  /** 空状态文案 */
  emptyText?: string;
  /** 图表区高度 */
  height?: number;
  extra?: React.ReactNode;
  /** `empty` 为 true 时不会渲染，可省略（避免用 {null} 占位） */
  children?: React.ReactNode;
}

export const ReportChartCard: React.FC<ReportChartCardProps> = ({
  title,
  meta,
  empty,
  emptyText = '暂无数据',
  height = 240,
  extra,
  children,
}) => (
  <Card
    size="small"
    className="report-chart-card"
    title={
      <span className="report-chart-card__title">
        {title}
        {meta && <span className="report-chart-card__meta">{meta}</span>}
      </span>
    }
    extra={extra}
  >
    {empty ? (
      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyText} style={{ margin: '24px 0' }} />
    ) : (
      <div style={{ height }}>{children}</div>
    )}
  </Card>
);

/**
 * 报表明细卡：表格类内容统一走这里（与图表卡同为 size="small" 的白卡）
 *
 * 表格在**卡片内部**纵向滚动（高度上限与表头吸顶见 global.css 的
 * `.report-detail-card` 段），而不是让整页无限变长。
 * 单独抽成组件是为了让三个报表页共用同一套明细布局。
 */
export const ReportTableCard: React.FC<{
  title: string;
  meta?: string;
  extra?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, meta, extra, children }) => (
  <Card
    size="small"
    className="report-chart-card report-detail-card"
    title={
      <span className="report-chart-card__title">
        {title}
        {meta && <span className="report-chart-card__meta">{meta}</span>}
      </span>
    }
    extra={extra}
  >
    {children}
  </Card>
);
