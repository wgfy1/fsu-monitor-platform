import React, { useCallback, useEffect, useState } from 'react';
import { Card, Space, Select, Button, Table, Tag, Tooltip } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { notifyApi } from '../services/api';
import { AlarmPushLog, NotifyChannel } from '../types';
import { formatTimestamp } from '../utils/date';

/**
 * 推送记录面板（短信 / 钉钉两个页面共用）
 *
 * 数据源：GET /api/notify/logs（现有接口），底层是 **alarm_push_logs** 表。
 * 按 channel 在**服务端返回结果里**过滤 —— 后端 listLogs 没有 channel 入参，
 * 但会按租户隔离返回记录，这里只做展示层筛选，不改接口、不改表。
 *
 * 租户隔离：由后端 resolveScope 强制（租户账号只能拿到自己的记录），
 * 本组件只负责传 tenantId / all 参数，不做任何越权判断。
 */

const CHANNEL_LABEL: Record<NotifyChannel, string> = {
  dingtalk: '钉钉',
  sms: '短信',
};

const CHANNEL_COLOR: Record<NotifyChannel, string> = {
  dingtalk: 'blue',
  sms: 'gold',
};

const STATUS_LABEL: Record<AlarmPushLog['status'], { text: string; color: string }> = {
  success: { text: '成功', color: 'green' },
  failed: { text: '失败', color: 'red' },
  skipped: { text: '跳过', color: 'default' },
};

export interface PushLogsPanelProps {
  /** 只展示该渠道的记录 */
  channel: NotifyChannel;
  /** 当前管理的租户（平台管理员可切换；租户账号恒为自身） */
  tenantId?: string | null;
  /** 平台管理员「查看全部租户」 */
  allTenants?: boolean;
}

const PushLogsPanel: React.FC<PushLogsPanelProps> = ({ channel, tenantId, allTenants }) => {
  const [logs, setLogs] = useState<AlarmPushLog[]>([]);
  const [loading, setLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState<string | undefined>(undefined);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      // 多取一些再在前端按渠道过滤：后端没有 channel 入参，
      // 取 200 条足以覆盖两个渠道混排的情况（列表本身也按 id 倒序）。
      const res = await notifyApi.listLogs({ limit: 200, tenantId, all: allTenants });
      const all = res.data || [];
      setLogs(all.filter((l) => l.channel === channel));
    } catch {
      /* 加载失败不阻断页面，保留上次结果 */
    } finally {
      setLoading(false);
    }
  }, [channel, tenantId, allTenants]);

  useEffect(() => { load(); }, [load]);

  const filtered = statusFilter
    ? logs.filter((l) => l.status === statusFilter)
    : logs;

  return (
    <Card
      className="push-logs-card"
      title="推送记录"
      extra={
        <Space>
          <Select
            placeholder="推送状态"
            style={{ width: 120 }}
            allowClear
            value={statusFilter}
            onChange={setStatusFilter}
            options={[
              { value: 'success', label: '成功' },
              { value: 'failed', label: '失败' },
              { value: 'skipped', label: '跳过' },
            ]}
          />
          <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
            刷新
          </Button>
        </Space>
      }
    >
      <Table
        columns={[
          {
            title: '推送时间',
            dataIndex: 'created_at',
            key: 'created_at',
            width: 170,
            render: (ts: number) => (
              <span style={{ fontSize: 13, color: '#999', fontFamily: 'var(--font-mono)' }}>
                {formatTimestamp(ts)}
              </span>
            ),
          },
          {
            title: '告警设备',
            dataIndex: 'device_id',
            key: 'device_id',
            width: 160,
            ellipsis: true,
            render: (id: string | null) => id ? <span className="cell-mono">{id}</span> : '-',
          },
          {
            title: '告警内容',
            dataIndex: 'message',
            key: 'message',
            ellipsis: true,
            render: (msg: string | null) => msg || '-',
          },
          {
            title: '推送渠道',
            dataIndex: 'channel',
            key: 'channel',
            width: 90,
            render: (c: NotifyChannel) => <Tag color={CHANNEL_COLOR[c]}>{CHANNEL_LABEL[c]}</Tag>,
          },
          {
            title: '接收目标',
            dataIndex: 'target',
            key: 'target',
            width: 200,
            ellipsis: true,
            render: (t: string | null) => t || '-',
          },
          {
            title: '推送状态',
            dataIndex: 'status',
            key: 'status',
            width: 90,
            render: (s: AlarmPushLog['status']) => (
              <Tag color={STATUS_LABEL[s].color}>{STATUS_LABEL[s].text}</Tag>
            ),
          },
          {
            title: '失败原因',
            dataIndex: 'detail',
            key: 'detail',
            width: 200,
            ellipsis: true,
            render: (d: string | null) =>
              d ? <Tooltip title={d} placement="topLeft"><span>{d}</span></Tooltip> : '-',
          },
        ]}
        dataSource={filtered}
        rowKey="id"
        size="small"
        pagination={{ pageSize: 10, showSizeChanger: false, hideOnSinglePage: true }}
        locale={{ emptyText: '暂无推送记录' }}
      />
    </Card>
  );
};

export default PushLogsPanel;
