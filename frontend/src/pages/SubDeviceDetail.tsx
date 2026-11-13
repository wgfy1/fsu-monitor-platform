import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  Alert, Button, Card, Descriptions, Select, Space, Spin, Tabs,
} from 'antd';
import { ArrowLeftOutlined, ReloadOutlined } from '@ant-design/icons';
import { Device, SubDeviceCommStatusEntry } from '../types';
import { deviceApi } from '../services/api';
import { openCommStatusStream } from '../services/commStatusStream';
import { buildSubDeviceList, getSubDeviceDisplayName, SubDeviceListItem } from '../utils/subDevice';
import { DictionaryState, pickSubDeviceHistoryMeters } from '../utils/meterFilters';
import { NoData } from '../utils/format';
import CommStatusTag from '../components/CommStatusTag';
import HistoryChart, { HistoryMeter } from '../components/HistoryChart';
import SubDeviceRealtimePanel from '../components/SubDeviceRealtimePanel';
import SubDeviceAlarmPanel from '../components/SubDeviceAlarmPanel';
import PageContainer from '../components/PageContainer';
import { pickDeviceListContext } from '../utils/deviceListState';

/** 三个 Tab 的合法 key */
const TAB_KEYS = ['realtime', 'history', 'alarms'] as const;
type TabKey = typeof TAB_KEYS[number];

function normalizeTab(raw: string | null): TabKey {
  return (TAB_KEYS as readonly string[]).includes(raw ?? '')
    ? (raw as TabKey)
    : 'realtime';
}

const TAB_LABELS: Record<TabKey, string> = {
  realtime: '设备数据',
  history: '历史数据',
  alarms: '告警详情',
};

interface InnerProps {
  deviceId: string;
  devId: string;
}

/**
 * 子设备详情页（内部）
 *
 * 外层用 `key={deviceId:devId}` 强制重建，切换子设备时所有 Tab 的本地状态
 * （历史勾选、告警分页、设备数据等）会被整体清空，从根本上避免数据串设备。
 */
