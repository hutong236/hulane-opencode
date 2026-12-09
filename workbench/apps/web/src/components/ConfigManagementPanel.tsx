import { useCallback, useEffect, useReducer, useState } from 'react';
import { Alert, Button, Card, Empty, Select, Space, Table, Tag, Typography } from 'antd';
import type { TableColumnsType } from 'antd';
import {
  ApiError, getConfigScan, getProjects, type ConfigScanArtifactEntry, type RegisteredProject,
} from '../api/client';
import {
  alertTypeOf, artifactGroups, globalSourceRows, mcpRows, protectionLine,
  reduceConfigPanel, type ConfigPanelEvent, type ConfigPanelState, type McpRow,
} from './config-management';

const { Text } = Typography;

const entryColumns: TableColumnsType<ConfigScanArtifactEntry> = [
  { title: '名称', dataIndex: 'name', key: 'name', render: (value: string) => <Text code>{value}</Text> },
  {
    title: '形态', dataIndex: 'form', key: 'form',
    render: (value: ConfigScanArtifactEntry['form']) => value === 'directory' ? <Tag>目录</Tag> : <Tag>文件</Tag>,
  },
  {
    title: '说明', dataIndex: 'description', key: 'description',
    render: (value: string, entry) => value || (entry.frontmatter === 'unreadable'
      ? <Text type="warning">frontmatter 无法读取</Text> : <Text type="secondary">—</Text>),
  },
  {
    title: '权限规则', dataIndex: 'permissions', key: 'permissions',
    render: (rules: ConfigScanArtifactEntry['permissions'], entry) => entry.frontmatter === 'parsed'
      ? <Space size={4} wrap>{rules.length === 0
        ? <Text type="secondary">无声明</Text>
        : rules.map((rule, index) => <Tag key={index} aria-label={`权限 ${rule.action} ${rule.resource} ${rule.effect}`}>
          {rule.action} · {rule.effect}</Tag>)}</Space>
      : <Text type="secondary">未解析</Text>,
  },
  {
    title: '风险', dataIndex: 'highRisk', key: 'highRisk',
    render: (value: boolean) => value
      ? <Tag color="red" aria-label="高危：shell 通配放行">高危</Tag>
      : <Tag color="green">正常</Tag>,
  },
];

const mcpColumns: TableColumnsType<McpRow> = [
  { title: '条目', dataIndex: 'name', key: 'name', render: (value: string) => <Text code>{value}</Text> },
  {
    title: '类型', key: 'type',
    render: (_value: unknown, row: McpRow) => row.entry.remote
      ? <Tag color="purple" aria-label="远端来源">remote 远端</Tag>
      : row.entry.type === 'local' ? <Tag>local 本地 stdio</Tag> : <Tag color="orange">类型未知</Tag>,
  },
  {
    title: '命令形状', dataIndex: 'shape', key: 'shape',
    render: (value: string) => <Text code>{value}</Text>,
  },
  {
    title: '状态', key: 'disabled',
    render: (_value: unknown, row: McpRow) => row.entry.disabled
      ? <Tag color="orange">disabled 已停用</Tag> : <Tag color="green">启用（配置派生）</Tag>,
  },
  {
    title: '保护', key: 'protection',
    render: (_value: unknown, row: McpRow) => !row.entry.protectedEntry
      ? <Tag>非受保护</Tag>
      : row.baseline === 'ok' ? <Tag color="red">受保护 · 基线一致</Tag>
        : row.baseline === 'missing' ? <Tag color="red">受保护 · 缺失</Tag>
          : row.baseline === 'disabled' ? <Tag color="red">受保护 · 已停用</Tag>
            : <Tag color="red">受保护 · 与基线冲突</Tag>,
  },
];

