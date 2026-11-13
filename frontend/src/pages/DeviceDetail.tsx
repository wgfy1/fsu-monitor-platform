import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import {
  Alert, Button, Card, Col, Collapse, Descriptions, Divider, Dropdown, Form, Input,
  Modal, Row, Select, Space, Spin, Switch, Table, Tag, Tooltip, message,
} from 'antd';
import {
  ArrowLeftOutlined, ReloadOutlined, EditOutlined, PoweroffOutlined,
  CloudUploadOutlined, SyncOutlined, BellOutlined, SettingOutlined,
  PlusOutlined, DeleteOutlined,
} from '@ant-design/icons';
import { getStoredUser } from '../auth';
import {
  Alarm, Device, RemoteGetAlarmResult, RemoteMeterOption, RemoteSetDataItem,
  SubDeviceCommStatusEntry, NtpConfig,
} from '../types';
import { deviceApi } from '../services/api';
import { openCommStatusStream } from '../services/commStatusStream';
import { formatTimestamp } from '../utils/date';
import { NoData, PillTag } from '../utils/format';
import DeviceStatusTag from '../components/DeviceStatusTag';
import CommStatusTag from '../components/CommStatusTag';
import PageContainer from '../components/PageContainer';
import {
  resolveDeviceDetailBackUrl,
  pickDeviceListContext,
} from '../utils/deviceListState';
import {
  SubDeviceListItem,
  buildSubDeviceList,
  fetchAlarmOverview,
  fetchUnresolvedAlarms,
  hasUnresolvedAlarmFor,
} from '../utils/subDevice';

interface SubDeviceRow extends SubDeviceListItem {
  alarmActive: boolean;
  alarmCount: number;
}

interface AlarmOverview {
  unresolved: number;
  total: number;
  resolved: number;
}

/**
 * 网关（主设备）详情页
 *
 * 结构：
 *   1) 网关基本信息（现有字段）
 *   2) 子设备列表（名称 / 编号 / 通信状态 / 告警状态）
 *   3) 网关运维（原有远程操作与校时能力，折叠收纳，不删除）
 *
 * 子设备列表的通信状态唯一来源是厂家心跳（GET /sub-device-comm-status），
 * 告警状态沿用原规则：存在未恢复告警（resolved=0 且 alarms.type === devId）即为告警。
 */
