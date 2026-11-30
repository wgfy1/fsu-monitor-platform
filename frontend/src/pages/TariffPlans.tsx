import React, { useEffect, useMemo, useState } from 'react';
import {
  Table, Button, Space, Tag, Input, Select, Modal, Form, InputNumber,
  DatePicker, TimePicker, Switch, Popconfirm, message, Drawer, Descriptions, Empty, Alert,
} from 'antd';
import {
  PlusOutlined, EditOutlined, EyeOutlined, DeleteOutlined, SearchOutlined,
} from '@ant-design/icons';
import dayjs, { Dayjs } from 'dayjs';
import PageContainer from '../components/PageContainer';
import { getStoredUser } from '../auth';
import { siteApi, tenantApi } from '../services/api';
import { validatePeriods } from '../utils/tariffPeriods';
import {
  toSiteOptions as mapSiteOptions,
  toTenantOptions as mapTenantOptions,
  needsConfirmForTypeSwitch,
  scopeIdsAfterScopeChange,
  checkScopeIdsForSave,
  type ScopeOptionsStatus,
} from '../utils/reportMetrics';

/* ============================================================
 * 电价方案数据模型
 *
 * ⚠ 平台当前**没有**电价相关的后端接口与数据表。本页的数据只存在于
 * 当前浏览器会话的内存状态中（刷新即丢失），用于先把数据结构、表单和交互确定下来。
 * 页面上有明确的「未接入后端」提示，不把本地数据当作真实业务数据。
 *
 * 结构设计预留了后续扩展，避免接入后端时再改一遍：
 *   - pricingType：fixed=固定电价 / tou=峰谷分时 / tiered=多时段
 *     （fixed 用 price；tou / tiered 用 periods[]，每个时段独立单价）
 *   - scope：all=全平台 / site=按站点 / tenant=按租户，配 scopeIds
 *   - status：enabled=启用 / disabled=停用
 * ============================================================ */

/** 电价类型 */
export type PricingType = 'fixed' | 'tou' | 'tiered';

/** 适用范围 */
export type TariffScope = 'all' | 'site' | 'tenant';

/** 一个计费时段（峰谷/多时段电价使用） */
export interface TariffPeriod {
  /** 时段名（如 尖峰 / 高峰 / 平段 / 低谷） */
  name: string;
  /** 开始时刻 HH:mm */
  start: string;
  /** 结束时刻 HH:mm */
  end: string;
  /** 该时段单价（元/kWh） */
  price: number;
}

/** 电价方案 */
export interface TariffPlan {
  id: string;
  name: string;
  scope: TariffScope;
  /** 适用范围对象（scope=all 时为空数组） */
  scopeIds: string[];
  /** 适用范围显示名（派生，便于列表与详情展示） */
  scopeLabel: string;
  pricingType: PricingType;
  /** 固定电价单价（元/kWh）；峰谷/多时段时为均价或空 */
  price: number | null;
  /** 分时时段（fixed 为空数组） */
  periods: TariffPeriod[];
  /** 生效时间（秒级时间戳） */
  effectiveFrom: number;
  status: 'enabled' | 'disabled';
  createdAt: number;
  remark: string | null;
}

export const PRICING_TYPE_LABEL: Record<PricingType, string> = {
  fixed: '固定电价',
  tou: '峰谷分时',
  tiered: '多时段',
};

export const SCOPE_LABEL: Record<TariffScope, string> = {
  all: '全平台',
  site: '按站点',
  tenant: '按租户',
};

const tariffPriceText = (plan: TariffPlan): string => {
  if (plan.pricingType === 'fixed') {
    return plan.price !== null ? `${plan.price.toFixed(4)} 元/kWh` : '—';
  }
  if (plan.periods.length === 0) return '—';
  // 分时电价：展示区间而不是均价，均价会掩盖真实计费结构
  const prices = plan.periods.map((p) => p.price);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  return min === max
    ? `${min.toFixed(4)} 元/kWh`
    : `${min.toFixed(4)} ~ ${max.toFixed(4)} 元/kWh`;
};

