import { Component, useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  Alert, Breadcrumb, Button, Card, ConfigProvider, Drawer, Empty, Form, Layout,
  Menu, Space, Switch, Tag, Typography, message, theme,
} from 'antd';
import type { MenuProps } from 'antd';
// The canvas library's base styles (REQ-27 / WB-027 CP2, D1): imported once at the shell, never by the
// test-imported component modules, so the unit suites stay DOM-free.
import '@xyflow/react/dist/style.css';
import { getHealth, type ApiHealth } from './api/client';
import { ProjectList } from './components/ProjectList';
import { Requirements } from './components/Requirements';
import { RunMonitorPanel } from './components/RunMonitorPanel';
import { SchedulerPanel } from './components/SchedulerPanel';
import { RecoveryPanel } from './components/RecoveryPanel';
import { WorkflowRunsPanel } from './components/WorkflowRunsPanel';
import { WorkflowDesignerPanel } from './components/WorkflowDesignerPanel';
import { ApprovalCenterPanel } from './components/ApprovalCenterPanel';
import { ModelCatalogPanel } from './components/ModelCatalogPanel';
import { ConfigManagementPanel } from './components/ConfigManagementPanel';
import { IntegrationTestsPanel } from './components/IntegrationTestsPanel';
import { ConfirmAction } from './components/UiPrimitives';
import { sections, getSection, isSection, isDesignerPath, DESIGNER_PATH, defaultSection } from './routes';

const { Header, Sider, Content } = Layout;
const { Title, Text, Paragraph } = Typography;

class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <Alert type="error" showIcon message="页面渲染失败"
      description={<Button onClick={() => window.location.reload()}>重新加载页面</Button>} />;
  }
}

type HealthState =
  | { status: 'loading'; info: null; error: '' }
  | { status: 'ok'; info: ApiHealth; error: '' }
  | { status: 'error'; info: null; error: string };

function useHealth() {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<HealthState>({ status: 'loading', info: null, error: '' });
  useEffect(() => {
    const controller = new AbortController();
    setState({ status: 'loading', info: null, error: '' });
    getHealth(controller.signal).then(info => {
      if (!controller.signal.aborted) setState({ status: 'ok', info, error: '' });
    }).catch(error => {
      if (!controller.signal.aborted) setState({
        status: 'error', info: null, error: error instanceof Error ? error.message : String(error),
      });
    });
    return () => controller.abort();
  }, [revision]);
  return { ...state, retry: () => setRevision(value => value + 1) };
}

function initialTheme(): boolean {
  try { return window.localStorage.getItem('workbench-theme') === 'dark'; }
  catch { return false; }
}

