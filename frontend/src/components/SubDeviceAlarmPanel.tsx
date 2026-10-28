import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Card, Modal, Space, Table, Tag, message } from 'antd';
import { CheckCircleOutlined } from '@ant-design/icons';
import { Alarm, RemoteMeterOption } from '../types';
import { alarmApi } from '../services/api';
import { formatTimestamp } from '../utils/date';
import { NoData } from '../utils/format';

/**
 * 告警详情 Tab
 *
 * 复用现有告警 API（GET /api/alarms），按 deviceId + devId 服务端精确过滤：
 *   - devId 在 SQL 上等价于 `a.type = ?`（厂家 devId 原文）；
 *   - 租户隔离、通信状态历史行排除等规则全部由后端既有逻辑负责，前端不重复实现。
 *
 * 展示口径与告警中心一致：级别直接用厂家原始 alarm_level（1~5），
 * 平台不做 critical/warning 映射，也不新增“确认/处理中”等不存在的状态。
 */

const PAGE_SIZE = 10;

interface Props {
  deviceId: string;
  devId: string;
  /** 用于把告警的 value（meterId）显示成字典里的测点中文名；查不到时回退 meterId 原文 */
  meterOptions: RemoteMeterOption[];
}

const SubDeviceAlarmPanel: React.FC<Props> = ({ deviceId, devId, meterOptions }) => {
  const [items, setItems] = useState<Alarm[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const reqSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    try {
      const res = await alarmApi.list({
        deviceId,
        devId,
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
      });
      if (seq !== reqSeqRef.current) return; // 过期响应丢弃
      if (res.data) {
        setItems(res.data.items ?? []);
        setTotal(res.data.total ?? 0);
      }
    } catch (error: any) {
      if (seq !== reqSeqRef.current) return;
      message.error(error.message || '加载告警详情失败');
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [deviceId, devId, page]);

  useEffect(() => {
    load();
  }, [load]);

  /** 切换子设备时回到第 1 页（组件本身也按 devId 重建，这里做双保险） */
  useEffect(() => {
    setPage(1);
  }, [deviceId, devId]);

  const handleResolve = (alarm: Alarm) => {
    Modal.confirm({
      title: '确认解决告警',
      content: '确定要将该告警标记为已解决吗？',
      okText: '确定',
      cancelText: '取消',
      onOk: async () => {
        try {
          await alarmApi.resolve(alarm.id);
          message.success('告警已解决');
          await load();
        } catch (error: any) {
          message.error(error.message || '解决告警失败');
        }
      },
    });
  };

  const meterNameOf = (meterId: string | null): string | null => {
    if (!meterId) return null;
    return (
      meterOptions.find((o) => o.devId === devId && o.meterId === meterId)?.meterName ?? null
    );
  };

  const columns = [
    {
      title: '级别',
      dataIndex: 'alarm_level',
      key: 'alarm_level',
      width: 100,
      render: (level: number | null | undefined) =>
        level == null ? (
          <span style={{ color: '#999' }}>未定级</span>
        ) : (
          <Tag color="geekblue">{`级别 ${level}`}</Tag>
        ),
    },
    {
      title: '告警信息',
      dataIndex: 'message',
      key: 'message',
      ellipsis: true,
      render: (msg: string) => (msg || '').replace(/\s*\(等级\d+\)\s*$/, ''),
    },
    {
      title: '关联监测点',
      dataIndex: 'value',
      key: 'value',
      width: 210,
      render: (meterId: string | null) => {
        if (!meterId) return <NoData />;
        const name = meterNameOf(meterId);
        return name ? (
          <span>{name}（<span className="cell-mono">{meterId}</span>）</span>
        ) : (
          <span className="cell-mono">{meterId}</span>
        );
      },
    },
    {
      title: '发生时间',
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
      title: '状态',
      dataIndex: 'resolved',
      key: 'resolved',
      width: 90,
      render: (resolved: number) => (
        <Tag color={resolved ? 'green' : 'red'}>{resolved ? '已解决' : '未解决'}</Tag>
      ),
    },
    {
      title: '恢复时间',
      dataIndex: 'resolved_at',
      key: 'resolved_at',
      width: 170,
      render: (ts: number | null) =>
        ts != null ? (
          <span style={{ fontSize: 13, color: '#999', fontFamily: 'var(--font-mono)' }}>
            {formatTimestamp(ts)}
          </span>
        ) : (
          <NoData />
        ),
    },
    {
      title: '操作',
      key: 'action',
      width: 100,
      render: (_: any, record: Alarm) => (
        <Button
          type="link"
          size="small"
          icon={<CheckCircleOutlined />}
          disabled={record.resolved === 1}
          onClick={() => handleResolve(record)}
        >
          解决
        </Button>
      ),
    },
  ];

  return (
    <Card size="small" title="告警详情">
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Table
          columns={columns}
          dataSource={items}
          rowKey="id"
          size="small"
          loading={loading}
          scroll={{ x: 900 }}
          rowClassName={(record) => (record.resolved ? '' : 'alarm-unresolved')}
          pagination={{
            current: page,
            pageSize: PAGE_SIZE,
            total,
            showSizeChanger: false,
            showTotal: (t) => `共 ${t} 条告警`,
            onChange: (p) => setPage(p),
          }}
          locale={{ emptyText: '该子设备暂无告警记录' }}
        />
      </Space>
      <style>{`
        .alarm-unresolved { background-color: #fff2f0; }
      `}</style>
    </Card>
  );
};

export default SubDeviceAlarmPanel;