/** 空表单的默认值 */
const emptyDraft = () => ({
  name: '',
  scope: 'all' as TariffScope,
  scopeIds: [] as string[],
  pricingType: 'fixed' as PricingType,
  price: undefined as number | undefined,
  periods: [] as TariffPeriod[],
  effectiveFrom: dayjs(),
  status: true,
  remark: '',
});

/**
 * 电价方案页
 *
 * 数据：前端本地状态（无后端）。刷新后恢复为初始的**空列表**，
 * 不预置任何示例方案 —— 避免把编造的数据当成真实电价。
 */
const TariffPlans: React.FC = () => {
  const me = getStoredUser();
  // 电价属于平台级计费配置：只有平台管理员可维护；其余角色只读查看
  const canEdit = me?.role === 'admin' && !me?.tenant_id;

  const [plans, setPlans] = useState<TariffPlan[]>([]);
  const [searchText, setSearchText] = useState('');
  const [filterType, setFilterType] = useState<PricingType | 'all'>('all');
  const [filterStatus, setFilterStatus] = useState<'all' | 'enabled' | 'disabled'>('all');
  const [pagination, setPagination] = useState({ current: 1, pageSize: 10 });

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<TariffPlan | null>(null);
  const [form] = Form.useForm();
  const [detail, setDetail] = useState<TariffPlan | null>(null);

  // 适用范围下拉的可选数据（真实接口，不手工输入 ID）
  const [siteOptions, setSiteOptions] = useState<Array<{ value: string; label: string }>>([]);
  const [tenantOptions, setTenantOptions] = useState<Array<{ value: string; label: string }>>([]);
  // 加载失败时明确提示，不退化为手工 ID 输入
  const [scopeOptionsError, setScopeOptionsError] = useState<string | null>(null);
  /**
   * 选项加载状态（关键：区别于"选项为空"）。
   *
   * 之前只用 siteOptions.length 推断，导致「接口失败」与「成功返回空数组」
   * 无法区分，两种情况都会让保存校验跳过 ID 校验。
   */
  const [scopeOptionsStatus, setScopeOptionsStatus] = useState<ScopeOptionsStatus>('idle');
  /** 重试计数：加载失败后用户可重试，递增触发 useEffect 重新拉取 */
  const [scopeOptionsRetry, setScopeOptionsRetry] = useState(0);

  useEffect(() => {
    if (!formOpen) {
      // 弹窗关闭时回到 idle：避免下次打开沿用上一次的状态
      setScopeOptionsStatus('idle');
      return;
    }
    let cancelled = false;
    setScopeOptionsStatus('loading');
    setScopeOptionsError(null);
    Promise.all([
      siteApi.list().then((r) => mapSiteOptions(r.data ?? [])),
      tenantApi.list().then((r) => mapTenantOptions(r.data ?? [])),
    ])
      .then(([sites, tenants]) => {
        if (cancelled) return;
        setSiteOptions(sites);
        setTenantOptions(tenants);
        // 成功即 loaded —— 即使数组为空，这也是可信的"当前没有可选对象"
        setScopeOptionsStatus('loaded');
      })
      .catch((err) => {
        if (cancelled) return;
        setSiteOptions([]);
        setTenantOptions([]);
        setScopeOptionsStatus('failed');
        setScopeOptionsError(err?.message || '加载站点/租户列表失败，暂时无法选择适用范围');
      });
    return () => { cancelled = true; };
  }, [formOpen, scopeOptionsRetry]);

  const openCreate = () => {
    setEditing(null);
    form.resetFields();
    form.setFieldsValue(emptyDraft() as any);
    setFormOpen(true);
  };

  const openEdit = (plan: TariffPlan) => {
    setEditing(plan);
    form.resetFields();
    form.setFieldsValue({
      name: plan.name,
      scope: plan.scope,
      scopeIds: plan.scopeIds,
      pricingType: plan.pricingType,
      price: plan.price ?? undefined,
      // TimePicker 的值是 Dayjs；库里存的是 HH:mm 字符串，编辑时转回来
      periods: plan.periods.map((p) => ({
        name: p.name,
        start: dayjs(p.start, 'HH:mm'),
        end: dayjs(p.end, 'HH:mm'),
        price: p.price,
      })),
      effectiveFrom: dayjs(plan.effectiveFrom * 1000),
      status: plan.status === 'enabled',
      remark: plan.remark ?? '',
    });
    setFormOpen(true);
  };

  const handleSubmit = async () => {
    const values = await form.validateFields();
    const nowSec = Math.floor(Date.now() / 1000);
    const pricingType = values.pricingType as PricingType;
    // TimePicker 返回 Dayjs，统一转回 HH:mm 字符串
    const periods: TariffPeriod[] = (values.periods ?? []).map((p: any) => ({
      name: String(p?.name ?? '').trim(),
      start: p?.start ? (p.start as Dayjs).format('HH:mm') : '',
      end: p?.end ? (p.end as Dayjs).format('HH:mm') : '',
      price: Number(p?.price ?? 0),
    }));

    // 组合校验（重叠 / 跨午夜 / 缺口警告）：新增与编辑走同一套
    if (pricingType !== 'fixed') {
      const check = validatePeriods(periods);
      if (check.errors.length > 0) {
        message.error(check.errors.map((e) => (e.index === null ? e.message : `第 ${e.index + 1} 个时段：${e.message}`)).join('；'));
        return;
      }
      if (check.warnings.length > 0) {
        // 缺口不阻止保存，但必须让用户看到（避免误以为全天有价）
        message.warning(check.warnings[0].message);
      }
    } else if (periods.length > 0) {
      // A-4：固定电价不使用分时时段。正常情况下切到 fixed 时已经过二次确认
      // （见 handlePricingTypeChange），这里是**兜底**：若仍带着时段，
      // 保存前明确告知而不是静默丢弃，让用户有机会取消。
      // 用 Modal.confirm 而非 window.confirm，与页面其它确认交互保持一致。
      const proceed = await new Promise<boolean>((resolve) => {
        Modal.confirm({
          title: '固定电价将清除已填写的分时时段',
          content: `当前存在 ${periods.length} 个时段，保存后会一并清除。固定电价只使用单一电价标准。`,
          okText: '清除并保存',
          okType: 'danger',
          cancelText: '返回修改',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      if (!proceed) return;
    }

    // 保存前校验并收敛 scopeIds。
    // 与旧版的核心差异：选项尚未加载完成 / 加载失败时**拒绝保存**，
    // 而不是把未经验证的 ID 原样放行。
    const finalScope = values.scope as TariffScope;
    const validIdsForScope =
      finalScope === 'site'
        ? siteOptions.map((o) => o.value)
        : finalScope === 'tenant'
          ? tenantOptions.map((o) => o.value)
          : [];
    const scopeCheck = checkScopeIdsForSave({
      scope: finalScope,
      scopeIds: values.scopeIds,
      status: scopeOptionsStatus,
      validIds: validIdsForScope,
    });
    if (!scopeCheck.ok) {
      message.error(scopeCheck.message);
      return;
    }
    const finalScopeIds = scopeCheck.ids;

    const base = {
      name: String(values.name).trim(),
      scope: finalScope,
      scopeIds: finalScopeIds,
      scopeLabel:
        finalScope === 'all'
          ? SCOPE_LABEL.all
          : `${SCOPE_LABEL[finalScope]} ${finalScopeIds.length} 个`,
      pricingType,
      price: pricingType === 'fixed' ? Number(values.price ?? 0) : null,
      periods: pricingType === 'fixed' ? [] : periods,
      effectiveFrom: (values.effectiveFrom as Dayjs).startOf('minute').unix(),
      status: values.status ? ('enabled' as const) : ('disabled' as const),
      remark: values.remark?.trim() || null,
    };

    if (editing) {
      setPlans((prev) => prev.map((p) => (p.id === editing.id ? { ...p, ...base } : p)));
      message.success('已更新（仅本页，未保存到服务器）');
    } else {
      setPlans((prev) => [
        { id: `local-${nowSec}-${prev.length + 1}`, createdAt: nowSec, ...base },
        ...prev,
      ]);
      message.success('已新增（仅本页，未保存到服务器）');
    }
    setFormOpen(false);
  };

  const toggleStatus = (plan: TariffPlan) => {
    setPlans((prev) =>
      prev.map((p) =>
        p.id === plan.id
          ? { ...p, status: p.status === 'enabled' ? 'disabled' : 'enabled' }
          : p
      )
    );
  };

  const removePlan = (plan: TariffPlan) => {
    setPlans((prev) => prev.filter((p) => p.id !== plan.id));
    message.success('已删除（仅本页）');
  };

  const filtered = useMemo(() => {
    const kw = searchText.trim().toLowerCase();
    return plans.filter((p) => {
      if (filterType !== 'all' && p.pricingType !== filterType) return false;
      if (filterStatus !== 'all' && p.status !== filterStatus) return false;
      if (!kw) return true;
      return (
        p.name.toLowerCase().includes(kw) ||
        p.scopeLabel.toLowerCase().includes(kw)
      );
    });
  }, [plans, searchText, filterType, filterStatus]);

  // 筛选条件变化 / 删除当前页最后一条后，总页数可能变少。
  // 这里把页码夹回有效范围，避免停在空白页。
  const maxPage = Math.max(1, Math.ceil(filtered.length / pagination.pageSize));
  const safePage = Math.min(pagination.current, maxPage);

  // 夹取结果与实际状态不一致时同步回 state：
  // 否则用户点「下一页 / 页码」时，antd 基于旧 current 计算，会跳回失效页码。
  // 依赖只写 current（而非整个对象），避免 pageSize 变化时无谓触发。
  const currentPage = pagination.current;
  useEffect(() => {
    if (currentPage !== safePage) {
      setPagination((p) => ({ ...p, current: safePage }));
    }
  }, [currentPage, safePage]);

  const columns = [
    {
      title: '方案名称',
      dataIndex: 'name',
      key: 'name',
      width: 180,
      render: (name: string, r: TariffPlan) => (
        <a onClick={() => setDetail(r)}>{name}</a>
      ),
    },
    { title: '适用范围', dataIndex: 'scopeLabel', key: 'scopeLabel', width: 140 },
    {
      title: '电价类型',
      dataIndex: 'pricingType',
      key: 'pricingType',
      width: 110,
      render: (t: PricingType) => <Tag>{PRICING_TYPE_LABEL[t]}</Tag>,
    },
    {
      title: '电价标准',
      key: 'price',
      width: 190,
      render: (_: any, r: TariffPlan) => tariffPriceText(r),
    },
    {
      title: '生效时间',
      dataIndex: 'effectiveFrom',
      key: 'effectiveFrom',
      width: 170,
      render: (ts: number) => (
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 13 }}>
          {dayjs(ts * 1000).format('YYYY-MM-DD HH:mm')}
        </span>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      width: 90,
      render: (s: TariffPlan['status']) =>
        s === 'enabled' ? <Tag color="success">启用</Tag> : <Tag>停用</Tag>,
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      key: 'createdAt',
      width: 170,
      render: (ts: number) => (
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 13, color: '#888' }}>
          {dayjs(ts * 1000).format('YYYY-MM-DD HH:mm')}
        </span>
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: canEdit ? 230 : 100,
      fixed: 'right' as const,
      render: (_: any, r: TariffPlan) => (
        <Space size={4}>
          <Button type="link" size="small" icon={<EyeOutlined />} onClick={() => setDetail(r)}>
            详情
          </Button>
          {canEdit && (
            <>
              <Button type="link" size="small" icon={<EditOutlined />} onClick={() => openEdit(r)}>
                编辑
              </Button>
              <Popconfirm
                title={r.status === 'enabled' ? '停用该方案？' : '启用该方案？'}
                okText="确定"
                cancelText="取消"
                onConfirm={() => toggleStatus(r)}
              >
                <Button type="link" size="small">
                  {r.status === 'enabled' ? '停用' : '启用'}
                </Button>
              </Popconfirm>
              <Popconfirm
                title={`删除方案「${r.name}」？`}
                okText="删除"
                okType="danger"
                cancelText="取消"
                onConfirm={() => removePlan(r)}
              >
                <Button type="link" size="small" danger icon={<DeleteOutlined />}>
                  删除
                </Button>
              </Popconfirm>
            </>
          )}
        </Space>
      ),
    },
  ];

  const pricingType = Form.useWatch('pricingType', form);
  const scope = Form.useWatch('scope', form);
  const watchedPeriods = Form.useWatch('periods', form) as Array<any> | undefined;

  /**
   * 记录「已确认生效」的电价类型，供二次确认取消时回滚。
   *
   * 不能用 useWatch 的值：Form.Item 包裹的 Select 在用户点选时**先**把新值写入
   * Form，再调用我们的 onChange，此时 useWatch 已经是新类型了，回滚会回到错误的值。
   * 因此只在「用户确认」或「无需确认的切换」时才更新这个 ref。
   */
  const confirmedPricingTypeRef = React.useRef<PricingType>('fixed');

  useEffect(() => {
    if (!formOpen) return;
    confirmedPricingTypeRef.current =
      (form.getFieldValue('pricingType') as PricingType) || 'fixed';
  }, [formOpen, form]);

  /**
   * 切换电价类型：分时 → 固定 且已有时段时二次确认，取消则回滚选值。
   * 这是 M1 要求的「防止静默丢失」，不是阻止切换本身。
   */
  const handlePricingTypeChange = (next: PricingType) => {
    const previous = confirmedPricingTypeRef.current;

    if (needsConfirmForTypeSwitch(next, watchedPeriods)) {
      Modal.confirm({
        title: '切换为固定电价？',
        content: '当前已配置分时时段，切换后将清空这些时段。固定电价只使用单一电价标准。',
        okText: '切换并清空时段',
        okType: 'danger',
        cancelText: '保留分时电价',
        onOk: () => {
          form.setFieldsValue({ pricingType: next, periods: [] });
          confirmedPricingTypeRef.current = next;
        },
        // 取消：把下拉选值恢复为切换前的类型，原时段数据原样保留
        onCancel: () => {
          form.setFieldsValue({ pricingType: previous });
        },
      });
      return;
    }

    form.setFieldsValue({ pricingType: next });
    confirmedPricingTypeRef.current = next;
  };

  /**
   * 适用范围切换：类型变化时清空 scopeIds（A-5）
   *
   * 站点与租户共用同一个 scopeIds 字段，不清空会让「按租户」方案带着站点 ID
   * 被保存。清空时机只在实际换类型时（重复选同一项不清空），
   * 编辑弹窗初始化走 setFieldsValue，不会经过这里，因此原有合法值不受影响。
   */
  const handleScopeChange = (next: TariffScope) => {
    const cleared = scopeIdsAfterScopeChange(scope, next);
    if (cleared !== null) {
      form.setFieldsValue({ scopeIds: cleared });
    }
  };

  /** 实时缺口提示：仅在无错误时展示，避免与校验错误叠字 */
  const periodCheck = useMemo(() => {
    if (pricingType === 'fixed' || !Array.isArray(watchedPeriods)) return null;
    const normalized = watchedPeriods.map((p: any) => ({
      name: p?.name,
      start: p?.start ? (dayjs.isDayjs(p.start) ? p.start.format('HH:mm') : String(p.start)) : '',
      end: p?.end ? (dayjs.isDayjs(p.end) ? p.end.format('HH:mm') : String(p.end)) : '',
    }));
    return validatePeriods(normalized);
  }, [pricingType, watchedPeriods]);

  return (
    <PageContainer
      title="电价方案"
      actions={
        canEdit ? (
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            新增方案
          </Button>
        ) : undefined
      }
      filters={
        <>
          <Input
            placeholder="方案名称 / 适用范围"
            prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
            value={searchText}
            onChange={(e) => { setSearchText(e.target.value); setPagination((p) => ({ ...p, current: 1 })); }}
            style={{ width: 220 }}
            allowClear
          />
          <Select
            value={filterType}
            onChange={(v) => { setFilterType(v); setPagination((p) => ({ ...p, current: 1 })); }}
            style={{ width: 130 }}
            options={[
              { value: 'all', label: '全部类型' },
              { value: 'fixed', label: '固定电价' },
              { value: 'tou', label: '峰谷分时' },
              { value: 'tiered', label: '多时段' },
            ]}
          />
          <Select
            value={filterStatus}
            onChange={(v) => { setFilterStatus(v); setPagination((p) => ({ ...p, current: 1 })); }}
            style={{ width: 120 }}
            options={[
              { value: 'all', label: '全部状态' },
              { value: 'enabled', label: '启用' },
              { value: 'disabled', label: '停用' },
            ]}
          />
        </>
      }
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="电价数据暂存于当前页面，刷新后清空；尚未接入后端。"
      />

      <Table
        columns={columns}
        dataSource={filtered}
        rowKey="id"
        scroll={{ x: 1200 }}
        pagination={{
          current: safePage,
          pageSize: pagination.pageSize,
          total: filtered.length,
          showSizeChanger: true,
          pageSizeOptions: ['10', '20', '50', '100'],
          showQuickJumper: true,
          // 同时显示总数与当前显示范围，便于确认筛选后的结果规模
          showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条 / 共 ${total} 个方案`,
          onChange: (current, pageSize) => setPagination({ current, pageSize }),
        }}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={filtered.length === 0 && plans.length === 0 ? '暂无电价方案' : '没有符合条件的方案'}
            />
          ),
        }}
      />

      {/* 新增 / 编辑 */}
      <Modal
        title={editing ? '编辑电价方案' : '新增电价方案'}
        open={formOpen}
        onOk={handleSubmit}
        onCancel={() => setFormOpen(false)}
        okText={editing ? '保存' : '新增'}
        cancelText="取消"
        width={620}
        destroyOnHidden
      >
        <Form form={form} layout="vertical" style={{ marginTop: 12 }}>
          <Form.Item
            name="name"
            label="方案名称"
            rules={[{ required: true, message: '请输入方案名称' }, { max: 50, message: '不超过 50 字' }]}
          >
            <Input placeholder="如 2026 年基站电价" maxLength={50} />
          </Form.Item>

          <Space size={16} style={{ display: 'flex' }} align="start">
            <Form.Item name="pricingType" label="电价类型" style={{ width: 200 }}>
              <Select
                onChange={handlePricingTypeChange}
                options={[
                  { value: 'fixed', label: '固定电价' },
                  { value: 'tou', label: '峰谷分时' },
                  { value: 'tiered', label: '多时段' },
                ]}
              />
            </Form.Item>
            <Form.Item name="effectiveFrom" label="生效时间" rules={[{ required: true, message: '请选择生效时间' }]}>
              <DatePicker showTime={{ format: 'HH:mm' }} format="YYYY-MM-DD HH:mm" style={{ width: 200 }} />
            </Form.Item>
            <Form.Item name="status" label="启用" valuePropName="checked">
              <Switch checkedChildren="启用" unCheckedChildren="停用" />
            </Form.Item>
          </Space>

          {pricingType === 'fixed' && (
            <Form.Item
              name="price"
              label="电价标准（元/kWh）"
              rules={[{ required: true, message: '请输入电价' }]}
            >
              <InputNumber min={0} step={0.0001} precision={4} style={{ width: 200 }} placeholder="如 0.6500" />
            </Form.Item>
          )}

          {pricingType !== 'fixed' && (
            <Form.Item
              label={pricingType === 'tou' ? '峰谷时段（元/kWh）' : '时段（元/kWh）'}
              required
            >
              <Form.List
                name="periods"
                rules={[
                  {
                    validator: async (_, value) => {
                      if (!value || value.length === 0) {
                        return Promise.reject(new Error('请至少添加一个时段'));
                      }
                    },
                  },
                ]}
              >
                {(fields, { add, remove }, { errors }) => (
                  <>
                    {fields.map((field) => (
                      <Space key={field.key} align="baseline" style={{ display: 'flex', marginBottom: 8 }}>
                        <Form.Item
                          name={[field.name, 'name']}
                          rules={[{ required: true, message: '名称' }]}
                          style={{ marginBottom: 0 }}
                        >
                          <Input placeholder="时段名" style={{ width: 100 }} />
                        </Form.Item>
                        <Form.Item
                          name={[field.name, 'start']}
                          rules={[
                            { required: true, message: '请选择开始时间' },
                            // 单段内先后顺序即时校验（跨段重叠由提交时的组合校验负责）
                            ({ getFieldValue }) => ({
                              validator(_, value) {
                                const end = getFieldValue(['periods', field.name, 'end']);
                                if (!value || !end) return Promise.resolve();
                                const s = (value as Dayjs).format('HH:mm');
                                const e = (end as Dayjs).format('HH:mm');
                                return e <= s
                                  ? Promise.reject(new Error('结束时间必须晚于开始时间'))
                                  : Promise.resolve();
                              },
                            }),
                          ]}
                          style={{ marginBottom: 0 }}
                        >
                          <TimePicker format="HH:mm" minuteStep={1} placeholder="开始" style={{ width: 100 }} />
                        </Form.Item>
                        <Form.Item
                          name={[field.name, 'end']}
                          rules={[
                            { required: true, message: '请选择结束时间' },
                            ({ getFieldValue }) => ({
                              validator(_, value) {
                                const start = getFieldValue(['periods', field.name, 'start']);
                                if (!value || !start) return Promise.resolve();
                                const s = (start as Dayjs).format('HH:mm');
                                const e = (value as Dayjs).format('HH:mm');
                                return e <= s
                                  ? Promise.reject(new Error('结束时间必须晚于开始时间'))
                                  : Promise.resolve();
                              },
                            }),
                          ]}
                          style={{ marginBottom: 0 }}
                        >
                          <TimePicker format="HH:mm" minuteStep={1} placeholder="结束" style={{ width: 100 }} />
                        </Form.Item>
                        <Form.Item
                          name={[field.name, 'price']}
                          rules={[{ required: true, message: '单价' }]}
                          style={{ marginBottom: 0 }}
                        >
                          <InputNumber min={0} max={100} step={0.0001} precision={4} placeholder="单价" style={{ width: 120 }} />
                        </Form.Item>
                        <Button type="link" danger size="small" onClick={() => remove(field.name)}>
                          删除
                        </Button>
                      </Space>
                    ))}
                    <Button type="dashed" onClick={() => add({ name: '', start: null, end: null, price: 0 })} block>
                      + 添加时段
                    </Button>
                    <Form.ErrorList errors={errors} />
                  </>
                )}
              </Form.List>

              {/* 组合校验结果：错误（阻止保存）与缺口警告（允许保存）分开呈现。
                  缺口必须显式告知，避免用户以为全天都有电价。 */}
              {periodCheck && periodCheck.errors.length > 0 && (
                <Alert
                  type="error"
                  showIcon
                  style={{ marginTop: 8 }}
                  message={periodCheck.errors
                    .map((e) => (e.index === null ? e.message : `第 ${e.index + 1} 个时段：${e.message}`))
                    .join('；')}
                />
              )}
              {periodCheck && periodCheck.errors.length === 0 && periodCheck.warnings.length > 0 && (
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginTop: 8 }}
                  message="时段未覆盖全天"
                  description={`缺口：${periodCheck.gaps.map((g) => `${g.start}–${g.end}`).join('、')}。缺口时段不会按本方案计费。`}
                />
              )}
            </Form.Item>
          )}

          <Form.Item name="scope" label="适用范围">
            <Select
              onChange={handleScopeChange}
              options={[
                { value: 'all', label: '全平台' },
                { value: 'site', label: '按站点' },
                { value: 'tenant', label: '按租户' },
              ]}
            />
          </Form.Item>

          {scope && scope !== 'all' && (
            <Form.Item
              name="scopeIds"
              label={scope === 'site' ? '站点' : '租户'}
              rules={[{ required: true, message: `请选择${scope === 'site' ? '站点' : '租户'}` }]}
              extra={
                scopeOptionsError
                  ? undefined
                  : scope === 'site'
                    ? '选项来自站点管理，多选'
                    : '选项来自租户管理，多选'
              }
            >
              <Select
                mode="multiple"
                // 加载失败/加载中都不退化为自由输入：禁用控件
                disabled={scopeOptionsStatus === 'failed' || scopeOptionsStatus === 'loading'}
                showSearch
                optionFilterProp="label"
                placeholder={
                  scopeOptionsStatus === 'failed'
                    ? '选项加载失败'
                    : scopeOptionsStatus === 'loading'
                      ? '加载中…'
                      : '请选择'
                }
                options={scope === 'site' ? siteOptions : tenantOptions}
                notFoundContent={
                  scopeOptionsStatus === 'loaded'
                    ? scope === 'site' ? '暂无站点' : '暂无租户'
                    : null
                }
              />
            </Form.Item>
          )}
          {scopeOptionsError && (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 16 }}
              message="无法加载站点/租户列表，暂不能选择适用范围"
              description={scopeOptionsError}
              action={
                <Button size="small" onClick={() => setScopeOptionsRetry((n) => n + 1)}>
                  重试
                </Button>
              }
            />
          )}

          <Form.Item name="remark" label="备注" rules={[{ max: 200, message: '不超过 200 字' }]}>
            <Input.TextArea rows={2} maxLength={200} placeholder="可选" />
          </Form.Item>
        </Form>
      </Modal>

      {/* 详情 */}
      <Drawer
        title="电价方案详情"
        open={!!detail}
        onClose={() => setDetail(null)}
        width={480}
      >
        {detail && (
          <Descriptions column={1} size="small" bordered>
            <Descriptions.Item label="方案名称">{detail.name}</Descriptions.Item>
            <Descriptions.Item label="适用范围">{detail.scopeLabel}</Descriptions.Item>
            <Descriptions.Item label="电价类型">{PRICING_TYPE_LABEL[detail.pricingType]}</Descriptions.Item>
            <Descriptions.Item label="电价标准">{tariffPriceText(detail)}</Descriptions.Item>
            {detail.periods.length > 0 && (
              <Descriptions.Item label="分时时段">
                <Space direction="vertical" size={2}>
                  {detail.periods.map((p, i) => (
                    <span key={i} style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>
                      {p.name} {p.start}–{p.end}：{p.price.toFixed(4)} 元/kWh
                    </span>
                  ))}
                </Space>
              </Descriptions.Item>
            )}
            <Descriptions.Item label="生效时间">
              {dayjs(detail.effectiveFrom * 1000).format('YYYY-MM-DD HH:mm')}
            </Descriptions.Item>
            <Descriptions.Item label="状态">
              {detail.status === 'enabled' ? <Tag color="success">启用</Tag> : <Tag>停用</Tag>}
            </Descriptions.Item>
            <Descriptions.Item label="创建时间">
              {dayjs(detail.createdAt * 1000).format('YYYY-MM-DD HH:mm')}
            </Descriptions.Item>
            <Descriptions.Item label="备注">{detail.remark || '—'}</Descriptions.Item>
          </Descriptions>
        )}
      </Drawer>
    </PageContainer>
  );
};

export default TariffPlans;