function WorkbenchShell() {
  // The exact route (REQ-27 D2): sub-routes like /workflows/designer keep their URL while the section
  // (and the menu's selected item) resolves to the parent — the seven-part shell above is untouched.
  const [route, setRoute] = useState(() => window.location.pathname);
  const section = getSection(route);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [dark, setDark] = useState(initialTheme);
  const [messageApi, contextHolder] = message.useMessage();
  const [settingsForm] = Form.useForm<{ dark: boolean }>();
  const health = useHealth();

  useEffect(() => {
    if (!isSection(window.location.pathname)) window.history.replaceState(null, '', defaultSection.path);
    const syncHistory = () => setRoute(window.location.pathname);
    window.addEventListener('popstate', syncHistory);
    return () => window.removeEventListener('popstate', syncHistory);
  }, []);
  useEffect(() => {
    try { window.localStorage.setItem('workbench-theme', dark ? 'dark' : 'light'); }
    catch { return; }
  }, [dark]);
  const navigate = useCallback((path: string) => {
    const destination = getSection(path);
    // The designer keeps its exact sub-route; every menu path lands on its section root as before.
    const target = isDesignerPath(path) ? DESIGNER_PATH : destination.path;
    if (window.location.pathname !== target) window.history.pushState(null, '', target);
    setRoute(target);
    setMobileOpen(false);
  }, []);

  const items: MenuProps['items'] = sections.map(item => ({ key: item.path, label: item.label }));
  const menu = <Menu mode="inline" theme="dark" selectedKeys={[section.path]}
    onClick={({ key }) => navigate(key)} items={items} aria-label="工作台导航" />;

  return <ConfigProvider theme={{ algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm }}>
    {contextHolder}
    <Layout className={`app-layout ${dark ? 'theme-dark' : ''}`}>
      <Sider width={232} theme="dark" breakpoint="lg" collapsedWidth={0} trigger={null}>
        <div className="brand">OpenCode 工作台</div>
        {menu}
      </Sider>
      <Layout>
        <Header className="app-header">
          <Space>
            <Button className="mobile-trigger" aria-label="打开导航" onClick={() => setMobileOpen(true)}>☰</Button>
            <Text strong>本地研发工作台</Text>
          </Space>
          {health.status === 'loading' && <Tag>API 连接中</Tag>}
          {health.status === 'ok' && <Tag color="success">API 已连接</Tag>}
          {health.status === 'error' && <Tag color="error">API 未连接</Tag>}
        </Header>
        <Content className={isDesignerPath(route) ? 'app-content app-content-wide' : 'app-content'}>
          <Breadcrumb className="app-breadcrumb" items={[{ title: '工作台' }, { title: section.label }]} />
          <Title level={3}>{section.label}</Title>
          <Paragraph type="secondary">{section.description}</Paragraph>
          {health.status === 'error' && <Alert type="error" showIcon message="API 连接失败" className="app-alert"
            description={<div><p>{health.error}</p><Button onClick={health.retry}>重试连接</Button></div>} />}
          {section.path === '/projects' ? <ProjectList /> : section.path === '/requirements' ? <Requirements />
            : section.path === '/runs' ? <Space direction="vertical" size={16} style={{ width: '100%' }}>
              <RunMonitorPanel />
              {/* The cross-project scheduler's panel (WB-018) lives on the same monitoring page, below the
                run monitor — the D4 ruling keeps the navigation and the page skeleton untouched. */}
              <SchedulerPanel />
              {/* The crash recovery panel (WB-019) folds in the same way: findings and their human
                dispositions, below the scheduler, no new route and no new dependency. */}
              <RecoveryPanel />
            </Space>
            // The workflow designer of REQ-27 (WB-027 CP2) rides the exact /workflows/designer sub-route:
            // the section, the breadcrumb and the menu selection stay 工作流中心; only the panel swaps.
            : section.path === '/workflows' ? (isDesignerPath(route)
              ? <WorkflowDesignerPanel /> : <WorkflowRunsPanel />)
            : section.path === '/approvals' ? <ApprovalCenterPanel />
            // The integration test center of WB-023 replaces the placeholder card of the registered
            // /integration route — no new route, the page skeleton above stays untouched.
            : section.path === '/integration' ? <IntegrationTestsPanel />
            : section.path === '/settings' ? <Space direction="vertical" size="large" style={{ width: '100%' }}>
            <Card title="本地外观设置">
            <Form form={settingsForm} layout="vertical" initialValues={{ dark }} onFinish={(values: { dark: boolean }) => {
              setDark(values.dark);
              void messageApi.success('外观已保存到当前浏览器');
            }}>
              <Form.Item name="dark" label="深色模式" valuePropName="checked"><Switch /></Form.Item>
              <Space>
                <Button htmlType="submit" type="primary">保存设置</Button>
                <ConfirmAction label="恢复默认" title="确认恢复默认外观？" onConfirm={() => {
                  settingsForm.setFieldValue('dark', false);
                  setDark(false);
                  void messageApi.success('已恢复默认外观');
                }} />
              </Space>
            </Form>
            <Paragraph className="app-settings-hint" type="secondary">
              模型与 Agent 只读发现与选择预校验已可用（WB-025）；配置管理面板提供 Skills/Commands/Agents/MCP
              只读清单与受保护策略标记（WB-026 CP1），并已支持配置草稿、差异预览、受控保存与备份恢复
              （WB-026 CP2）：保存与恢复先呈现差异，保护键改动与基线冲突以固定原因拒绝且零写入，
              受保护条目不得经普通 UI 覆盖。非保护 MCP 条目启停已开放（WB-026 CP3）：切换只改配置草稿文本中的
              disabled 字段，经创建/更新草稿、读取差异、受控保存落盘并留备份；宿主层活性探测已开放，为只读查询，
              仅在工作台持有该项目 OpenCode 服务时逐条目返回宿主状态，未持有时如实呈现，不启动、不终止任何进程，
              不执行条目声明的命令；配置派生状态与宿主活性状态分开呈现。受保护条目（hulane-control）仅探测呈现，
              不提供启停控件，不得经普通 UI 覆盖。
            </Paragraph>
          </Card>
          <ModelCatalogPanel />
          <ConfigManagementPanel />
          </Space> : null}
        </Content>
      </Layout>
      <Drawer title="工作台导航" placement="left" open={mobileOpen}
        onClose={() => setMobileOpen(false)} width={270} className="mobile-drawer">
        {menu}
      </Drawer>
    </Layout>
  </ConfigProvider>;
}

export default function App() {
  return <ErrorBoundary><WorkbenchShell /></ErrorBoundary>;
}
