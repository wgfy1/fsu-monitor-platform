import React, { useMemo, useState } from 'react';
import { Alert, Button, Card, Descriptions, Empty, Spin, Tag, message } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { Device } from '../types';
import { deviceApi } from '../services/api';
import { NoData, PillTag, ValueUnit } from '../utils/format';
import { DictionaryState, isValidTelemetryOption } from '../utils/meterFilters';
import {
  AC_DEPRECATED_METER_IDS,
  AC_METERS,
  AC_SETPOINT_METERS,
  BATTERY_METERS,
  DC_METERS,
  DEV_BATTERY,
  DEV_DC,
  DEV_DOOR,
  DEV_ENV,
  DEV_RECTIFIER,
  DOOR_METER_ID,
  ENV_METERS,
  FIXED_AC_METER_IDS,
  FIXED_MODULE_METER_IDS,
  MODULE_METERS,
  orderAcLegacyMeters,
  findMeterValue,
  getCellVoltageMeterIds,
  getMeterValue,
  toNumber,
} from '../utils/meterMapping';

/**
 * 设备数据 Tab
 *
 * 数据源与旧详情页完全一致：devices.latest_meters[devId]（GET /api/devices/:id 返回）。
 *
 * 测点筛选：
 *   - 字典存在时，普通设备数据只来自厂家字典中 meterName 非空、meterType=1 的点；
 *     meterId=0/2、空名称、meterType=2/3/4 均不进入普通遥测；
 *   - 字典完全缺失的老设备回退旧版 meterMapping；
 *   - 旧映射只用于给字典测点保留中文名、单位、小数位与已确认状态语义。
 *
 * 数值来源：
 *   以 devices.latest_meters[devId] 快照为准。dataReport 和 remoteGetData 都会更新
 *   该快照；实时展示不依赖 fsu_data_history / fsu-latest 历史记录。
 *   没有对应 key 或值为空时显示 "-"；字符串 "0" 与数字 0 都是有效值。
 *
 * 单位策略：只有旧映射里已有单位才显示；字典没有单位字段，不猜、不编造单位。
 */

interface MeterRow {
  meterId: string;
  label: string;
  kind: 'value' | 'status';
  /** 仅旧映射中有确定单位时才填写 */
  unit?: string;
  /** 旧映射中有确定小数位时才填写 */
  decimals?: number;
  /** 整流模块等历史跨子设备点位（旧版用 findMeterValue 在所有子设备中搜索） */
  crossDevice?: boolean;
}

/** 由旧版卡片沿用下来的单位推断（只用于旧映射标签，不用于字典新增点位） */
function legacyUnit(label: string): string {
  if (label.includes('电流')) return 'A';
  if (label.includes('温度')) return '°C';
  if (label.includes('频率')) return 'Hz';
  return 'V';
}

/**
 * 旧版详情页的测点配置（兼容兜底）
 * 保留原有中文名、顺序、单位与小数位，确保升级后展示能力不丢失。
 */
function legacyRowsFor(devId: string, devName: string | null): MeterRow[] {
  const rows: MeterRow[] = [];

  if (devId === DEV_BATTERY) {
    for (const [meterId, label] of Object.entries(BATTERY_METERS)) {
      rows.push({
        meterId,
        label,
        kind: 'value',
        unit: legacyUnit(label),
        decimals: label.includes('总电压') ? 2 : 1,
      });
    }
    getCellVoltageMeterIds().forEach((meterId, i) => {
      rows.push({ meterId, label: `单体${i + 1}`, kind: 'value', unit: 'V', decimals: 3 });
    });
    return rows;
  }

  if (devId === DEV_RECTIFIER || (devName || '').includes('交流')) {
    // 旧版交流屏 devId 固定为 DEV_RECTIFIER：保留其交流输入测点
    if (devId === DEV_RECTIFIER) {
      for (const [meterId, label] of Object.entries(AC_METERS)) {
        rows.push({ meterId, label, kind: 'value', unit: legacyUnit(label), decimals: 1 });
      }
    }
    // 浮充/均充电压设定值是交流屏固定业务测点：
    // 直接读取当前 devId（1064001）的 latestMeters，缺值由渲染层显示 "-"。
    for (const [meterId, label] of Object.entries(AC_SETPOINT_METERS)) {
      rows.push({ meterId, label, kind: 'value', unit: 'V', decimals: 1 });
    }
    // 旧版把整流模块点位放在「交流」卡片里，并用 findMeterValue 跨子设备搜索。
    // 这里完整保留跨子设备取值能力（即使字典识别出的交流 devId 不同）。
    for (const [meterId, label] of Object.entries(MODULE_METERS)) {
      rows.push({
        meterId,
        label,
        kind: 'value',
        unit: legacyUnit(label),
        decimals: 1,
        crossDevice: true,
      });
    }
    return rows;
  }

  if (devId === DEV_DC) {
    for (const [meterId, label] of Object.entries(DC_METERS)) {
      rows.push({ meterId, label, kind: 'value', unit: legacyUnit(label), decimals: 1 });
    }
    return rows;
  }

  if (devId === DEV_ENV) {
    for (const [meterId, label] of Object.entries(ENV_METERS)) {
      rows.push({
        meterId,
        label,
        kind: 'value',
        unit: meterId === '13120003001' ? '°C' : '%',
        decimals: 1,
      });
    }
    return rows;
  }

  if (devId === DEV_DOOR) {
    rows.push({ meterId: DOOR_METER_ID, label: '门磁状态', kind: 'status' });
  }

  return rows;
}

