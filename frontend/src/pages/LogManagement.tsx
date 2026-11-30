import React, { useCallback, useEffect, useState } from 'react';
import { Table, Button, Input, DatePicker, Empty, message } from 'antd';
import { SearchOutlined, ReloadOutlined } from '@ant-design/icons';
import { Navigate } from 'react-router-dom';
import dayjs, { Dayjs } from 'dayjs';
import PageContainer from '../components/PageContainer';
import { getStoredUser } from '../auth';
import { logApi } from '../services/api';
import { OperationLog } from '../types';

/**
 * 日志管理（仅平台管理员）
 *
 * 数据来源：GET /api/logs（后端 requirePlatformAdmin）。
 * 当前后端只记录**用户登录成功**一类事件，因此本页只展示这一类，
 * 不保留没有实际数据支撑的「日志类型」筛选。
 *
 * 筛选区、分页与现有列表页保持一致；空数据时使用统一空状态。
 * 日志为只读：页面不提供任何编辑/删除入口（后端也没有对应接口）。
 */
const LogManagement: React.FC = () => {
  const me = getStoredUser();
  const isPlatformOperator = me?.role === 'admin' && !me?.tenant_id;

  const [logs, setLogs] = useState<OperationLog[]>([]);
  const [loading, setLoading] = useState(false);
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20, total: 0 });

  // 草稿条件（用户正在编辑，尚未点查询）
  const [username, setUsername] = useState('');
  const [range, setRange] = useState<[Dayjs, Dayjs] | null>(null);
  // 已生效条件：实际用于请求
  const [applied, setApplied] = useState<{ username?: string; startTime?: number; endTime?: number }>({});

  const load = useCallback(async (page = 1, pageSize = 20, cond = applied) => {
    setLoading(true);
    try {
      const res = await logApi.list({
        username: cond.username || undefined,
        startTime: cond.startTime,
        endTime: cond.endTime,
        page,
        pageSize,
      });
      if (res.data) {
        setLogs(res.data.items ?? []);
        setPagination({ current: page, pageSize, total: res.data.total ?? 0 });
      }
    } catch (error: any) {
      message.error(error.message || '加载操作日志失败');
    } finally {
      setLoading(false);
    }
  }, [applied]);

  // 仅平台管理员可访问（防直输 URL，与后端 requirePlatformAdmin 同口径）
  const allowed = isPlatformOperator;

  useEffect(() => {
    if (!allowed) return;
    load(1, pagination.pageSize, {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowed]);

  if (!allowed) {
    return <Navigate to="/" replace />;
  }

  const handleSearch = () => {
    const cond = {
      username: username.trim() || undefined,
      startTime: range ? range[0].startOf('second').unix() : undefined,
      endTime: range ? range[1].endOf('second').unix() : undefined,
    };
    setApplied(cond);
    load(1, pagination.pageSize, cond);
  };

  const handleReset = () => {
    setUsername('');
    setRange(null);
    setApplied({});
    load(1, pagination.pageSize, {});
  };

  const columns = [
    {
      title: '用户名',
      dataIndex: 'username',
      key: 'username',
      width: 160,
    },
    {
      title: '操作类型',
      dataIndex: 'event_type',
      key: 'event_type',
      width: 120,
      render: (t: string) => (t === 'login_success' ? '用户登录' : t),
    },
    {
      title: '操作描述',
      dataIndex: 'description',
      key: 'description',
      ellipsis: true,
    },
    {
      title: '登录 IP',
      dataIndex: 'ip_address',
      key: 'ip_address',
      width: 160,
      render: (ip: string | null) => (
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 13 }}>
          {ip || '—'}
        </span>
      ),
    },
    {
      title: '登录时间',
      dataIndex: 'created_at',
      key: 'created_at',
      width: 180,
      render: (ts: number) => (
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 13 }}>
          {ts ? dayjs(ts * 1000).format('YYYY-MM-DD HH:mm:ss') : '—'}
        </span>
      ),
    },
  ];

  return (
    <PageContainer
      title="日志管理"
      actions={
        <Button icon={<ReloadOutlined />} onClick={() => load(pagination.current, pagination.pageSize, applied)} loading={loading}>
          刷新
        </Button>
      }
      filters={
        <>
          <Input
            placeholder="用户名"
            prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            onPressEnter={handleSearch}
            style={{ width: 200 }}
            allowClear
          />
          <DatePicker.RangePicker
            showTime={{ format: 'HH:mm:ss' }}
            format="YYYY-MM-DD HH:mm:ss"
            value={range}
            onChange={(v) => setRange(v as [Dayjs, Dayjs] | null)}
            placeholder={['开始时间', '结束时间']}
            style={{ width: 360 }}
            presets={[
              { label: '今天', value: [dayjs().startOf('day'), dayjs()] },
              { label: '近7天', value: [dayjs().subtract(7, 'day'), dayjs()] },
              { label: '近30天', value: [dayjs().subtract(30, 'day'), dayjs()] },
            ]}
          />
          <Button type="primary" onClick={handleSearch} loading={loading}>查询</Button>
          <Button onClick={handleReset}>重置</Button>
        </>
      }
    >
      <Table
        columns={columns}
        dataSource={logs}
        rowKey="id"
        loading={loading}
        scroll={{ x: 900 }}
        locale={{
          emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无登录记录" />,
        }}
        pagination={{
          current: pagination.current,
          pageSize: pagination.pageSize,
          total: pagination.total,
          showSizeChanger: true,
          pageSizeOptions: ['20', '50', '100'],
          showTotal: (total, r) => `第 ${r[0]}-${r[1]} 条 / 共 ${total} 条`,
          onChange: (page, pageSize) => load(page, pageSize, applied),
        }}
      />
    </PageContainer>
  );
};

export default LogManagement;
