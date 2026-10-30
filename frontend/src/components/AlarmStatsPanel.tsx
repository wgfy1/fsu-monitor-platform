import React, { useMemo } from 'react';
import { AlertOutlined } from '@ant-design/icons';
import { Bar, BarChart, Cell, LabelList, ResponsiveContainer, XAxis, YAxis } from 'recharts';

/**
 * 首页「告警统计」卡片
 *
 * 上下两层：
 *   上：未解决告警总数（视觉重点，配告警图标）
 *   下：厂家原始 alarmLevel 1~5 的**横向柱状图**，每个等级一行
 *       （左侧等级名 / 中间柱条 / 右侧数量）
 *
 * 数据口径（**完全沿用优化前**，不做任何重新定义）：
 *   - 未解决总数 = /api/alarms/stats 的 `unresolved`
 *   - 各级数量   = 同一接口的 `byLevel[level]`（厂家协议 4.4 的原始级别）
 *   - 接口同时返回 `withoutLevel`（未解决但没有 alarm_level 的历史告警），
 *     按既定口径不展示；因此级别 1~5 之和可能小于未解决总数。
 *
 * 只负责展示，不读接口、不判断告警级别。
 */

/** 等级配色：1 红 → 5 蓝，越靠前越紧急。
 *  项目此前没有等级配色规范（告警中心对所有级别统一用 geekblue 标签），
 *  这里是该规范的第一处定义，取色兼顾白底可读性与色相区分度。 */
export const ALARM_LEVEL_COLORS: Record<string, string> = {
  '1': '#cf1322', // 红
  '2': '#d4380d', // 橙红
  '3': '#d46b08', // 橙
  '4': '#ad8b00', // 黄
  '5': '#0958d9', // 蓝
};

/** 厂家协议定义的级别取值范围；超出范围的值接口也会返回，但首页不展示（与优化前一致） */
const LEVELS = ['1', '2', '3', '4', '5'] as const;

/**
 * 柱长留白系数：柱子的取值域是 [0, max × 1.3]，
 * 多出的 30% 用来放柱子右侧的数量文字，避免最大值那根柱子把数字顶出图外。
 * 五根柱子共用同一比例尺，相对长度仍以最大值那一根为基准。
 */
const DOMAIN_HEADROOM = 1.3;

interface LevelDatum {
  level: string;
  name: string;
  value: number;
  color: string;
}

export interface AlarmStatsPanelProps {
  /** 未解决告警总数 */
  unresolved: number;
  /** 未解决告警按厂家原始 alarmLevel 的分布 */
  byLevel: Record<string, number>;
}

/**
 * 柱子右侧的数量文字
 *
 * 用 LabelList 的自定义 content 而不是 position="right"：
 * 后者在柱子长度为 0（全部等级都无告警）时不会绘制，
 * 而这里要求"数量为 0 时仍显示等级名称和 0"。
 */
const BarValueLabel: React.FC<any> = ({ x = 0, y = 0, width = 0, height = 0, value }) => (
  <text
    x={x + width + 5}
    y={y + height / 2}
    dominantBaseline="central"
    textAnchor="start"
    fontSize={12}
    fontWeight={600}
    style={{ fill: 'var(--text-body)' }}
  >
    {value}
  </text>
);

const AlarmStatsPanel: React.FC<AlarmStatsPanelProps> = ({ unresolved, byLevel }) => {
  const hasAlarm = unresolved > 0;

  const data = useMemo<LevelDatum[]>(
    () =>
      LEVELS.map((lv) => {
        // 负数在业务上不成立；防御性地夹到 0，避免出现负宽度柱子
        const raw = Number(byLevel[lv]);
        return {
          level: lv,
          name: `级别${lv}`,
          value: Number.isFinite(raw) && raw > 0 ? raw : 0,
          color: ALARM_LEVEL_COLORS[lv],
        };
      }),
    [byLevel]
  );

  /* 比例尺上限：以五级中的最大值为基准。
   * 全部为 0 时取值 1，保证 domain 是合法区间（不会出现 [0,0] 导致的除零/NaN），
   * 此时每根柱子的长度都是 0。 */
  const maxValue = data.reduce((m, d) => Math.max(m, d.value), 0);
  const domainMax = maxValue > 0 ? maxValue * DOMAIN_HEADROOM : 1;

  return (
    <div className="alarm-panel">
      {/* 上层：未解决总数 —— 用告警色强调数字，图标只做点缀，不铺大面积鲜艳背景 */}
      <div className="alarm-panel__hero">
        <span className={`alarm-panel__icon${hasAlarm ? ' alarm-panel__icon--active' : ''}`}>
          <AlertOutlined />
        </span>
        <span className={`alarm-panel__value${hasAlarm ? ' alarm-panel__value--active' : ''}`}>
          {unresolved}
        </span>
        <span className="alarm-panel__label">未解决告警</span>
      </div>

      {/* 下层：级别 1~5 横向柱状图（无坐标轴 / 网格线 / 图例） */}
      <div className="alarm-panel__chart">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={data}
            layout="vertical"
            margin={{ top: 2, right: 4, bottom: 2, left: 0 }}
            barCategoryGap="26%"
          >
            {/* 数值轴只用于计算柱长，不渲染 */}
            <XAxis type="number" domain={[0, domainMax]} hide />
            {/* 等级名放在左侧；不画轴线与刻度线 */}
            <YAxis
              type="category"
              dataKey="name"
              width={44}
              axisLine={false}
              tickLine={false}
              interval={0}
              tick={{ fontSize: 12, fill: '#8c8c8c' }}
            />
            <Bar
              dataKey="value"
              radius={[0, 3, 3, 0]}
              maxBarSize={16}
              isAnimationActive={false}
              /* 0 值时 Recharts 不绘制矩形，那一行会缺一根柱子、右侧数字也无处对齐。
                 给一个 1px 的最小宽度，让五行的柱条起点始终存在；
                 数量为 0 的语义仍由右侧数字「0」表达，柱长视觉上仍约为 0。 */
              minPointSize={1}
            >
              {data.map((d) => (
                <Cell key={d.level} fill={d.color} />
              ))}
              <LabelList dataKey="value" content={<BarValueLabel />} />
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
};

export default AlarmStatsPanel;