/** 需要跨子设备搜索取值的整流模块遥测点 */
const MODULE_METER_IDS = new Set(Object.keys(MODULE_METERS));

interface Props {
  deviceId: string;
  devId: string;
  devName: string | null;
  device: Device;
  dictionary: DictionaryState;
  /** 远程刷新成功后通知父级重新读取设备详情 */
  onReload: () => Promise<void> | void;
}

const SubDeviceRealtimePanel: React.FC<Props> = ({
  deviceId,
  devId,
  devName,
  device,
  dictionary,
  onReload,
}) => {
  const [refreshing, setRefreshing] = useState(false);

  /** 旧版已确认映射（只依赖 devId/devName，供名称/单位/状态语义与兜底使用） */
  const legacyRows = useMemo(() => legacyRowsFor(devId, devName), [devId, devName]);
  const legacyByMeterId = useMemo(
    () => new Map(legacyRows.map((r) => [r.meterId, r])),
    [legacyRows]
  );
  const dictionaryReady = dictionary.status === 'ready';
  const dictAvailable = dictionary.status === 'ready' && dictionary.dictAvailable;
  const isAc = devId === DEV_RECTIFIER || String(devName ?? '').includes('交流');
  const currentOptions = useMemo(
    () => (dictionary.status === 'ready'
      ? dictionary.options.filter((o) => o.devId === devId)
      : []),
    [dictionary, devId]
  );

  const { telemetryRows, statusRows } = useMemo(() => {
    const map = new Map<string, MeterRow>();

    if (!dictionaryReady) {
      // 字典加载中/失败：不生成任何测点，避免提前回退旧清单
    } else if (dictAvailable) {
      // 当前 devId 的字典中实际出现过的 meterId（含被 type/名称过滤掉的项）。
      // 用于避免把已被字典明确排除的测点又从旧映射补回来。
      const dictionaryMeterIds = new Set(
        currentOptions
          .map((o) => String(o.meterId ?? '').trim())
          .filter(Boolean)
      );

      // 字典存在：普通遥测只来自字典中的有效测点；旧映射只提供名称/单位/状态语义。
      for (const o of currentOptions) {
        const meterId = String(o.meterId ?? '').trim();
        const meterName = String(o.meterName ?? '').trim();
        if (!meterId || meterId === '0' || meterId === '2' || !meterName) continue;

        // 交流屏旧状态点已废弃：即使厂家字典仍下发，也不进入实时测点。
        if (isAc && AC_DEPRECATED_METER_IDS.has(meterId)) continue;

        const legacy = legacyByMeterId.get(meterId);
        const confirmed = legacy && legacy.label.trim() ? legacy : undefined;

        const isFixedModule = FIXED_MODULE_METER_IDS.has(meterId);

        // 旧版已确认语义的状态点（门磁）单独成组
        if (confirmed?.kind === 'status') {
          if (!map.has(meterId)) map.set(meterId, confirmed);
          continue;
        }

        // 只接受字典中有名称的 meterType=1 遥测点；2/3/4 一律排除
        if (!isValidTelemetryOption(o, devId)) continue;
        if (map.has(meterId)) continue;

        if (confirmed) {
          // 固定业务测点使用已确认的业务名称；其它模块点字典名称优先
          map.set(meterId, isFixedModule
            ? confirmed
            : (MODULE_METER_IDS.has(meterId)
                ? { ...confirmed, label: meterName }
                : confirmed));
        } else {
          map.set(meterId, {
            meterId,
            label: meterName,
            kind: 'value',
            crossDevice: MODULE_METER_IDS.has(meterId),
          });
        }
      }

      // 字典未覆盖的固定业务测点仍要生成行：
      //   - 六个整流模块测点：值通过 findMeterValue 在当前网关内查找；
      //   - 交流屏浮充/均充电压设定值：直接读取当前 devId 的 latestMeters。
      // 非固定模块点若已被字典明确排除则不回补，避免绕过 meterType 过滤。
      for (const row of legacyRows) {
        const isFixedAc = isAc && FIXED_AC_METER_IDS.has(row.meterId);
        if (!row.crossDevice && !isFixedAc) continue;
        if (!isFixedAc && !FIXED_MODULE_METER_IDS.has(row.meterId)
          && dictionaryMeterIds.has(row.meterId)) continue;
        if (!map.has(row.meterId)) map.set(row.meterId, row);
      }
    } else {
      // 明确 dictAvailable=false：老设备没有厂家字典，回退旧版配置
      for (const row of legacyRows) {
        if (!row.label.trim()) continue;
        if (!map.has(row.meterId)) map.set(row.meterId, row);
      }
    }

    const all = Array.from(map.values());
    const valueRows = all.filter((r) => r.kind === 'value');
    return {
      telemetryRows: isAc ? orderAcLegacyMeters(valueRows) : valueRows,
      statusRows: all.filter((r) => r.kind === 'status'),
    };
  }, [devId, isAc, dictionaryReady, dictAvailable, currentOptions, legacyByMeterId, legacyRows]);

  /** 远程刷新设备数据（协议 4.5），只请求当前子设备 */
  const handleRefresh = async () => {
    if (device.status !== 'online') {
      message.warning('设备当前离线，无法刷新设备数据');
      return;
    }
    setRefreshing(true);
    try {
      const res = await deviceApi.remoteGetData(deviceId, [devId]);
      const result = res.data;
      message.success(
        `设备数据已刷新（网关 code=${result?.code ?? 0}，${result?.devices?.length ?? 0} 个子设备）`
      );
      if (result && !result.applied) {
        message.warning('网关已返回数据，但平台未能回写设备数据，请联系管理员查看服务日志');
      }
      await onReload();
    } catch (error: any) {
      message.error(error.message || '刷新设备数据失败');
    } finally {
      setRefreshing(false);
    }
  };

  /** 取某测点原始值（跨子设备点位沿用旧版 findMeterValue） */
  const rawValueOf = (row: MeterRow): string | number | undefined =>
    row.crossDevice
      ? findMeterValue(device, row.meterId)
      : getMeterValue(device, devId, row.meterId);

  /** 渲染单个测点内容（状态量只展示原始值，不臆造含义） */
  const renderValue = (row: MeterRow) => {
    // 与旧详情页一致：从未连接过的设备不展示任何实时值（显示 "-"）
    if (device.activationStatus === 'inactive') return <NoData />;
    const raw = rawValueOf(row);
    if (raw === undefined || raw === null || raw === '') return <NoData />;

    // 旧版已文档化的两个状态点，保持原展示语义
    if (row.meterId === DOOR_METER_ID) {
      const v = String(raw).trim();
      if (v === '1') return <PillTag green={false} text="开门" />;
      if (v === '0') return <PillTag green text="关门" />;
      return <NoData />;
    }
    if (row.kind === 'status') {
      return <Tag style={{ borderRadius: 4 }}>{String(raw)}</Tag>;
    }

    const n = toNumber(raw);
    if (n == null) {
      // 非数值的遥测点：原样展示，不加单位（字典没有单位信息）
      return <span style={{ fontSize: 14 }}>{String(raw)}</span>;
    }
    return <ValueUnit value={n} unit={row.unit} decimals={row.decimals} />;
  };

  const renderItems = (rows: MeterRow[]) =>
    rows.map((row) => (
      <Descriptions.Item key={row.meterId} label={row.label}>
        {renderValue(row)}
      </Descriptions.Item>
    ));

  const empty = telemetryRows.length === 0 && statusRows.length === 0;

  const deviceOffline = device.status !== 'online';

  const sectionTitle = (text: string) => (
    <div style={{ fontSize: 14, fontWeight: 600, color: '#333', marginBottom: 8 }}>{text}</div>
  );

  return (
    <Card
      size="small"
      title="设备数据"
      extra={
        <Button
          size="small"
          icon={<ReloadOutlined />}
          loading={refreshing}
          disabled={deviceOffline}
          onClick={handleRefresh}
        >
          刷新设备数据
        </Button>
      }
    >
      {dictionary.status === 'loading' ? (
        <div style={{ textAlign: 'center', padding: 24 }}>
          <Spin />
        </div>
      ) : dictionary.status === 'error' ? (
        <Alert type="error" showIcon message="字典加载失败" />
      ) : empty ? (
        <Empty description="暂无数据" />
      ) : (
        <>
          {telemetryRows.length > 0 && (
            <Descriptions bordered size="small" column={3}>
              {renderItems(telemetryRows)}
            </Descriptions>
          )}

          {statusRows.length > 0 && (
            <div style={{ marginTop: telemetryRows.length > 0 ? 16 : 0 }}>
              {sectionTitle('状态量')}
              <Descriptions bordered size="small" column={3}>
                {renderItems(statusRows)}
              </Descriptions>
            </div>
          )}
        </>
      )}
    </Card>
  );
};

export default SubDeviceRealtimePanel;