const DeviceDetail: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  // 列表来源上下文（fromList）：从列表进来时才有。
  // 跳转子设备详情时原样透传，返回时由子设备页带回本页。
  const deviceListContext = pickDeviceListContext(location.state);

  const [loading, setLoading] = useState(false);
  const [device, setDevice] = useState<Device | null>(null);
  // 子设备通信状态（在线 / 离线 / 未知三态，后端心跳透传）
  const [commEntries, setCommEntries] = useState<SubDeviceCommStatusEntry[]>([]);
  // 当前网关的全部未恢复告警（分页取全，避免 50 条截断导致告警状态漏判）
  const [unresolvedAlarms, setUnresolvedAlarms] = useState<Alarm[]>([]);
  const [alarmOverview, setAlarmOverview] = useState<AlarmOverview | null>(null);

  const idRef = useRef(id);
  useEffect(() => { idRef.current = id; }, [id]);

  // 推送序号：HTTP 查询若在推送之后才返回，丢弃其旧快照，避免覆盖较新的状态
  const statusSeqRef = useRef(0);

  // ===== 编辑设备名称 =====
  const [editOpen, setEditOpen] = useState(false);
  const [editForm] = Form.useForm();
  const [saving, setSaving] = useState(false);

  // ===== 远程功能 =====
  const [rebooting, setRebooting] = useState(false);
  const [otaOpen, setOtaOpen] = useState(false);
  const [otaForm] = Form.useForm();
  const [otaSending, setOtaSending] = useState(false);
  const isAdmin = getStoredUser()?.role === 'admin';

  // ===== 远程查询类（4.5 实时数据 / 4.6 实时告警）=====
  const [remoteBusy, setRemoteBusy] = useState<'' | 'data' | 'alarm'>('');
  const [alarmQueryResult, setAlarmQueryResult] = useState<RemoteGetAlarmResult | null>(null);

  // ===== 远程设置（4.7 setData）=====
  const [setOpen, setSetOpen] = useState(false);
  const [setForm] = Form.useForm();
  const [setSending, setSetSending] = useState(false);
  const [meterOptions, setMeterOptions] = useState<RemoteMeterOption[]>([]);
  const [dictAvailable, setDictAvailable] = useState(false);
  const [meterOptionsLoading, setMeterOptionsLoading] = useState(false);
  const setItems = Form.useWatch('items', setForm) as Array<{ devId?: string; meterId?: string }> | undefined;

  // ===== 校时设置（协议 4.8）=====
  const [ntpConfig, setNtpConfig] = useState<NtpConfig | null>(null);
  const [ntpSaving, setNtpSaving] = useState(false);

  /** 读取校时配置；失败不打断页面 */
  const loadNtpConfig = useCallback(async () => {
    if (!id) return;
    try {
      const res = await deviceApi.ntpConfig(id);
      if (idRef.current !== id) return;
      if (res.data) setNtpConfig(res.data);
    } catch (error: any) {
      if (idRef.current !== id) return;
      console.error('加载校时配置失败:', error?.message || error);
      setNtpConfig(null);
    }
  }, [id]);

  const loadDevice = useCallback(async () => {
    if (!id) return;
    try {
      const res = await deviceApi.detail(id);
      if (idRef.current !== id) return;
      if (res.data) setDevice(res.data);
    } catch (error: any) {
      if (idRef.current !== id) return;
      message.error(error.message || '加载设备详情失败');
    }
    await loadNtpConfig();
  }, [id, loadNtpConfig]);

  /** 读取子设备通信状态（心跳三态；失败静默保持原值） */
  const loadCommStatus = useCallback(async () => {
    if (!id) return;
    const seq = statusSeqRef.current;
    try {
      const res = await deviceApi.subDeviceCommStatus(id);
      // 请求期间收到了 SSE 推送：推送更新，丢弃本次 HTTP 查询结果
      if (idRef.current !== id || statusSeqRef.current !== seq) return;
      const next = res.data?.subDevices ?? [];
      // 空列表可能是瞬态（字典/心跳尚未就绪）：保持上一份有效清单，避免列表闪烁/名称丢失
      if (next.length > 0) setCommEntries(next);
    } catch {
      /* 状态不可用不应影响页面其它数据 */
    }
  }, [id]);

  /**
   * 读取告警状态数据
   * - 未恢复告警：分页取全，用于逐个子设备判定（规则不变：resolved=0 + type=devId）
   * - 告警概况：仅取 total 计数，不拉整表
   */
  const loadAlarms = useCallback(async () => {
    if (!id) return;
    try {
      const [unresolved, overview] = await Promise.all([
        fetchUnresolvedAlarms(id),
        fetchAlarmOverview(id),
      ]);
      if (idRef.current !== id) return;
      setUnresolvedAlarms(unresolved.items);
      setAlarmOverview(overview);
    } catch {
      /* 告警加载失败不阻断网关信息展示 */
    }
  }, [id]);

  const handleRefresh = useCallback(async () => {
    setLoading(true);
    await Promise.all([loadDevice(), loadCommStatus(), loadAlarms()]);
    setLoading(false);
  }, [loadDevice, loadCommStatus, loadAlarms]);

  // 子设备通信状态实时推送（SSE）：后端仅在状态真正变化时推送，不再固定 30 秒轮询
  useEffect(() => {
    if (!id) return;

    const handle = openCommStatusStream({
      deviceId: id,
      onStatus: (payload) => {
        // 只处理当前正在查看的网关（推送客户端已过滤，这里再做一层防御）
        if (payload.deviceId !== id || idRef.current !== id) return;
        const next = payload.subDevices ?? [];
        // 空列表可能是瞬态（字典/心跳尚未就绪）：保持上一份有效清单，避免列表闪烁
        if (next.length > 0) {
          statusSeqRef.current += 1;
          setCommEntries(next);
        }
      },
      // 断线重连成功后补拉一次完整状态，兜底断线期间可能错过的事件
      onReconnect: () => {
        if (idRef.current !== id) return;
        void loadCommStatus();
      },
    });

    // 页面从后台恢复到前台：补拉一次；若连接已断则立即重连
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (idRef.current !== id) return;
      void loadCommStatus();
      handle.reconnectNow();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      // 离开页面 / 切换网关：中止连接、退订，避免残留监听
      handle.close();
    };
  }, [id, loadCommStatus]);

  // 设备 ID 变化：清空旧设备状态，避免短暂展示上一台网关的数据
  useEffect(() => {
    setDevice(null);
    setCommEntries([]);
    setUnresolvedAlarms([]);
    setAlarmOverview(null);
    handleRefresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  /** 打开编辑弹窗：仅设备名称可编辑 */
  const openEdit = () => {
    editForm.setFieldsValue({ name: device?.name || '' });
    setEditOpen(true);
  };

  const handleSaveName = async () => {
    if (!id) return;
    try {
      const values = await editForm.validateFields();
      setSaving(true);
      await deviceApi.update(id, { name: values.name?.trim() ? values.name.trim() : null });
      message.success('设备名称已保存');
      setEditOpen(false);
      await loadDevice();
    } catch (error: any) {
      if (error?.errorFields) return;
      message.error(error.message || '保存设备名称失败');
    } finally {
      setSaving(false);
    }
  };

  /** 远程重启网关（协议 4.9） */
  const doReboot = (type: number) => {
    const label = { 1: '重启系统', 2: '重启应用', 3: '重启 4G 模块', 4: '重启 VPN' }[type] || '重启';
    Modal.confirm({
      title: `确认${label}？`,
      content: '指令下发后网关将执行重启，期间该网关下的设备会短暂离线。',
      okText: '确认下发',
      okType: 'danger',
      cancelText: '取消',
      onOk: async () => {
        setRebooting(true);
        try {
          await deviceApi.reboot(id!, type);
          message.success(`${label}指令已下发`);
        } catch (error: any) {
          message.error(error.message || '重启指令下发失败');
        } finally {
          setRebooting(false);
        }
      },
    });
  };

  /** OTA 升级下发（协议 4.10） */
  const handleOta = async () => {
    if (!id) return;
    try {
      const values = await otaForm.validateFields();
      const urls = String(values.urls || '')
        .split(/[\s,，]+/)
        .map((u) => u.trim())
        .filter(Boolean);
      if (urls.length === 0) {
        message.warning('请输入固件下载地址');
        return;
      }
      if (urls.some((u) => !/^https?:\/\//i.test(u))) {
        message.error('固件地址必须是 http/https 链接');
        return;
      }
      setOtaSending(true);
      await deviceApi.ota(id, urls);
      message.success('OTA 升级指令已下发');
      setOtaOpen(false);
      otaForm.resetFields();
    } catch (error: any) {
      if (error?.errorFields) return;
      message.error(error.message || 'OTA 下发失败');
    } finally {
      setOtaSending(false);
    }
  };

  /** 刷新实时数据（协议 4.5 getData）：成功后重新读取设备详情 */
  const doRefreshData = async () => {
    if (!id || remoteBusy) return;
    setRemoteBusy('data');
    try {
      const res = await deviceApi.remoteGetData(id);
      const result = res.data;
      const devCount = result?.devices?.length ?? 0;
      const pointCount = (result?.devices ?? [])
        .reduce((n, d) => n + (d.meters?.length ?? 0), 0);
      message.success(
        `实时数据已刷新（网关 code=${result?.code ?? 0}，${devCount} 个子设备 / ${pointCount} 个点）`
      );
      if (result && !result.applied) {
        message.warning('网关已返回数据，但平台未能回写实时快照，请联系管理员查看服务日志');
      }
      if (result && result.unknownPoints?.length > 0) {
        message.warning(
          `有 ${result.unknownPoints.length} 个点不在设备点位字典中（已原样保存，未创建任何设备）`
        );
      }
      await loadDevice();
    } catch (error: any) {
      message.error(error.message || '刷新实时数据失败');
    } finally {
      setRemoteBusy('');
    }
  };

  /** 刷新实时告警（协议 4.6 getAlarm）：只查询、不落平台告警库 */
  const doRefreshAlarm = async () => {
    if (!id || remoteBusy) return;
    setRemoteBusy('alarm');
    try {
      const res = await deviceApi.remoteGetAlarm(id);
      if (res.data) setAlarmQueryResult(res.data);
    } catch (error: any) {
      message.error(error.message || '刷新实时告警失败');
    } finally {
      setRemoteBusy('');
    }
  };

  /** 打开「远程设置」弹窗：先取厂家点位字典 */
  const openSetData = async () => {
    if (!id) return;
    setForm.setFieldsValue({ items: [{ devId: undefined, meterId: undefined, value: '' }] });
    setSetOpen(true);
    setMeterOptionsLoading(true);
    try {
      const res = await deviceApi.remoteMeterOptions(id);
      setMeterOptions(res.data?.options ?? []);
      setDictAvailable(!!res.data?.dictAvailable);
    } catch (error: any) {
      setMeterOptions([]);
      setDictAvailable(false);
      message.warning(error.message || '获取点位字典失败，可手工填写 devId / meterId');
    } finally {
      setMeterOptionsLoading(false);
    }
  };

  /** 实际下发远程设置（确认框之后调用） */
  const submitSetData = async () => {
    if (!id) return;
    let values: any;
    try {
      values = await setForm.validateFields();
    } catch {
      return;
    }
    const items: RemoteSetDataItem[] = (values.items ?? []).map((it: any) => ({
      devId: String(it.devId).trim(),
      meterId: String(it.meterId).trim(),
      value: String(it.value ?? ''),
    }));

    Modal.confirm({
      title: '确定向设备下发设置命令吗？',
      content: `共 ${items.length} 项。指令下发后由网关执行，平台无法撤销。`,
      okText: '确认下发',
      okType: 'danger',
      cancelText: '取消',
      onOk: async () => {
        setSetSending(true);
        try {
          const res = await deviceApi.remoteSetData(id, items);
          const r = res.data;
          message.success(`设置指令已下发（网关 code=${r?.code ?? 0}，${r?.msg || 'success'}）`);
          setSetOpen(false);
          setForm.resetFields();
          await doRefreshData();
        } catch (error: any) {
          message.error(error.message || '设置指令下发失败');
        } finally {
          setSetSending(false);
        }
      },
    });
  };

  /** 保存校时配置（仅管理员入口可见；后端同样有 requireAdmin 校验） */
  const saveNtpConfig = async (patch: { enabled?: boolean; intervalHours?: number }) => {
    if (!id || ntpSaving) return;
    setNtpSaving(true);
    try {
      const res = await deviceApi.updateNtpConfig(id, patch);
      if (res.data) setNtpConfig(res.data);
      message.success('校时配置已保存');
    } catch (error: any) {
      message.error(error.message || '保存校时配置失败');
      await loadNtpConfig();
    } finally {
      setNtpSaving(false);
    }
  };

  if (!device) return <div style={{ textAlign: 'center', padding: 50 }}><Spin size="large" /></div>;

  const remoteDisabled = device.status !== 'online';

  /** 「远程设置」devId 下拉选项 */
  const devOptionsRaw = new Map<string, string | null>();
  for (const o of meterOptions) {
    if (!devOptionsRaw.has(o.devId)) devOptionsRaw.set(o.devId, o.devName);
  }
  const devOptions = Array.from(devOptionsRaw, ([value, label]) => ({
    value,
    label: label ? `${label}（${value}）` : value,
  }));

  const meterOptionsOf = (devId?: string) =>
    devId
      ? meterOptions
          .filter((o) => o.devId === devId)
          .map((o) => ({
            value: o.meterId,
            label: o.meterName ? `${o.meterName}（${o.meterId}）` : o.meterId,
          }))
      : [];

  const currentMeterValue = (devId?: string, meterId?: string): string => {
    if (!devId || !meterId) return '-';
    const v = device.latestMeters?.[devId]?.[meterId];
    return v === undefined || v === null || v === '' ? '-' : String(v);
  };

  // 子设备列表：通信状态来自心跳，告警状态沿用未恢复告警规则
  const subDeviceRows: SubDeviceRow[] = buildSubDeviceList(commEntries, device).map((d) => {
    const alarmCount = unresolvedAlarms.filter((a) => a.type === d.devId).length;
    return {
      ...d,
      alarmActive: hasUnresolvedAlarmFor(unresolvedAlarms, d.devId),
      alarmCount,
    };
  });

  const deviceType = device.terminalType
    || (device.protocol_type === 'vendor' ? 'FSU 网关' : device.protocol_type)
    || null;

  const unresolvedCount = alarmOverview?.unresolved ?? unresolvedAlarms.length;
  const resolvedCount = alarmOverview?.resolved ?? 0;
  const totalAlarmCount = alarmOverview?.total ?? unresolvedAlarms.length;

  /* 概览条用的子设备计数：直接对**已经构建好的** subDeviceRows 做统计，
   * 不新增接口、不改变任何状态判定 —— 通信状态仍来自心跳三态，
   * 未知状态单独计数，不并入在线或离线。 */
  const subDeviceTotal = subDeviceRows.length;
  const subDeviceOnline = subDeviceRows.filter((d) => d.status === 'online').length;
  const subDeviceOffline = subDeviceRows.filter((d) => d.status === 'offline').length;
  const subDeviceUnknown = subDeviceTotal - subDeviceOnline - subDeviceOffline;

  return (
    <>
      {/* device-detail 作用域：本页专属样式（概览条 / 42px 行高 / 档案折叠）
          全部挂在这个类下，不污染其他页面。PageContainer 不提供自定义类名，
          因此用它包一层（只加一个 class，不改变任何布局或业务行为）。 */}
      <div className="device-detail">
      <PageContainer
        title="设备详情"
        description={device.name ? `${device.name}（${device.id}）` : `设备ID：${device.id}`}
        actions={
          <Space>
            {/* 返回列表：回到本次导航携带的完整列表地址（含页码/筛选 query）；
                没有该地址（地址栏直接打开、外部链接）→ 普通列表首页。 */}
            <Button
              icon={<ArrowLeftOutlined />}
              onClick={() => navigate(resolveDeviceDetailBackUrl(location.state))}
            >
              返回列表
            </Button>
            <Button icon={<ReloadOutlined />} onClick={handleRefresh} loading={loading}>刷新</Button>
          </Space>
        }
        card={false}
      >
        {/* ====== 1. 网关概览（紧凑统计条）====== */}
        <Card className="device-detail__overview-card">
          <div className="device-overview">
            {/* 网关在线状态：沿用 device.status / activationStatus，判定规则不变 */}
            <div className="device-overview__item">
              <span className="device-overview__label">网关状态</span>
              <DeviceStatusTag
                status={device.status as 'online' | 'offline'}
                activationStatus={device.activationStatus}
              />
            </div>

            <span className="device-overview__sep" />

            <div className="device-overview__item">
              <span className="device-overview__label">子设备</span>
              <span className="device-overview__value">{subDeviceTotal}</span>
            </div>
            <div className="device-overview__item">
              <span className="device-overview__label">在线</span>
              <span className="device-overview__value device-overview__value--online">{subDeviceOnline}</span>
            </div>
            <div className="device-overview__item">
              <span className="device-overview__label">离线</span>
              <span className="device-overview__value device-overview__value--error">{subDeviceOffline}</span>
            </div>
            {/* 未知状态单独展示：既不并入在线，也不并入离线 */}
            {subDeviceUnknown > 0 && (
              <div className="device-overview__item">
                <span className="device-overview__label">未知</span>
                <span className="device-overview__value device-overview__value--idle">{subDeviceUnknown}</span>
              </div>
            )}

            <span className="device-overview__sep" />

            <div className="device-overview__item">
              <span className="device-overview__label">未解决告警</span>
              <span className="device-overview__value device-overview__value--error">{unresolvedCount}</span>
            </div>
            <div className="device-overview__item">
              <span className="device-overview__label">已解决</span>
              <span className="device-overview__value device-overview__value--online">{resolvedCount}</span>
            </div>
            <div className="device-overview__item">
              <span className="device-overview__label">告警总数</span>
              <span className="device-overview__value">{totalAlarmCount}</span>
            </div>
          </div>
        </Card>

        {/* ====== 2. 子设备列表（页面主体）====== */}
        <Card
          title="子设备列表"
          className="device-detail__subdevices"
          style={{ marginTop: 16 }}
          loading={loading && subDeviceRows.length === 0}
        >
          <Table
            className="device-detail__table"
            columns={[
              {
                // 固定宽度：宽屏下不再无限拉伸（原 1920 下该列占 1071px，内容只有 2~3 个汉字）
                title: '子设备名称',
                dataIndex: 'devName',
                key: 'devName',
                width: 220,
                ellipsis: true,
                render: (name: string | null) => name ? <span style={{ fontSize: 14 }}>{name}</span> : <NoData />,
              },
              {
                title: '子设备编号',
                dataIndex: 'devId',
                key: 'devId',
                width: 180,
                render: (devId: string) => <span className="cell-mono">{devId}</span>,
              },
              {
                title: '通信状态',
                dataIndex: 'status',
                key: 'status',
                width: 120,
                render: (status: string) => <CommStatusTag status={status} />,
              },
              {
                title: '告警状态',
                key: 'alarm',
                width: 150,
                render: (_: any, r: SubDeviceRow) => (
                  <Space size={8}>
                    <PillTag green={!r.alarmActive} text={r.alarmActive ? '告警' : '正常'} />
                    {r.alarmCount > 0 && (
                      <span style={{ fontSize: 12, color: '#999' }}>{r.alarmCount} 条</span>
                    )}
                  </Space>
                ),
              },
              {
                title: '操作',
                key: 'action',
                width: 110,
                render: (_: any, r: SubDeviceRow) => (
                  <Button
                    type="link"
                    size="small"
                    onClick={(e) => {
                      e.stopPropagation();
                      navigate(`/devices/${encodeURIComponent(device.id)}/sub/${encodeURIComponent(r.devId)}`, {
                        // 显式透传列表来源：子设备页返回本页时原样带回，
                        // 多级导航中 fromList 不会丢。
                        state: deviceListContext ?? undefined,
                      });
                    }}
                  >
                    查看详情
                  </Button>
                ),
              },
            ]}
            dataSource={subDeviceRows}
            rowKey="devId"
            size="small"
            pagination={{ pageSize: 10, showSizeChanger: false, hideOnSinglePage: true }}
            onRow={(record) => ({
              onClick: () => navigate(
                `/devices/${encodeURIComponent(device.id)}/sub/${encodeURIComponent(record.devId)}`,
                { state: deviceListContext ?? undefined }
              ),
              style: { cursor: 'pointer' },
            })}
            locale={{ emptyText: '暂未识别到子设备（厂家字典/心跳尚未上报）' }}
          />
        </Card>

        {/* ====== 3. 网关档案（原「网关基本信息」，默认折叠；字段与数据来源完全不变）====== */}
        <Card
          className="device-detail__profile"
          style={{ marginTop: 16 }}
          title="网关档案"
          extra={<Button size="small" icon={<EditOutlined />} onClick={openEdit}>编辑</Button>}
        >
          <Collapse
            ghost
            defaultActiveKey={[]}
            items={[
              {
                key: 'profile',
                label: '查看网关基本信息',
                children: (
                  <Descriptions bordered size="small" column={2}>
                    <Descriptions.Item label="设备名称">
                      {device.name ? <span style={{ fontSize: 14 }}>{device.name}</span> : <NoData />}
                    </Descriptions.Item>
                    <Descriptions.Item label="网关编号">
                      <span className="cell-mono">{device.id}</span>
                    </Descriptions.Item>
                    <Descriptions.Item label="所属站点">
                      {device.site_name
                        ? <span>{device.site_name}</span>
                        : <span style={{ color: '#999' }}>未分配</span>}
                    </Descriptions.Item>
                    <Descriptions.Item label="设备类型">
                      {deviceType ? <span>{deviceType}</span> : <NoData />}
                    </Descriptions.Item>
                    <Descriptions.Item label="在线状态">
                      <DeviceStatusTag
                        status={device.status as 'online' | 'offline'}
                        activationStatus={device.activationStatus}
                      />
                    </Descriptions.Item>
                    <Descriptions.Item label="所属租户">
                      {device.tenant_name
                        ? <Tag color="geekblue" style={{ borderRadius: 4 }}>{device.tenant_name}</Tag>
                        : <span style={{ color: '#999' }}>未分配</span>}
                    </Descriptions.Item>
                    <Descriptions.Item label="最后通信时间（心跳）">
                      {device.last_heartbeat != null
                        ? (
                          <span style={{ fontSize: 13, color: '#999', fontFamily: 'var(--font-mono)' }}>
                            {formatTimestamp(device.last_heartbeat)}
                          </span>
                        )
                        : <NoData />}
                    </Descriptions.Item>
                    <Descriptions.Item label="最后数据上报时间">
                      {device.last_seen
                        ? (
                          <span style={{ fontSize: 13, color: '#999', fontFamily: 'var(--font-mono)' }}>
                            {formatTimestamp(device.last_seen)}
                          </span>
                        )
                        : <NoData />}
                    </Descriptions.Item>
                    <Descriptions.Item label="软件版本">
                      {device.softwareVersion
                        ? <span style={{ fontSize: 13, fontFamily: 'var(--font-mono)' }}>{device.softwareVersion}</span>
                        : <NoData />}
                    </Descriptions.Item>
                    <Descriptions.Item label="ICCID">
                      {device.iccid
                        ? <span style={{ fontSize: 13, fontFamily: 'var(--font-mono)' }}>{device.iccid}</span>
                        : <NoData />}
                    </Descriptions.Item>
                  </Descriptions>
                ),
              },
            ]}
          />
        </Card>

        {/* ====== 4. 网关运维（原有远程操作 / 校时，折叠保留）====== */}
        <Card title="网关运维" style={{ marginTop: 16 }}>
          <Collapse
            ghost
            defaultActiveKey={[]}
            items={[
              {
                key: 'remote',
                label: '远程操作与校时',
                children: (
                  <>
                    <Space wrap>
                      <Button
                        icon={<SyncOutlined />}
                        loading={remoteBusy === 'data'}
                        disabled={remoteDisabled || (!!remoteBusy && remoteBusy !== 'data')}
                        onClick={doRefreshData}
                      >
                        刷新实时数据
                      </Button>
                      <Button
                        icon={<BellOutlined />}
                        loading={remoteBusy === 'alarm'}
                        disabled={remoteDisabled || (!!remoteBusy && remoteBusy !== 'alarm')}
                        onClick={doRefreshAlarm}
                      >
                        刷新实时告警
                      </Button>
                      {isAdmin && (
                        <Button
                          icon={<SettingOutlined />}
                          disabled={remoteDisabled || setSending}
                          onClick={openSetData}
                        >
                          远程设置
                        </Button>
                      )}
                      {isAdmin && (
                        <Dropdown
                          disabled={remoteDisabled}
                          menu={{
                            items: [
                              { key: '1', label: '重启系统 (sys)' },
                              { key: '2', label: '重启应用 (app)' },
                              { key: '3', label: '重启 4G 模块' },
                              { key: '4', label: '重启 VPN' },
                            ],
                            onClick: ({ key }) => doReboot(Number(key)),
                          }}
                        >
                          <Button icon={<PoweroffOutlined />} loading={rebooting} disabled={remoteDisabled}>
                            重启网关
                          </Button>
                        </Dropdown>
                      )}
                      {isAdmin && (
                        <Button
                          icon={<CloudUploadOutlined />}
                          disabled={remoteDisabled}
                          onClick={() => { otaForm.resetFields(); setOtaOpen(true); }}
                        >
                          OTA升级
                        </Button>
                      )}
                    </Space>

                    {ntpConfig && (
                      <>
                        <Divider style={{ margin: '12px 0' }} />
                        <Space wrap align="center">
                          <span>定时校时：</span>
                          <Switch
                            checked={ntpConfig.enabled}
                            loading={ntpSaving}
                            disabled={!isAdmin}
                            onChange={(v) => saveNtpConfig({ enabled: v })}
                          />
                          <span style={{ marginLeft: 12 }}>校时间隔：</span>
                          <Select
                            style={{ width: 130 }}
                            value={ntpConfig.intervalHours}
                            disabled={!isAdmin || !ntpConfig.enabled || ntpSaving}
                            onChange={(v) => saveNtpConfig({ intervalHours: v })}
                            options={ntpConfig.intervalOptions.map((h) => ({ value: h, label: `${h} 小时` }))}
                          />
                        </Space>
                      </>
                    )}

                    {!isAdmin && (
                      <div style={{ marginTop: 8, fontSize: 13, color: '#999' }}>
                        「远程设置 / 重启网关 / OTA升级」为写操作，仅管理员可执行。
                      </div>
                    )}
                  </>
                ),
              },
            ]}
          />
        </Card>

        {/* 编辑设备名称 */}
        <Modal
          title="编辑设备名称"
          open={editOpen}
          onOk={handleSaveName}
          onCancel={() => setEditOpen(false)}
          confirmLoading={saving}
          okText="保存"
          cancelText="取消"
          destroyOnClose
        >
          <Form form={editForm} layout="vertical" style={{ marginTop: 16 }}>
            <Form.Item
              name="name"
              label="设备名称"
              rules={[{ max: 128, message: '设备名称不能超过128个字符' }]}
              extra="留空表示清除名称（列表与详情显示为 “-”）"
            >
              <Input placeholder="如 台州电信-机房A网关" maxLength={128} allowClear />
            </Form.Item>
          </Form>
        </Modal>

        {/* OTA 升级下发 */}
        <Modal
          title="OTA 升级"
          open={otaOpen}
          onOk={handleOta}
          onCancel={() => setOtaOpen(false)}
          confirmLoading={otaSending}
          okText="下发升级"
          cancelText="取消"
          destroyOnClose
        >
          <Form form={otaForm} layout="vertical" style={{ marginTop: 16 }}>
            <Form.Item
              name="urls"
              label="固件下载地址"
              rules={[{ required: true, message: '请输入固件下载地址' }]}
              extra="支持单个或多个文件，每行一个；需为 http/https 链接"
            >
              <Input.TextArea rows={4} placeholder={'http://192.168.0.65:8080/ota.bin'} />
            </Form.Item>
          </Form>
        </Modal>

        {/* 远程设置（协议 4.7 setData） */}
        <Modal
          title="远程设置"
          open={setOpen}
          onOk={submitSetData}
          onCancel={() => setSetOpen(false)}
          confirmLoading={setSending}
          okText="确认下发"
          cancelText="取消"
          width={860}
          destroyOnClose
        >
          {!meterOptionsLoading && !dictAvailable && (
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 12 }}
              message="该网关还没有点位字典"
              description="网关尚未上传过 uploadDevInfo 字典，无法提供点位下拉；可手工填写 devId / meterId 后下发。"
            />
          )}
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message="网关返回成功仅代表指令已被受理"
            description="下发成功后平台会自动刷新一次实时数据以确认设备实际值，但请以设备实际状态为准。"
          />
          <Form form={setForm} layout="vertical" initialValues={{ items: [{}] }}>
            <Form.List name="items">
              {(fields, { add, remove }) => (
                <>
                  {fields.map((field, index) => {
                    const devId = setItems?.[index]?.devId;
                    const meterId = setItems?.[index]?.meterId;
                    return (
                      <Row gutter={8} key={field.key} align="top">
                        <Col span={6}>
                          <Form.Item
                            name={[field.name, 'devId']}
                            label="子设备 devId"
                            rules={[{ required: true, message: '请填写 devId' }]}
                          >
                            {dictAvailable ? (
                              <Select
                                options={devOptions}
                                placeholder="选择子设备"
                                loading={meterOptionsLoading}
                                showSearch
                                optionFilterProp="label"
                                onChange={() => setForm.setFieldValue(['items', field.name, 'meterId'], undefined)}
                              />
                            ) : (
                              <Input placeholder="如 1061001" />
                            )}
                          </Form.Item>
                        </Col>
                        <Col span={7}>
                          <Form.Item
                            name={[field.name, 'meterId']}
                            label="测点 meterId"
                            rules={[{ required: true, message: '请填写 meterId' }]}
                          >
                            {dictAvailable ? (
                              <Select
                                options={meterOptionsOf(devId)}
                                placeholder={devId ? '选择测点' : '请先选择子设备'}
                                disabled={!devId}
                                showSearch
                                optionFilterProp="label"
                              />
                            ) : (
                              <Input placeholder="如 22564441" />
                            )}
                          </Form.Item>
                        </Col>
                        <Col span={4}>
                          <Form.Item label="当前值">
                            <Input value={currentMeterValue(devId, meterId)} readOnly />
                          </Form.Item>
                        </Col>
                        <Col span={5}>
                          <Form.Item
                            name={[field.name, 'value']}
                            label="新值"
                            rules={[{ required: true, message: '请填写新值' }]}
                          >
                            <Input placeholder="按字符串下发" />
                          </Form.Item>
                        </Col>
                        <Col span={2}>
                          <Form.Item label=" ">
                            <Tooltip title="删除本条">
                              <Button
                                danger
                                icon={<DeleteOutlined />}
                                disabled={fields.length <= 1}
                                onClick={() => remove(field.name)}
                              />
                            </Tooltip>
                          </Form.Item>
                        </Col>
                      </Row>
                    );
                  })}
                  <Button
                    type="dashed"
                    block
                    icon={<PlusOutlined />}
                    onClick={() => add({ devId: undefined, meterId: undefined, value: '' })}
                  >
                    新增一条设置项
                  </Button>
                </>
              )}
            </Form.List>
          </Form>
        </Modal>

        {/* 实时告警查询结果（协议 4.6 getAlarm，不写平台告警库） */}
        <Modal
          title="网关实时告警"
          open={alarmQueryResult !== null}
          onCancel={() => setAlarmQueryResult(null)}
          footer={<Button onClick={() => setAlarmQueryResult(null)}>关闭</Button>}
          width={820}
        >
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message={`这是平台主动查询网关得到的实时告警（网关 code=${alarmQueryResult?.code ?? 0}）`}
            description="仅作实时状态展示，不写入平台告警记录。子设备告警状态仍以网关主动上报的告警为准。"
          />
          <Table
            columns={[
              {
                title: '子设备', key: 'dev', width: 200,
                render: (_: any, r: any) =>
                  r.devName ? `${r.devName}（${r.devId}）` : <span className="cell-mono">{r.devId}</span>,
              },
              {
                title: '告警点', key: 'meter', width: 240,
                render: (_: any, r: any) =>
                  r.meterName ? `${r.meterName}（${r.meterId}）` : <span className="cell-mono">{r.meterId}</span>,
              },
              {
                title: '告警时间', dataIndex: 'alarmTimeMs', key: 'alarmTimeMs', width: 180,
                render: (ts: number) => (
                  <span style={{ fontSize: 13, color: '#999', fontFamily: 'var(--font-mono)' }}>
                    {formatTimestamp(ts)}
                  </span>
                ),
              },
            ]}
            dataSource={alarmQueryResult?.alarms ?? []}
            rowKey={(r: any) => `${r.devId}-${r.meterId}`}
            size="small"
            pagination={false}
            locale={{ emptyText: '网关当前无实时告警' }}
          />
        </Modal>
      </PageContainer>
      </div>
    </>
  );
};

export default DeviceDetail;
