import React, { useCallback, useEffect, useState } from 'react';
import { Card, Form, Switch, Input, InputNumber, Button, Space, Select, message, Tag } from 'antd';
import { SendOutlined, SaveOutlined, DingdingOutlined } from '@ant-design/icons';
import { notifyApi } from '../services/api';
import { getStoredUser } from '../auth';
import PageContainer from '../components/PageContainer';
import PushLogsPanel from '../components/PushLogsPanel';

/**
 * 消息管理 · 钉钉推送
 *
 * 完全复用现有钉钉推送能力（backend/src/services/notifyService.ts）：
 *   - 配置读写：GET/PUT /api/notify/config（字段 dingtalk_*）
 *   - 测试发送：POST /api/notify/test（仅平台管理员，后端强制）
 *   - 推送记录：GET /api/notify/logs（alarm_push_logs，按 channel=dingtalk 过滤）
 *
 * 安全：后端 GET /config **不再返回 dingtalk_secret 明文**，
 * 只给 dingtalk_secret_set（是否已配置）。因此：
 *   - 密钥输入框不回填，显示「已配置 / 未配置」占位；
 *   - 用户不修改时**不提交该字段**，后端沿用库中原值（不会意外清空）；
 *   - 用户想清除密钥时，勾选「清除密钥」开关，提交空字符串。
 */

interface ConfigResponse {
  enabled: number;
  dingtalk_enabled: number;
  dingtalk_webhook: string | null;
  dingtalk_secret_set: boolean;
  /** Webhook 已脱敏：只给是否配置 + token 尾号，不回传地址 */
  dingtalk_webhook_set: boolean;
  dingtalk_webhook_token_tail: string | null;
  dedupe_minutes: number;
  tenantId: string | null;
  smsProviderAvailable: boolean;
}

