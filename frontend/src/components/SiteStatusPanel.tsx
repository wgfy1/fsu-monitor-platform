import React from 'react';
import { CheckCircleOutlined, ExclamationCircleOutlined, CloseCircleOutlined } from '@ant-design/icons';

/**
 * 首页「站点状态」卡片
 *
 * 正常 / 告警 / 离线 三个统计块横向等宽排列，每块 = 图标 + 数量 + 名称。
 *
 * 数据口径（**完全沿用优化前**，不做任何重新定义）：
 *   - 计数来自 /api/sites 返回的每个站点的 `status` 字段，
 *     该字段由后端 SiteService.computeStatus 计算：
 *       无关联设备 → unassigned；有未解决告警 → alarm；
 *       设备全部离线 → offline；其余 → normal
 *   - 前端只做 filter().length 计数，与优化前逐字一致；
 *     不用设备在线数推算站点状态，也不把设备离线等同于站点告警。
 *   - 后端还存在第四种状态 unassigned（无关联设备的站点）。
 *     按需求本次**不展示**，因此三块之和可能小于站点总数。
 *
 * 只负责展示，不读接口、不判断站点状态。
 */

export type SiteStatusKey = 'normal' | 'alarm' | 'offline';

interface StatusMeta {
  key: SiteStatusKey;
  label: string;
  /** 与 global.css 的状态语义色同源（--state-online-fg / --state-alarm-fg / --state-error-fg） */
  color: string;
  icon: React.ReactNode;
}

/** 配色与地图图例、状态标签保持一致：正常绿 / 告警橙 / 离线红。
 *  注意地图 Marker 里 alarm 用的是红、offline 用灰，但那是「地图打点」的既有取色；
 *  本卡片按需求采用 告警橙 / 离线红，与「状态标签」语义色体系一致。 */
const STATUS_META: StatusMeta[] = [
  { key: 'normal', label: '正常站点', color: 'var(--state-online-fg)', icon: <CheckCircleOutlined /> },
  { key: 'alarm', label: '告警站点', color: 'var(--state-alarm-fg)', icon: <ExclamationCircleOutlined /> },
  { key: 'offline', label: '离线站点', color: 'var(--state-error-fg)', icon: <CloseCircleOutlined /> },
];

export interface SiteStatusPanelProps {
  normal: number;
  alarm: number;
  offline: number;
}

const SiteStatusPanel: React.FC<SiteStatusPanelProps> = ({ normal, alarm, offline }) => {
  const counts: Record<SiteStatusKey, number> = { normal, alarm, offline };

  return (
    <ul className="site-panel">
      {STATUS_META.map((s) => {
        const count = counts[s.key];
        return (
          <li key={s.key} className="site-panel__block">
            <span className="site-panel__icon" style={{ color: s.color }}>
              {s.icon}
            </span>
            <span className="site-panel__value" style={{ color: s.color }}>
              {count}
            </span>
            <span className="site-panel__label">{s.label}</span>
          </li>
        );
      })}
    </ul>
  );
};

export default SiteStatusPanel;
