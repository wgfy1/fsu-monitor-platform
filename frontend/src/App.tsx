import React, { useEffect, useState } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useNavigate, useLocation } from 'react-router-dom';
import { Layout, Menu, Tag, Dropdown, Modal, Form, Input, message, ConfigProvider } from 'antd';
import {
  DashboardOutlined,
  AppstoreOutlined,
  AlertOutlined,
  SendOutlined,
  EnvironmentOutlined,
  LogoutOutlined,
  KeyOutlined,
  DownOutlined,
  SettingOutlined,
  FileTextOutlined,
  ThunderboltOutlined,
  BarChartOutlined,
  FundOutlined
} from '@ant-design/icons';
import Dashboard from './pages/Dashboard';
import Sites from './pages/Sites';
import Tenants from './pages/Tenants';
import DeviceList from './pages/DeviceList';
import DeviceDetail from './pages/DeviceDetail';
import SubDeviceDetail from './pages/SubDeviceDetail';
import AlarmCenter from './pages/AlarmCenter';
import SmsNotify from './pages/SmsNotify';
import DingTalkNotify from './pages/DingTalkNotify';
import Login from './pages/Login';
import Users from './pages/Users';
import LogManagement from './pages/LogManagement';
import TariffPlans from './pages/TariffPlans';
import EnergyReport from './pages/reports/EnergyReport';
import OperationReport from './pages/reports/OperationReport';
import AlarmReport from './pages/reports/AlarmReport';
import EnergyStats from './pages/statistics/EnergyStats';
import OperationStats from './pages/statistics/OperationStats';
import AlarmStats from './pages/statistics/AlarmStats';
import EnergyTrend from './pages/statistics/EnergyTrend';
import { User } from './types';
import { authApi } from './services/api';
import { getToken, getStoredUser, setAuth, clearAuth } from './auth';

const { Header, Content, Sider } = Layout;

/**
 * 子菜单展开箭头：向下的小箭头（收起朝下，展开时由 global.css 旋转 180° 朝上）
 *
 * 用 expandIcon 覆盖 antd 默认的「两条斜线」箭头。写成函数是为了让 rc-menu 直接
 * 采用返回元素替代默认箭头；位置、尺寸、颜色、旋转全部由 CSS（.app-sider__chevron）控制。
 * 没有 children 的菜单项不会渲染 expandIcon，因此首页等不显示箭头。
 */
const renderSubMenuArrow = () => <DownOutlined className="app-sider__chevron" />;

/**
 * 是否可使用「告警推送」
 *  - 平台管理员：管理平台级配置，并可切换查看各租户
 *  - 有租户归属的账号（租户管理员 / 普通租户用户）：管理本租户配置
 * 与后端 /api/notify 的访问控制保持一致
 */
const canUseNotify = (user: User): boolean => user.role === 'admin' || !!user.tenant_id;

/** 平台管理员：role=admin 且无归属租户（与后端 isPlatformOperator 同口径） */
const isPlatformOperator = (user: User): boolean => user.role === 'admin' && !user.tenant_id;

/** 管理员：role=admin（与后端 requireAdmin 同口径，租户管理员也包含在内） */
const isAdmin = (user: User): boolean => user.role === 'admin';

/**
 * 「系统设置」下的二级菜单（按角色过滤）
 *
 * 每项保留原有 key = 路由路径，因此 URL、页面组件与 API 调用均不变。
 * 二级项不配 icon：分组内只显示文字，视觉上更干净（图标只在一级菜单出现）。
 * 可见性与后端守卫严格对齐：
 *  - 租户管理：仅平台管理员（/api/tenants 整路由 requirePlatformAdmin）
 *  - 用户管理：所有管理员（/api/users 整路由 requireAdmin）
 */
const SYSTEM_SETTING_CHILDREN = (user: User) => [
  ...(isPlatformOperator(user)
    ? [{ key: '/tenants', label: '租户管理' }]
    : []),
  ...(isAdmin(user)
    ? [{ key: '/users', label: '用户管理' }]
    : [])
];

/**
 * 菜单项配置（按角色过滤）
 */