/** The WB-026 CP1 read-only configuration panel: inventories, MCP states, protected policies, checks. */
export function ConfigManagementPanel() {
  const [projects, setProjects] = useState<RegisteredProject[] | null>(null);
  const [projectsError, setProjectsError] = useState('');
  const [projectId, setProjectId] = useState('');
  const [state, dispatch] = useReducer(
    (current: ConfigPanelState, event: ConfigPanelEvent) => reduceConfigPanel(current, event),
    { status: 'idle' } as ConfigPanelState,
  );
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    getProjects(controller.signal).then(rows => {
      if (controller.signal.aborted) return;
      setProjects(rows);
      setProjectId(current => current || rows[0]?.id || '');
    }).catch(error => {
      if (controller.signal.aborted) return;
      setProjects([]);
      setProjectsError(error instanceof ApiError ? error.message : '无法读取项目列表');
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!projectId) {
      dispatch({ type: 'reset' });
      return;
    }
    const controller = new AbortController();
    dispatch({ type: 'load' });
    getConfigScan(projectId, controller.signal).then(scan => {
      if (controller.signal.aborted) return;
      dispatch({ type: 'loaded', scan });
    }).catch(error => {
      if (controller.signal.aborted) return;
      dispatch({ type: 'failed', message: error instanceof ApiError ? error.message : '无法读取配置发现结果' });
    });
    return () => controller.abort();
  }, [projectId, reloadKey]);

  const rescan = useCallback(() => setReloadKey(value => value + 1), []);

  const scan = state.status === 'ready' ? state.scan : null;
  const errorChecks = scan?.checks.filter(check => check.level !== 'ok') ?? [];
  const groups = scan ? artifactGroups(scan) : [];
  const rows = scan ? mcpRows(scan) : [];

  return <Card title={<Space><span>配置管理（只读发现）</span><Tag>WB-026 CP1</Tag></Space>}
    className="config-management-panel"
    extra={<Space>
      {scan !== null && <Tag aria-label="扫描零写入声明">零写入</Tag>}
      {projects !== null && projects.length > 0
        ? <Select aria-label="选择项目" value={projectId || undefined} style={{ minWidth: 220 }}
          onChange={value => setProjectId(value)}
          options={projects.map(project => ({ value: project.id, label: project.name }))} />
        : undefined}
      <Button aria-label="重新扫描（只读）" onClick={rescan}>重新扫描（只读）</Button>
    </Space>}>
    {projects === null && <Text aria-label="配置管理加载中">正在读取已登记项目…</Text>}
    {projectsError && <Alert type="error" showIcon message="项目列表读取失败" description={projectsError} />}
    {projects !== null && projects.length === 0 && !projectsError &&
      <Empty description="尚未登记项目；登记项目后可查看其配置清单" />}
    {scan !== null && <>
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Alert type="info" showIcon message="本面板只读，不提供任何写入控件"
          description={<span>{scan.declarations.notice}
            {scan.declarations.globalScope === 'unverified'
              ? ' 全局配置目录不可用，全局来源按缺失返回（global_scope: unverified）。'
              : ' 全局配置目录布局已按真实安装样例校准。'}</span>} />
        {errorChecks.length > 0
          ? errorChecks.map((check, index) =>
            <Alert key={`${check.code}-${index}`} type={alertTypeOf(check)} showIcon
              message={check.code} description={check.message} />)
          : <Alert type="success" showIcon message="配置未发现异常" />}
        <Card size="small" title={`Skills（${groups[0].inventory?.entries.length ?? 0}）`}>
          <InventoryBody group={groups[0]} />
        </Card>
        <Card size="small" title={`Commands（${groups[1].inventory?.entries.length ?? 0}）`}>
          <InventoryBody group={groups[1]} />
        </Card>
        <Card size="small" title={`Agents（${groups[2].inventory?.entries.length ?? 0}）`}>
          <InventoryBody group={groups[2]} />
        </Card>
        <Card size="small" title={`MCP 连接状态（${rows.length}，配置派生，非在线探测）`}>
          {rows.length === 0
            ? <Empty description="项目配置中没有声明 MCP 条目" />
            : <Table<McpRow> size="small" rowKey="key" pagination={false} columns={mcpColumns} dataSource={rows} />}
          <Alert style={{ marginTop: 12 }} type={scan.project.protection.status === 'ok' ? 'success' : 'warning'}
            showIcon message={protectionLine(scan)} />
        </Card>
        <Card size="small" title="全局来源">
          <Table size="small" rowKey="key" pagination={false}
            columns={[
              { title: '来源', dataIndex: 'label', key: 'label' },
              { title: '状态', dataIndex: 'state', key: 'state' },
              { title: '明细', dataIndex: 'detail', key: 'detail' },
            ]}
            dataSource={globalSourceRows(scan)} />
        </Card>
        <Card size="small" title="模型目录与诊断摘要">
          <Space direction="vertical" size="small" style={{ width: '100%' }}>
            <Text>Provider {scan.catalog.providers.length} 个；凭据只读取键名：
              {scan.catalog.auth.providers.length === 0
                ? '（无）'
                : scan.catalog.auth.providers.map(id => <Tag key={id} aria-label={`凭据 Provider ${id}`}>{id}</Tag>)}
            </Text>
            <Text>Hulane 诊断状态：<Tag color={scan.hulane.status === 'ready' ? 'green' : 'orange'}>{scan.hulane.status}</Tag>
              安装器可用：{scan.hulane.installer.available ? '是' : '否'}</Text>
          </Space>
        </Card>
      </Space>
    </>}
    {state.status === 'loading' && <Text aria-label="配置发现加载中">正在扫描配置（只读）…</Text>}
    {state.status === 'error' && <Alert type="error" showIcon message="配置发现读取失败"
      description={<Space direction="vertical"><Text>{state.message}</Text>
        <Button onClick={rescan}>重试加载</Button></Space>} />}
  </Card>;
}

function InventoryBody({ group }: { group: ReturnType<typeof artifactGroups>[number] }) {
  const inventory = group.inventory;
  if (inventory === null || inventory.state !== 'listed') {
    return <Space><Tag>{inventory?.state === 'unreadable' ? '无法读取' : '缺失'}</Tag>
      <Text type="secondary">项目 .opencode/{group.key} 无可读清单</Text></Space>;
  }
  return <Table<ConfigScanArtifactEntry> size="small" rowKey="name" pagination={false}
    columns={entryColumns} dataSource={inventory.entries} />;
}