const SubDeviceDetailInner: React.FC<InnerProps> = ({ deviceId, devId }) => {
  const navigate = useNavigate();
  const location = useLocation();
  /**
   * 列表来源上下文（fromList / deviceListVisit）。
   * 本页只是「设备详情 → 子设备详情」的过路页：不把它当作最终列表地址，
   * 也不消费它 —— 只在下钻/返回网关详情时原样透传，最终由网关详情页返回列表。
   */
  const deviceListContext = pickDeviceListContext(location.state);
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab');
  const tab = normalizeTab(rawTab);

  const [device, setDevice] = useState<Device | null>(null);
  const [commEntries, setCommEntries] = useState<SubDeviceCommStatusEntry[]>([]);
  /** 字典加载状态：loading / error / ready(dictAvailable, options) */
  const [dictionary, setDictionary] = useState<DictionaryState>({ status: 'loading' });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  // 推送序号：HTTP 查询若在推送之后才返回，丢弃其旧快照，避免覆盖较新的状态
  const statusSeqRef = useRef(0);

  /** 加载网关详情、子设备状态、厂家点位字典（三个都是现有只读接口） */
  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const commSeq = statusSeqRef.current;
    setLoading(true);
    setLoadError(null);
    setDictionary({ status: 'loading' });
    try {
      // 设备详情是必需数据；状态/字典是可选增强，任一失败不应阻断整页
      const deviceRes = await deviceApi.detail(deviceId);
      if (seq !== loadSeqRef.current) return;
      if (!deviceRes.data) {
        setLoadError('设备不存在或无权访问');
        setDevice(null);
        return;
      }

      const [commRes, meterRes] = await Promise.allSettled([
        deviceApi.subDeviceCommStatus(deviceId),
        deviceApi.remoteMeterOptions(deviceId),
      ]);
      if (seq !== loadSeqRef.current) return;

      setDevice(deviceRes.data);
      // 请求期间收到了 SSE 推送：推送更新，丢弃本次 HTTP 查询结果
      if (statusSeqRef.current === commSeq) {
        // 通信状态为空或失败时保留上一份有效数据，避免刷新造成短暂清空
        setCommEntries((prev) => {
          const next = commRes.status === 'fulfilled' ? (commRes.value.data?.subDevices ?? []) : [];
          return next.length > 0 ? next : prev;
        });
      }

      // 字典状态必须明确区分：成功 / 成功但为空 / 失败。
      // 失败不得回退旧测点；只有明确 dictAvailable=false 的旧设备才允许兜底。
      if (meterRes.status === 'fulfilled') {
        const data = meterRes.value.data;
        setDictionary({
          status: 'ready',
          dictAvailable: data?.dictAvailable === true,
          options: data?.options ?? [],
        });
      } else {
        setDictionary({ status: 'error' });
      }
    } catch (error: any) {
      if (seq !== loadSeqRef.current) return;
      setLoadError(error?.message || '加载子设备详情失败');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [deviceId]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // Tab 状态写入 URL：直接打开子设备页时补上默认 tab=realtime，
  // 保证刷新/复制链接后仍能恢复到同一个 Tab。
  // 注意必须显式带回 state：react-router 的 setSearchParams 内部是
  // navigate("?...", options)，不传 state 就会把当前 location.state 清空，
  // 列表来源上下文会在这一跳丢失。
  useEffect(() => {
    if (rawTab === tab) return;
    const next = new URLSearchParams(searchParams);
    next.set('tab', tab);
    setSearchParams(next, {
      replace: true,
      state: deviceListContext ?? undefined,
    });
  }, [rawTab, tab, searchParams, setSearchParams, deviceListContext]);

  /** 仅刷新子设备通信状态（SSE 重连 / 页面恢复前台时补拉，不重载整页） */
  const refreshCommStatus = useCallback(async () => {
    const seq = statusSeqRef.current;
    try {
      const res = await deviceApi.subDeviceCommStatus(deviceId);
      // 请求期间收到了 SSE 推送：推送更新，丢弃本次 HTTP 查询结果
      if (statusSeqRef.current !== seq) return;
      const next = res.data?.subDevices ?? [];
      // 空列表可能是瞬态（字典/心跳尚未就绪）：保持上一份有效清单，避免页面误判子设备不存在
      if (next.length > 0) setCommEntries(next);
    } catch {
      /* 状态不可用不应影响其它数据；保持原值 */
    }
  }, [deviceId]);

  /**
   * 子设备通信状态实时推送（SSE）
   * 后端仅在心跳导致状态真正变化时推送；连接断开不改变页面状态。
   */
  useEffect(() => {
    const handle = openCommStatusStream({
      deviceId,
      onStatus: (payload) => {
        // 只处理当前网关（推送客户端已过滤，这里再做一层防御）
        if (payload.deviceId !== deviceId) return;
        const next = payload.subDevices ?? [];
        if (next.length > 0) {
          statusSeqRef.current += 1;
          setCommEntries(next);
        }
      },
      onReconnect: () => { void refreshCommStatus(); },
    });

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      void refreshCommStatus();
      handle.reconnectNow();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      handle.close();
    };
  }, [deviceId, refreshCommStatus]);

  /** 仅刷新设备详情（设备数据远程刷新后调用），不重置页面其它状态 */
  const reloadDevice = async () => {
    try {
      const res = await deviceApi.detail(deviceId);
      if (res.data) setDevice(res.data);
    } catch {
      /* 保持旧快照，由页面上的刷新按钮兜底 */
    }
  };

  const subDevices = useMemo<SubDeviceListItem[]>(() => {
    const list = buildSubDeviceList(commEntries, device);
    // URL 中的 devId 不在功能子设备清单里、但实时快照确实存在：
    // 允许查看，但名称保持未知（不编造），并在下拉中提供返回其它子设备的入口。
    if (device && !list.some((d) => d.devId === devId) && device.latestMeters?.[devId]) {
      return [...list, {
        devId,
        devName: getSubDeviceDisplayName(devId),
        vendorDevName: null,
        status: 'unknown' as const,
        lastHeartbeatAt: null,
      }].sort((a, b) => a.devId.localeCompare(b.devId, undefined, { numeric: true }));
    }
    return list;
  }, [commEntries, device, devId]);

  const current = subDevices.find((d) => d.devId === devId) ?? null;

  /** 字典已加载时的原始选项（loading/error 视为空，仅用于告警测点名展示） */
  const dictionaryOptions = useMemo(
    () => (dictionary.status === 'ready' ? dictionary.options : []),
    [dictionary]
  );

  /** 字典中以当前 devId 下发的测点 */
  const currentMeterOptions = useMemo(
    () => dictionaryOptions.filter((o) => o.devId === devId),
    [dictionaryOptions, devId]
  );

  /**
   * 历史测点候选：只取厂家字典中有名称的 meterType=1 遥测点。
   * 是否允许旧清单兜底由字典状态决定（dictAvailable === false 才允许）。
   */
  const historyMeters = useMemo<HistoryMeter[]>(
    () => pickSubDeviceHistoryMeters(currentMeterOptions, devId, current?.devName ?? null),
    [currentMeterOptions, devId, current?.devName]
  );

  const handleTabChange = (key: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', key);
    // 同补 tab 的 effect：写 URL 时必须带回列表来源上下文
    setSearchParams(next, { state: deviceListContext ?? undefined });
  };

  const handleSwitchSubDevice = (nextDevId: string) => {
    navigate(`/devices/${encodeURIComponent(deviceId)}/sub/${encodeURIComponent(nextDevId)}?tab=${tab}`, {
      // 切换子设备仍停留在子设备页，列表来源上下文继续透传
      state: deviceListContext ?? undefined,
    });
  };

  // 「返回子设备列表」回到网关详情页，并把列表来源原样带回，
  // 这样网关详情页再点「返回列表」仍能回到最初的列表位置。
  const backToList = () => navigate(`/devices/${encodeURIComponent(deviceId)}`, {
    state: deviceListContext ?? undefined,
  });

  if (loading && !device) {
    return (
      <div style={{ textAlign: 'center', padding: 50 }}>
        <Spin size="large" />
      </div>
    );
  }

  if (loadError || !device || !current) {
    return (
      <PageContainer
        title="子设备详情"
        actions={<Button icon={<ArrowLeftOutlined />} onClick={backToList}>返回子设备列表</Button>}
        card={false}
      >
        <Card>
          <Alert
            type="error"
            showIcon
            message={loadError || '子设备不存在'}
            description={
              loadError
                ? '请确认该网关是否存在，或当前账号是否有权限查看。'
                : `子设备 ${devId} 不属于网关 ${deviceId}，或厂家字典/心跳尚未上报该子设备。`
            }
          />
        </Card>
      </PageContainer>
    );
  }

  const gatewayName = device.name ? `${device.name}（${device.id}）` : device.id;

  return (
    <PageContainer
      title="子设备详情"
      description={`${gatewayName} / ${current.devName || devId}`}
      actions={
        <Space>
          <Button icon={<ArrowLeftOutlined />} onClick={backToList}>返回子设备列表</Button>
          <Button icon={<ReloadOutlined />} onClick={loadAll} loading={loading}>刷新</Button>
        </Space>
      }
      card={false}
    >
      <Card>
        <Descriptions bordered size="small" column={3}>
          <Descriptions.Item label="所属网关">
            <span>{device.name || <NoData />}</span>
            <span className="cell-mono" style={{ marginLeft: 6 }}>{device.id}</span>
          </Descriptions.Item>
          <Descriptions.Item label="子设备名称">
            {current.devName ? current.devName : <NoData />}
          </Descriptions.Item>
          <Descriptions.Item label="子设备编号">
            <span className="cell-mono">{current.devId}</span>
          </Descriptions.Item>
          <Descriptions.Item label="通信状态">
            <CommStatusTag status={current.status} />
          </Descriptions.Item>
          <Descriptions.Item label="切换子设备" span={2}>
            <Select
              style={{ minWidth: 280 }}
              value={current.devId}
              onChange={handleSwitchSubDevice}
              showSearch
              optionFilterProp="label"
              options={subDevices.map((d) => ({
                value: d.devId,
                label: d.devName ? `${d.devName}（${d.devId}）` : d.devId,
              }))}
            />
          </Descriptions.Item>
        </Descriptions>
      </Card>

      <Card style={{ marginTop: 16 }} styles={{ body: { paddingTop: 8 } }}>
        <Tabs
          activeKey={tab}
          onChange={handleTabChange}
          items={TAB_KEYS.map((key) => ({
            key,
            label: TAB_LABELS[key],
            children:
              key === 'realtime' ? (
                <SubDeviceRealtimePanel
                  key={`realtime-${deviceId}-${devId}`}
                  deviceId={deviceId}
                  devId={devId}
                  devName={current.devName}
                  device={device}
                  dictionary={dictionary}
                  onReload={reloadDevice}
                />
              ) : key === 'history' ? (
                dictionary.status === 'loading' ? (
                  <div style={{ textAlign: 'center', padding: 24 }}><Spin /></div>
                ) : dictionary.status === 'error' ? (
                  <Alert type="error" showIcon message="字典加载失败" />
                ) : (
                  <HistoryChart
                    key={`history-${deviceId}-${devId}`}
                    deviceId={deviceId}
                    devId={devId}
                    meters={historyMeters}
                    allowLegacyFallback={dictionary.dictAvailable === false}
                  />
                )
              ) : (
                <SubDeviceAlarmPanel
                  key={`alarms-${deviceId}-${devId}`}
                  deviceId={deviceId}
                  devId={devId}
                  meterOptions={dictionaryOptions}
                />
              ),
          }))}
        />
      </Card>
    </PageContainer>
  );
};

/**
 * 子设备详情页入口
 * key 放在这里而不是内部：路由参数变化时整页重建，旧子设备的任何异步状态都会被丢弃。
 */
const SubDeviceDetail: React.FC = () => {
  const { id, devId } = useParams<{ id: string; devId: string }>();
  if (!id || !devId) {
    return (
      <Alert
        type="error"
        showIcon
        message="缺少子设备参数"
        description="请从网关详情页的子设备列表进入。"
      />
    );
  }
  return <SubDeviceDetailInner key={`${id}:${devId}`} deviceId={id} devId={devId} />;
};

export default SubDeviceDetail;