const MENU_ITEMS = (user: User) => {
  const systemChildren = SYSTEM_SETTING_CHILDREN(user);

  return [
    {
      key: '/',
      icon: <DashboardOutlined />,
      label: '首页'
    },
    {
      key: '/sites',
      icon: <EnvironmentOutlined />,
      label: '站点管理'
    },
    {
      key: '/devices',
      icon: <AppstoreOutlined />,
      label: '设备管理'
    },
    {
      key: '/alarms',
      icon: <AlertOutlined />,
      label: '告警中心'
    },
    // 消息管理：原「告警推送」升级为一级菜单，下挂两个独立渠道页面。
    // 平台管理员（可切换各租户）与租户账号（只能配置本租户）可见；
    // 无权访问的账号（无租户归属的非管理员）由后端拒绝，前端也不展示入口。
    ...(canUseNotify(user)
      ? [{
          key: '/message',
          icon: <SendOutlined />,
          label: '消息管理',
          children: [
            { key: '/message/sms', label: '短信推送' },
            { key: '/message/dingtalk', label: '钉钉推送' }
          ]
        }]
      : []),
    // 电费管理：一级分组，首期只有「电价方案」一个子页面。
    // 电价为平台级配置（不属于某个站点/租户），因此所有可登录账号可见；
    // 页面内部按角色区分可操作性（见 TariffPlans.tsx）。
    {
      key: '/electricity',
      icon: <ThunderboltOutlined />,
      label: '电费管理',
      children: [
        { key: '/electricity/tariff', label: '电价方案' }
      ]
    },
    // 统计分析：独立一级菜单，下挂四个互不相同的统计页面（各自独立路由）。
    {
      key: '/statistics',
      icon: <FundOutlined />,
      label: '统计分析',
      children: [
        { key: '/statistics/energy', label: '用电统计' },
        { key: '/statistics/operation', label: '运行统计' },
        { key: '/statistics/alarm', label: '报警统计' },
        { key: '/statistics/trend', label: '用电趋势' }
      ]
    },
    // 报表管理：一级分组，下挂三类报表页面。
    {
      key: '/reports',
      icon: <BarChartOutlined />,
      label: '报表管理',
      children: [
        { key: '/reports/energy', label: '用电报表' },
        { key: '/reports/operation', label: '运行报表' },
        { key: '/reports/alarm', label: '报警报表' }
      ]
    },
    // 系统设置：原「租户管理」「用户管理」两个一级菜单收拢到这里。
    // 父菜单本身不是页面，只作分组容器；
    // 没有任何可见子项时整体不渲染（避免出现点了没反应的空白分组）。
    ...(systemChildren.length > 0
      ? [{
          key: '/system',
          icon: <SettingOutlined />,
          label: '系统设置',
          children: systemChildren
        }]
      : []),
    // 日志管理：一级分组（仅平台管理员），下挂「操作日志」子页面。
    // 父项本身不是页面，只作分组容器；页面路由仍为既有的 /logs。
    // 父项 key 用 /log-management 而不是 /logs：与子项 key 相同会让 antd
    // 的 selectedKeys 同时命中父子两项，出现重复高亮。
    ...(isPlatformOperator(user)
      ? [{
          key: '/log-management',
          icon: <FileTextOutlined />,
          label: '日志管理',
          children: [
            { key: '/logs', label: '操作日志' }
          ]
        }]
      : [])
  ];
};

