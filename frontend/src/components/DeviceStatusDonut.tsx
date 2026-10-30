import React, { useMemo } from 'react';
import { Empty } from 'antd';
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from 'recharts';
import { DeviceStatusStats, formatOnlineRate } from '../utils/deviceStats';

/**
 * 设备状态环形图（首页「设备状态」卡片）
 *
 * 只负责**展示**：入参是已经算好的统计结果，组件内部不读接口、不判断设备状态。
 * 统计口径见 utils/deviceStats.ts（沿用平台既有 online / offline 定义）。
 *
 * 配色沿用 global.css 的状态语义色（与列表页状态标签同源），不引入新色板：
 *   在线 → --state-online-fg (#389e0d)
 *   离线 → --state-error-fg  (#cf1322)
 *
 * 交互：扇区悬停显示「状态 / 数量 / 占比」。
 * 点击跳转未实现 —— 设备管理页不支持按状态筛选的 URL 参数（前端无 useSearchParams，
 * 后端 /api/devices 只接受 siteId），按需求约定本次不为此改动业务接口。
 */

export interface DeviceStatusDonutProps {
  stats: DeviceStatusStats;
  /** 加载中：保持卡片高度稳定，不因数据未到而跳动 */
  loading?: boolean;
}

/** 与 global.css 的 --state-online-fg / --state-error-fg 同值（Recharts 需要具体色值） */
const COLOR_ONLINE = '#389e0d';
const COLOR_OFFLINE = '#cf1322';

/** 圆环几何：用**百分比**半径，随容器尺寸等比缩放（SVG 绝对像素在卡片变高时会显得过小）。
 *  外径 84% / 内径 54% → 环厚约为半径的 36%，视觉上不过细也不过粗。 */
const OUTER_RADIUS = '84%';
const INNER_RADIUS = '54%';

interface Slice {
  key: 'online' | 'offline';
  name: string;
  value: number;
  color: string;
}

/** 悬停提示：状态名 + 数量 + 占比 */
const DonutTooltip: React.FC<any> = ({ active, payload, total }) => {
  if (!active || !payload?.length) return null;
  const item = payload[0].payload as Slice;
  const pct = total > 0 ? Math.round((item.value / total) * 1000) / 10 : 0;
  return (
    <div className="device-donut__tip">
      <span className="device-donut__tip-dot" style={{ background: item.color }} />
      <span className="device-donut__tip-name">{item.name}</span>
      <span className="device-donut__tip-value" style={{ color: item.color }}>
        {item.value} 台
      </span>
      <span className="device-donut__tip-pct">{pct}%</span>
    </div>
  );
};

const DeviceStatusDonut: React.FC<DeviceStatusDonutProps> = ({ stats, loading }) => {
  const { total, online, offline, onlineRate } = stats;

  // 只把数量 > 0 的状态放进图里：0 值扇区没有可见面积，
  // 保留它只会让图例多出一条无意义的线（数量本身在右侧照常显示）。
  const slices = useMemo<Slice[]>(() => {
    const all: Slice[] = [
      { key: 'online', name: '在线', value: online, color: COLOR_ONLINE },
      { key: 'offline', name: '离线', value: offline, color: COLOR_OFFLINE },
    ];
    return all.filter((s) => s.value > 0);
  }, [online, offline]);

  if (total === 0) {
    // 空状态：不画图，也不出现 NaN / Infinity（在线率此时为 null）
    return (
      <div className="device-donut device-donut--empty">
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无设备" />
      </div>
    );
  }

  return (
    <div className="device-donut">
      {/* 左：环形图 + 圆心总数 */}
      <div className="device-donut__chart">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie
              data={slices}
              dataKey="value"
              nameKey="name"
              cx="50%"
              cy="50%"
              innerRadius={INNER_RADIUS}
              outerRadius={OUTER_RADIUS}
              startAngle={90}
              endAngle={-270}
              /* 在线段从左上方起画，扇区之间的细缝用卡片底色（白）分隔 */
              paddingAngle={slices.length > 1 ? 2 : 0}
              stroke="#fff"
              strokeWidth={2}
              isAnimationActive={!loading}
            >
              {slices.map((s) => (
                <Cell key={s.key} fill={s.color} />
              ))}
            </Pie>
            <Tooltip
              content={<DonutTooltip total={total} />}
              /* 悬停时不高亮成半透明灰，保持扇区本色 */
              cursor={false}
              /* 偏移量放大到 20px，让提示离开圆心区域，不压住总数文字 */
              offset={20}
            />
          </PieChart>
        </ResponsiveContainer>

        {/* 圆心文字：总数 + 说明。用绝对定位压在圆环内，不参与图表布局 */}
        <div className="device-donut__center" aria-hidden="true">
          <span className="device-donut__center-value">{total}</span>
          <span className="device-donut__center-label">设备总数</span>
        </div>
      </div>

      {/* 右：在线 / 离线 / 在线率 */}
      <ul className="device-donut__legend">
        <li className="device-donut__legend-item">
          <span className="device-donut__legend-dot" style={{ background: COLOR_ONLINE }} />
          <span className="device-donut__legend-label">在线</span>
          <span className="device-donut__legend-value" style={{ color: COLOR_ONLINE }}>{online}</span>
        </li>
        <li className="device-donut__legend-item">
          <span className="device-donut__legend-dot" style={{ background: COLOR_OFFLINE }} />
          <span className="device-donut__legend-label">离线</span>
          <span className="device-donut__legend-value" style={{ color: COLOR_OFFLINE }}>{offline}</span>
        </li>
        <li className="device-donut__legend-item device-donut__legend-item--rate">
          <span className="device-donut__legend-dot" />
          <span className="device-donut__legend-label">在线率</span>
          <span className="device-donut__legend-value device-donut__legend-value--rate">
            {formatOnlineRate(onlineRate)}
          </span>
        </li>
      </ul>
    </div>
  );
};

export default DeviceStatusDonut;
