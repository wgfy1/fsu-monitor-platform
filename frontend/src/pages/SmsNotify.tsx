import React, { useCallback, useEffect, useState } from 'react';
import { Card, Form, Switch, Input, InputNumber, Button, Space, Select, message, Alert, Tag, Descriptions } from 'antd';
import { SaveOutlined, MessageOutlined } from '@ant-design/icons';
import { notifyApi } from '../services/api';
import { getStoredUser } from '../auth';
import PageContainer from '../components/PageContainer';
import PushLogsPanel from '../components/PushLogsPanel';

/**
 * 消息管理 · 短信推送
 *
 * ⚠️ 短信通道当前是**预留能力**，未接入任何真实服务商：
 *   backend/src/services/notifyService.ts 的 sendSms() 直接抛错
 *   （"短信通道未接入（预留，待接入供应商后启用）"），推送记录记为 skipped。
 *
 * 因此本页面必须如实反映这一点：
 *   - 顶部明确标注「未接入服务商」；
 *   - 服务商 / 接口地址 / AccessKey / Secret 等**后端根本没有的字段**
 *     以禁用态占位展示，标注「预留」，不伪造、不写入任何地方；
 *   - 「测试发送」按钮**禁用**，不做假功能；
 *   - 只保留后端真实支持的配置：通道开关、接收手机号、去重窗口。
 *
 * 接入真实供应商后：后端新增 SMS_* 配置字段与 sendSms 实现，
 * 再把本页的占位字段替换为可编辑项即可。
 */

interface ConfigResponse {
  enabled: number;
  sms_enabled: number;
  sms_numbers: string | null;
  dedupe_minutes: number;
  tenantId: string | null;
  smsProviderAvailable: boolean;
}