/** 修改密码弹窗 */
const ChangePasswordModal: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  const [form] = Form.useForm();
  const [submitting, setSubmitting] = useState(false);

  const handleOk = async () => {
    try {
      const values = await form.validateFields();
      setSubmitting(true);
      await authApi.changePassword(values.oldPassword, values.newPassword);
      message.success('密码修改成功');
      onClose();
      form.resetFields();
    } catch (error: any) {
      message.error(error.message || '密码修改失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title="修改密码"
      open={open}
      onOk={handleOk}
      onCancel={() => { onClose(); form.resetFields(); }}
      confirmLoading={submitting}
      okText="确定"
      cancelText="取消"
    >
      <Form form={form} layout="vertical" style={{ marginTop: 16 }}>
        <Form.Item
          name="oldPassword"
          label="原密码"
          rules={[{ required: true, message: '请输入原密码' }]}
        >
          <Input.Password placeholder="请输入原密码" autoComplete="off" />
        </Form.Item>
        <Form.Item
          name="newPassword"
          label="新密码"
          rules={[
            { required: true, message: '请输入新密码' },
            { min: 6, max: 64, message: '密码长度需在 6~64 位之间' }
          ]}
        >
          <Input.Password placeholder="6~64 位" autoComplete="off" />
        </Form.Item>
        <Form.Item
          name="confirmPassword"
          label="确认新密码"
          dependencies={['newPassword']}
          rules={[
            { required: true, message: '请再次输入新密码' },
            ({ getFieldValue }) => ({
              validator(_, value) {
                if (!value || getFieldValue('newPassword') === value) {
                  return Promise.resolve();
                }
                return Promise.reject(new Error('两次输入的密码不一致'));
              }
            })
          ]}
        >
          <Input.Password placeholder="再次输入新密码" autoComplete="off" />
        </Form.Item>
      </Form>
    </Modal>
  );
};

/**
 * 应用主布局组件（包裹在Router内部使用导航hook）
 */
const AppLayout: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [user, setUser] = useState<User | null>(() => getStoredUser());
  const [pwdModalOpen, setPwdModalOpen] = useState(false);

  // 挂载时刷新用户信息（管理员改了角色/状态后刷新页面即时生效；token 失效由拦截器 401 兜底跳转）
  useEffect(() => {
    authApi.me().then((res) => {
      if (res.data) {
        const token = getToken();
        if (token) setAuth(token, res.data);
        setUser(res.data);
      }
    }).catch(() => { /* 401 由拦截器统一处理 */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 登录守卫：未登录 → 跳转登录页
  if (!user || !getToken()) {
    return <Navigate to="/login" replace />;
  }

  // 当前激活的菜单 key
  //
  // 默认取路径的第一段（首页 '/' 取不到段，必须回落到 '/'，
  // 否则会拼出 '/undefined'，首页时菜单一项都不高亮）。
  // 子路径（如 /devices/xxx 设备详情）同样归属其一级菜单。
  //
  // 带二级菜单的模块（消息管理 / 系统设置）要精确高亮对应的子项，
  // 否则同一分组下的多个页面在菜单上无法区分；父项本身不是页面，
  // 只作为分组容器。
  const firstSegment = location.pathname.split('/').filter(Boolean)[0];
  const selectedKey = firstSegment ? `/${firstSegment}` : '/';
  // 二级菜单分组：一级路径段 → 父菜单 key。
  // 新增分组时只需在这里登记，选中态与默认展开会同时生效。
  // /logs 现在也挂在「日志管理」分组下，因此一并登记。
  const SUBMENU_PARENT: Record<string, string> = {
    message: '/message',
    electricity: '/electricity',
    statistics: '/statistics',
    reports: '/reports',
    tenants: '/system',
    users: '/system',
    logs: '/log-management'
  };
  const parentKey = firstSegment ? SUBMENU_PARENT[firstSegment] : undefined;
  const selectedKeys = parentKey ? [location.pathname] : [selectedKey];
  // 进入任一子页时展开所属分组（其余分组不受影响，仍可手动展开/收起）
  const openKeys = parentKey ? [parentKey] : undefined;

  // 四个「指标 + 图表 + 明细表」长页面（运行统计 / 运行报表 / 报警统计 / 报警报表）：
  // 这些路由下由浏览器页面本身纵向滚动（document/body），
  // 其余页面仍保持 100vh 应用框架 + Content 内部滚动，行为不变。
  const DOCUMENT_SCROLL_ROUTES = [
    '/statistics/operation',
    '/reports/operation',
    '/statistics/alarm',
    '/reports/alarm',
  ];
  const documentScrollPage = DOCUMENT_SCROLL_ROUTES.includes(location.pathname);

  const handleLogout = () => {
    authApi.logout().catch(() => { /* 无状态登出，忽略失败 */ });
    clearAuth();
    message.success('已退出登录');
    navigate('/login', { replace: true });
  };

  return (
    /* 应用框架：默认整体锁定为一屏高，浏览器窗口不被页面内容撑长。
       外层 Layout 横向排列 → 左侧 Sidebar 从页面最顶端一直延伸到底部，
       右侧是独立的竖向 Layout（Header + Content），白色 Header 只属于右侧主体，
       不横跨左侧导航。滚动只发生在 Content 或页面内部的指定区域。
       运行统计页例外（--document-scroll）：框架不再限高，由浏览器页面滚动。 */
    <Layout className={`app-layout${documentScrollPage ? ' app-layout--document-scroll' : ''}`}>
      <Sider width={200} className="app-sider">
        {/* 平台名称固定在最顶部（属于侧栏深色区域），菜单区内部滚动 */}
        <div className="app-sider__logo">基站监控平台</div>
        <div className="app-sider__menu">
          {/* 深蓝绿侧栏配色：只作用于本侧栏的菜单，不影响页面里的其它 Menu */}
          <ConfigProvider
            theme={{
              components: {
                Menu: {
                  // 配色取自设计参考图实际取色（sidebar-target.png）：
                  //   背景 #09374B / 悬停 #0C3B52 / 选中 #0F4459
                  darkItemBg: '#09374B',
                  darkSubMenuItemBg: '#062C3C',   // 子菜单区略深，形成层级
                  darkPopupBg: '#09374B',
                  darkItemColor: '#C9D4DA',       // 普通菜单文字
                  darkItemHoverBg: '#0C3B52',     // 悬停背景（比底色略亮）
                  darkItemHoverColor: '#FFFFFF',
                  darkItemSelectedBg: '#11485E',  // 选中背景（克制，不用高饱和）
                  darkItemSelectedColor: '#FFFFFF',
                  itemMarginInline: 0,
                  itemBorderRadius: 0,
                  // 一级菜单行高 56px（与参考图行距一致），纵向外间距 0
                  itemHeight: 56,
                  itemMarginBlock: 0
                }
              }
            }}
          >
            <Menu
              theme="dark"
              mode="inline"
              selectedKeys={selectedKeys}
              // 进入某个分组的子页时默认展开该分组；其它分组不强制展开/收起
              defaultOpenKeys={openKeys}
              // 有子菜单的项右侧显示小箭头；无子菜单的项不会渲染 expandIcon
              expandIcon={renderSubMenuArrow}
              style={{ background: 'transparent', borderRight: 0 }}
              items={MENU_ITEMS(user)}
              onClick={({ key }) => navigate(key)}
            />
          </ConfigProvider>
        </div>
      </Sider>
      <Layout className="app-layout__body">
        <Header
          style={{
            flexShrink: 0,
            background: '#fff',
            padding: '0 24px',
            borderBottom: '1px solid #f0f0f0',
            display: 'flex',
            alignItems: 'center'
          }}
        >
          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 12 }}>
            <Tag color={user.role === 'admin' ? 'gold' : 'blue'} style={{ borderRadius: 4, marginInlineEnd: 0 }}>
              {user.role === 'admin' ? '管理员' : '普通用户'}
            </Tag>
            <Dropdown
              menu={{
                // 租户账号（存在 tenant_id）不提供自助修改密码，菜单里不出现该项；
                // 后端 /api/auth/change-password 也会拒绝，前端隐藏仅为体验一致
                items: [
                  ...(user.tenant_id
                    ? []
                    : [
                        { key: 'change-password', icon: <KeyOutlined />, label: '修改密码' },
                        { type: 'divider' as const }
                      ]),
                  { key: 'logout', icon: <LogoutOutlined />, label: '退出登录' }
                ],
                onClick: ({ key }) => {
                  if (key === 'logout') handleLogout();
                  if (key === 'change-password') setPwdModalOpen(true);
                }
              }}
            >
              <span style={{ cursor: 'pointer', fontSize: 14, color: '#333', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                {/* 只显示登录账号（users.username） */}
                {user.username}
                <DownOutlined style={{ fontSize: 10, color: '#999' }} />
              </span>
            </Dropdown>
          </div>
        </Header>
        {/* 内容区留白统一由 .app-content 控制（global.css）：
            用类而不是内联 style，窄屏时才能力媒体查询收窄，
            且全站只有这一处来源，改一处即全局生效。 */}
        <Content className="app-content">
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/sites" element={<Sites />} />
            <Route path="/devices" element={<DeviceList />} />
            <Route path="/devices/:id" element={<DeviceDetail />} />
            <Route path="/devices/:id/sub/:devId" element={<SubDeviceDetail />} />
            <Route path="/alarms" element={<AlarmCenter />} />
            {/* 消息管理：原「告警推送」拆分为两个独立渠道页面。
                权限与后端 /api/notify 的访问控制对齐：无权限账号直达该路径回首页。 */}
            <Route
              path="/message"
              element={<Navigate to="/message/dingtalk" replace />}
            />
            <Route
              path="/message/sms"
              element={canUseNotify(user) ? <SmsNotify /> : <Navigate to="/" replace />}
            />
            <Route
              path="/message/dingtalk"
              element={canUseNotify(user) ? <DingTalkNotify /> : <Navigate to="/" replace />}
            />
            {/* 旧链接兼容：原「告警推送」路径重定向到钉钉推送页，
                避免已收藏/已分享的 /notify 链接失效 */}
            <Route
              path="/notify"
              element={canUseNotify(user) ? <Navigate to="/message/dingtalk" replace /> : <Navigate to="/" replace />}
            />
            {/* 与后端 /api/tenants 的 requirePlatformAdmin 对齐 */}
            <Route
              path="/tenants"
              element={isPlatformOperator(user) ? <Tenants /> : <Navigate to="/" replace />}
            />
            {/* 用户管理页面内部已有管理员守卫（防直输 URL），此处不再重复包一层 */}
            <Route path="/users" element={<Users />} />
            {/* 电费管理 → 电价方案。
                父路径重定向到唯一的子页面，保证 /electricity 这个书签也有效。
                数据暂存前端（无后端接口），页面内部按角色控制可操作性。 */}
            <Route
              path="/electricity"
              element={<Navigate to="/electricity/tariff" replace />}
            />
            <Route path="/electricity/tariff" element={<TariffPlans />} />
            {/* 统计分析：独立一级菜单，四个子页面各自独立路由。
                父路径默认落到「用电统计」，保证 /statistics 这个地址也可用。
                旧的 /electricity/statistics 一并重定向，避免已产生的书签失效。 */}
            <Route path="/statistics" element={<Navigate to="/statistics/energy" replace />} />
            <Route path="/statistics/energy" element={<EnergyStats />} />
            <Route path="/statistics/operation" element={<OperationStats />} />
            <Route path="/statistics/alarm" element={<AlarmStats />} />
            <Route path="/statistics/trend" element={<EnergyTrend />} />
            <Route
              path="/electricity/statistics"
              element={<Navigate to="/statistics/energy" replace />}
            />
            {/* 报表管理 → 三类报表。父路径默认落到「用电报表」。
                运行/报警报表复用现有 /api/devices、/api/sites、/api/alarms，不新增接口。 */}
            <Route path="/reports" element={<Navigate to="/reports/energy" replace />} />
            <Route path="/reports/energy" element={<EnergyReport />} />
            <Route path="/reports/operation" element={<OperationReport />} />
            <Route path="/reports/alarm" element={<AlarmReport />} />
            {/* 日志管理 → 操作日志（菜单二级项对应的页面）。
                权限与后端 requirePlatformAdmin 同口径，普通租户直输 URL 回首页 */}
            <Route
              path="/logs"
              element={isPlatformOperator(user) ? <LogManagement /> : <Navigate to="/" replace />}
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Content>
      </Layout>

      <ChangePasswordModal open={pwdModalOpen} onClose={() => setPwdModalOpen(false)} />
    </Layout>
  );
};

/**
 * 应用主组件
 */
const App: React.FC = () => {
  return (
    <Router>
      <Routes>
        {/* 登录页独立布局 */}
        <Route path="/login" element={<Login />} />
        {/* 其余路由进入主布局（内部有登录守卫） */}
        <Route path="/*" element={<AppLayout />} />
      </Routes>
    </Router>
  );
};

export default App;