const DingTalkNotify: React.FC = () => {
  const [form] = Form.useForm();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [secretSet, setSecretSet] = useState(false);
  // Webhook 已脱敏：页面只知道「是否配置」与 token 尾号，拿不到地址本身
  const [webhookSet, setWebhookSet] = useState(false);
  const [webhookTail, setWebhookTail] = useState<string | null>(null);
  const [tenantId, setTenantId] = useState<string | null>(null);
  const [tenants, setTenants] = useState<string[]>([]);
  const [selectedTenant, setSelectedTenant] = useState<string>('');

  const me = getStoredUser();
  const isPlatformOperator = me?.role === 'admin' && !me?.tenant_id;
  // 测试推送仅平台管理员可用（后端 requirePlatformAdmin 强制，前端只做一致性提示）
  const canTest = me?.role === 'admin';

  const activeTenant = isPlatformOperator ? (selectedTenant || null) : null;

  // 平台管理员加载租户列表用于切换
  useEffect(() => {
    if (!isPlatformOperator) return;
    notifyApi.listTenants()
      .then((res) => { if (res.data) setTenants(res.data.map((t) => t.tenantId)); })
      .catch(() => { /* 租户列表加载失败不阻塞页面 */ });
  }, [isPlatformOperator]);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await notifyApi.getConfig(activeTenant);
      const c = res.data as unknown as ConfigResponse;
      if (c) {
        setTenantId(c.tenantId ?? null);
        setSecretSet(!!c.dingtalk_secret_set);
        setWebhookSet(!!c.dingtalk_webhook_set);
        setWebhookTail(c.dingtalk_webhook_token_tail ?? null);
        form.setFieldsValue({
          enabled: !!c.enabled,
          dingtalk_enabled: !!c.dingtalk_enabled,
          // Webhook 不回填（后端已脱敏，拿不到地址）；留空 = 不修改
          dingtalk_webhook: '',
          clear_webhook: false,
          // 密钥同样不回填；留空 = 不修改
          dingtalk_secret: '',
          clear_secret: false,
          dedupe_minutes: c.dedupe_minutes ?? 30,
        });
      }
    } catch (error: any) {
      message.error(error.message || '加载钉钉推送配置失败');
    } finally {
      setLoading(false);
    }
  }, [activeTenant, form]);

  useEffect(() => { loadConfig(); }, [loadConfig]);

  const handleSave = async () => {
    try {
      const values = await form.validateFields();
      setSaving(true);
      const payload: Record<string, any> = {
        enabled: values.enabled ? 1 : 0,
        dingtalk_enabled: values.dingtalk_enabled ? 1 : 0,
        dedupe_minutes: values.dedupe_minutes ?? 30,
      };

      // Webhook 三态（与密钥一致）：
      //   勾选「清除」 → 传 ''      （明确清除）
      //   输入了新地址 → 传新值      （更新）
      //   留空且未勾选 → 不传该字段  （沿用库中原值，绝不清空）
      const newWebhook = (values.dingtalk_webhook || '').trim();
      if (values.clear_webhook) {
        payload.dingtalk_webhook = '';
      } else if (newWebhook) {
        payload.dingtalk_webhook = newWebhook;
      }

      // 密钥三态：同上
      if (values.clear_secret) {
        payload.dingtalk_secret = '';
      } else if ((values.dingtalk_secret || '').trim()) {
        payload.dingtalk_secret = values.dingtalk_secret.trim();
      }

      // 注意：不启用短信通道时也要显式关掉，避免两个页面互相干扰
      payload.sms_enabled = 0;

      await notifyApi.updateConfig(payload as any, activeTenant);
      message.success('钉钉推送配置已保存');
      await loadConfig();
    } catch (error: any) {
      if (error?.errorFields) return;
      message.error(error.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      const res = await notifyApi.testSend(activeTenant);
      const results = (res.data || []).filter((r) => r.channel === 'dingtalk');
      if (results.length === 0) {
        message.warning('钉钉通道未启用，未发送任何消息');
      } else {
        results.forEach((r) => {
          if (r.status === 'success') message.success(`钉钉：${r.detail}`);
          else message.error(`钉钉：${r.detail}`);
        });
      }
    } catch (error: any) {
      message.error(error.message || '测试推送失败');
    } finally {
      setTesting(false);
    }
  };

  return (
    <PageContainer
      title="钉钉推送"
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
        <Card
          className="notify-config-card"
          title={<Space><DingdingOutlined />钉钉推送配置</Space>}
          loading={loading}
          extra={
            <Space size={8}>
              <Tag color={webhookSet ? 'green' : 'default'}>
                Webhook：{webhookSet ? '已配置' : '未配置'}
              </Tag>
              <Tag color={secretSet ? 'green' : 'default'}>
                加签密钥：{secretSet ? '已配置' : '未配置'}
              </Tag>
            </Space>
          }
        >
          <Form
            form={form}
            layout="vertical"
            className="notify-config-form"
            initialValues={{ enabled: false, dingtalk_enabled: false, dedupe_minutes: 30 }}
          >
            <Form.Item name="enabled" label="启用推送" valuePropName="checked">
              <Switch checkedChildren="开" unCheckedChildren="关" />
            </Form.Item>

            <Form.Item name="dingtalk_enabled" label="钉钉通道" valuePropName="checked">
              <Switch checkedChildren="开" unCheckedChildren="关" />
            </Form.Item>

            <Form.Item name="dedupe_minutes" label="同源去重窗口">
              <InputNumber min={1} max={1440} addonAfter="分钟" style={{ width: 160 }} />
            </Form.Item>

            <Form.Item
              name="dingtalk_webhook"
              label="钉钉群机器人 Webhook 地址"
              className="notify-field--wide"
              extra={webhookSet
                ? `已配置${webhookTail ? `（token 尾号 ${webhookTail}）` : ''}。留空表示不修改；如需更换请直接输入新地址。`
                : '粘贴群机器人 Webhook 地址（含 access_token）。'}
            >
              <Input.Password
                placeholder={webhookSet
                  ? `••••••••（已配置${webhookTail ? `，尾号 ${webhookTail}` : ''}，留空不修改）`
                  : 'https://oapi.dingtalk.com/robot/send?access_token=...'}
                autoComplete="new-password"
                visibilityToggle
              />
            </Form.Item>

            {webhookSet && (
              <Form.Item name="clear_webhook" label="清除 Webhook" valuePropName="checked">
                <Switch checkedChildren="是" unCheckedChildren="否" />
              </Form.Item>
            )}

            <Form.Item
              name="dingtalk_secret"
              label="加签密钥（可选）"
              extra={secretSet
                ? '已配置密钥。留空表示不修改；如需更换请直接输入新密钥。'
                : '机器人安全设置开启「加签」时填写，未开启留空。'}
            >
              <Input.Password
                placeholder={secretSet ? '••••••••（已配置，留空不修改）' : '未配置'}
                autoComplete="new-password"
              />
            </Form.Item>

            {secretSet && (
              <Form.Item name="clear_secret" label="清除密钥" valuePropName="checked">
                <Switch checkedChildren="是" unCheckedChildren="否" />
              </Form.Item>
            )}

            <Space>
              <Button type="primary" icon={<SaveOutlined />} onClick={handleSave} loading={saving}>
                保存配置
              </Button>
              {canTest && (
                <Button icon={<SendOutlined />} onClick={handleTest} loading={testing}>
                  发送测试推送
                </Button>
              )}
            </Space>
          </Form>
        </Card>

        {/* 推送记录：与改造前保持一致 —— **仅平台管理员可见**。
            改造前 AlarmNotify.tsx 的条件是 `{isPlatformOperator && <PushLogsCard ... />}`，
            租户账号完全看不到记录区。拆分页面时漏了这个判断，导致租户也能看到
            本租户的历史记录，属于回归。这里恢复原行为。 */}
        {isPlatformOperator && <PushLogsPanel channel="dingtalk" tenantId={tenantId} />}
      </div>
    </PageContainer>
  );
};

export default DingTalkNotify;