const SmsNotify: React.FC = () => {
  const [form] = Form.useForm();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [providerAvailable, setProviderAvailable] = useState(false);
  const [tenantId, setTenantId] = useState<string | null>(null);
  const [tenants, setTenants] = useState<string[]>([]);
  const [selectedTenant, setSelectedTenant] = useState<string>('');

  const me = getStoredUser();
  const isPlatformOperator = me?.role === 'admin' && !me?.tenant_id;
  const activeTenant = isPlatformOperator ? (selectedTenant || null) : null;

  useEffect(() => {
    if (!isPlatformOperator) return;
    notifyApi.listTenants()
      .then((res) => { if (res.data) setTenants(res.data.map((t) => t.tenantId)); })
      .catch(() => { /* 忽略 */ });
  }, [isPlatformOperator]);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await notifyApi.getConfig(activeTenant);
      const c = res.data as unknown as ConfigResponse;
      if (c) {
        setTenantId(c.tenantId ?? null);
        setProviderAvailable(!!c.smsProviderAvailable);
        form.setFieldsValue({
          enabled: !!c.enabled,
          sms_enabled: !!c.sms_enabled,
          sms_numbers: c.sms_numbers || '',
          dedupe_minutes: c.dedupe_minutes ?? 30,
        });
      }
    } catch (error: any) {
      message.error(error.message || '加载短信推送配置失败');
    } finally {
      setLoading(false);
    }
  }, [activeTenant, form]);

  useEffect(() => { loadConfig(); }, [loadConfig]);

  const handleSave = async () => {
    try {
      const values = await form.validateFields();
      setSaving(true);
      await notifyApi.updateConfig({
        enabled: values.enabled ? 1 : 0,
        sms_enabled: values.sms_enabled ? 1 : 0,
        sms_numbers: (values.sms_numbers || '').trim(),
        dedupe_minutes: values.dedupe_minutes ?? 30,
        // 两个页面互不干扰：短信页保存时显式关闭钉钉通道开关之外的字段不动，
        // 这里只确保不会因为缺少字段而被后端误改（后端未传字段=沿用原值）
      } as any, activeTenant);
      message.success('短信推送配置已保存');
      await loadConfig();
    } catch (error: any) {
      if (error?.errorFields) return;
      message.error(error.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <PageContainer
      title="短信推送"
      filters={
        isPlatformOperator ? (
          <Space wrap>
            <span style={{ color: 'var(--text-body)', fontSize: 13 }}>管理范围</span>
            <Select
              style={{ width: 240 }}
              value={selectedTenant}
              onChange={setSelectedTenant}
              options={[
                { value: '', label: '平台级配置（平台自有设备）' },
                ...tenants.map((t) => ({ value: t, label: `租户：${t}` })),
              ]}
            />
          </Space>
        ) : undefined
      }
      card={false}
      fill
    >
      <div className="alarm-notify-page">
        {/* 未接入服务商：页面最顶部明确告知，不做任何假功能 */}
        {!providerAvailable && (
          <Alert
            type="warning"
            showIcon
            message="短信通道未接入服务商，当前不可用"
            description="平台尚未接入真实短信服务商（后端 sendSms 为预留实现）。下方「服务商 / 接口地址 / AccessKey / Secret」为预留占位，不可编辑；「测试发送」不可用。已配置的接收手机号会正常保存，接入服务商后即可生效。"
          />
        )}

        <Card
          className="notify-config-card"
          title={<Space><MessageOutlined />短信推送配置</Space>}
          loading={loading}
          extra={
            <Tag color={providerAvailable ? 'green' : 'default'}>
              服务商：{providerAvailable ? '已接入' : '未接入'}
            </Tag>
          }
        >
          <Form
            form={form}
            layout="vertical"
            className="notify-config-form"
            initialValues={{ enabled: false, sms_enabled: false, dedupe_minutes: 30 }}
          >
            <Form.Item name="enabled" label="启用推送" valuePropName="checked">
              <Switch checkedChildren="开" unCheckedChildren="关" />
            </Form.Item>

            <Form.Item name="sms_enabled" label="短信通道" valuePropName="checked">
              <Switch checkedChildren="开" unCheckedChildren="关" />
            </Form.Item>

            <Form.Item name="dedupe_minutes" label="同源去重窗口">
              <InputNumber min={1} max={1440} addonAfter="分钟" style={{ width: 160 }} />
            </Form.Item>

            <Form.Item
              name="sms_numbers"
              label="接收手机号"
              className="notify-field--wide"
              extra="多个号码用逗号或换行分隔；保存后自动脱敏展示"
              rules={[
                {
                  validator: (_, value) => {
                    const nums = String(value || '').split(/[,，\n;；]/).map((s) => s.trim()).filter(Boolean);
                    const bad = nums.find((n) => !/^1\d{10}$/.test(n));
                    if (bad) return Promise.reject(new Error(`手机号格式不正确: ${bad}（需 1 开头 11 位）`));
                    return Promise.resolve();
                  },
                },
              ]}
            >
              <Input.TextArea rows={2} placeholder="13800138000, 13900139000" />
            </Form.Item>

            <Space>
              <Button type="primary" icon={<SaveOutlined />} onClick={handleSave} loading={saving}>
                保存配置
              </Button>
              <Button icon={<MessageOutlined />} disabled>
                测试发送（服务商未接入）
              </Button>
            </Space>
          </Form>
        </Card>

        {/* 预留字段：后端没有这些配置，仅以禁用态说明，不写入任何地方 */}
        <Card
          className="notify-config-card"
          title="服务商配置（预留）"
          extra={<Tag>未接入</Tag>}
        >
          <Descriptions bordered size="small" column={2}>
            <Descriptions.Item label="短信服务商">
              <span style={{ color: 'var(--text-muted)' }}>未配置</span>
            </Descriptions.Item>
            <Descriptions.Item label="接口地址">
              <span style={{ color: 'var(--text-muted)' }}>—</span>
            </Descriptions.Item>
            <Descriptions.Item label="AccessKey">
              <span style={{ color: 'var(--text-muted)' }}>—</span>
            </Descriptions.Item>
            <Descriptions.Item label="Secret">
              <span style={{ color: 'var(--text-muted)' }}>—</span>
            </Descriptions.Item>
            <Descriptions.Item label="签名 / 模板 ID" span={2}>
              <span style={{ color: 'var(--text-muted)' }}>—</span>
            </Descriptions.Item>
          </Descriptions>
          <Alert
            type="info"
            showIcon
            style={{ marginTop: 12 }}
            message="这些字段需要后端先接入短信服务商"
            description="平台当前没有存储短信服务商配置的数据库字段。接入时需在 backend 增加 SMS_* 配置项与 sendSms 实现，本页再改为可编辑。"
          />
        </Card>

        {/* 推送记录：与改造前保持一致 —— **仅平台管理员可见**（同告警推送页原逻辑） */}
        {isPlatformOperator && <PushLogsPanel channel="sms" tenantId={tenantId} />}
      </div>
    </PageContainer>
  );
};

export default SmsNotify;
