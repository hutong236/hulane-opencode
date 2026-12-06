import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Empty, Select, Space, Table, Tag, Typography } from 'antd';
import type { TableColumnsType } from 'antd';
import {
  ApiError, getModelCatalog, getProjects, previewModelSelection,
  type ModelCatalogAgent, type ModelCatalogCheck, type ModelCatalogProvider,
  type ModelCatalogView, type ModelSelectionPreview, type RegisteredProject,
} from '../api/client';

const { Text, Paragraph } = Typography;

type CatalogState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; catalog: ModelCatalogView };

const levelOf = (check: ModelCatalogCheck): 'error' | 'warning' | 'success' =>
  check.level === 'error' ? 'error' : check.level === 'warning' ? 'warning' : 'success';

function sourceLabel(source: ModelCatalogAgent['source']): string {
  return source === 'hulane' ? 'Hulane' : source === 'config' ? '项目配置' : '项目文件';
}

const providerColumns: TableColumnsType<ModelCatalogProvider> = [
  { title: 'Provider', dataIndex: 'id', key: 'id', render: (value: string) => <Text code>{value}</Text> },
  {
    title: '凭据', dataIndex: 'auth', key: 'auth',
    render: (value: ModelCatalogProvider['auth']) => value === 'configured'
      ? <Tag color="green">已配置</Tag>
      : value === 'not_required' ? <Tag>无需密钥</Tag>
        : value === 'unverified' ? <Tag color="orange">状态未知</Tag> : <Tag color="red">缺少</Tag>,
  },
  {
    title: '可用性', dataIndex: 'available', key: 'available',
    render: (value: boolean) => value ? <Tag color="green">可选</Tag> : <Tag color="red">不可用</Tag>,
  },
  {
    title: '模型', dataIndex: 'models', key: 'models',
    render: (models: ModelCatalogProvider['models']) => models.length === 0
      ? <Text type="secondary">未声明</Text>
      : <Space size={4} wrap>{models.map(model =>
        <Tag key={model.key} color={model.available ? 'blue' : undefined}
          aria-label={`模型 ${model.key}${model.available ? '' : ' 不可用'}`}>{model.key}</Tag>)}</Space>,
  },
];

const agentColumns: TableColumnsType<ModelCatalogAgent> = [
  { title: 'Agent', dataIndex: 'id', key: 'id', render: (value: string) => <Text code>{value}</Text> },
  { title: '来源', dataIndex: 'source', key: 'source', render: (value: ModelCatalogAgent['source']) => sourceLabel(value) },
  {
    title: '状态', dataIndex: 'available', key: 'available',
    render: (_value: boolean, agent: ModelCatalogAgent) => agent.available
      ? <Tag color="green">可用</Tag>
      : <Tag color="orange">{agent.reason === 'not_installed' ? '未安装' : '不可用'}</Tag>,
  },
  {
    title: 'Agent 模型', dataIndex: 'model', key: 'model',
    render: (value: string | null) => value === null ? <Text type="secondary">继承默认</Text> : <Text code>{value}</Text>,
  },
];

/** The WB-025 read-only catalog: what the project configured, and whether a selection would be accepted. */
export function ModelCatalogPanel() {
  const [projects, setProjects] = useState<RegisteredProject[] | null>(null);
  const [projectsError, setProjectsError] = useState('');
  const [projectId, setProjectId] = useState('');
  const [state, setState] = useState<CatalogState>({ status: 'idle' });
  const [model, setModel] = useState<string | undefined>();
  const [agent, setAgent] = useState<string | undefined>();
  const [preview, setPreview] = useState<ModelSelectionPreview | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [previewing, setPreviewing] = useState(false);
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

  const load = useCallback((id: string, signal: AbortSignal) => {
    setState({ status: 'loading' });
    setPreview(null);
    setPreviewError('');
    getModelCatalog(id, signal).then(catalog => {
      if (signal.aborted) return;
      setState({ status: 'ready', catalog });
      const availableModel = catalog.models.find(entry => entry.key === catalog.config.defaultModel && entry.available)
        ?? catalog.models.find(entry => entry.available);
      const availableAgent = catalog.agents.find(entry => entry.id === catalog.config.defaultAgent && entry.available)
        ?? catalog.agents.find(entry => entry.available);
      setModel(availableModel?.key);
      setAgent(availableAgent?.id);
    }).catch(error => {
      if (signal.aborted) return;
      setState({ status: 'error', message: error instanceof ApiError ? error.message : '无法读取模型与 Agent 配置' });
    });
  }, []);

  useEffect(() => {
    if (!projectId) {
      setState({ status: 'idle' });
      return;
    }
    const controller = new AbortController();
    load(projectId, controller.signal);
    return () => controller.abort();
  }, [projectId, load, reloadKey]);

  const runPreview = async (): Promise<void> => {
    if (previewing || !projectId) return;
    setPreviewing(true);
    setPreviewError('');
    setPreview(null);
    try {
      const result = await previewModelSelection(projectId, {
        ...(model === undefined ? {} : { model }),
        ...(agent === undefined ? {} : { agent }),
      });
      setPreview(result);
    } catch (error) {
      setPreviewError(error instanceof ApiError ? error.message : '选择预览失败，请重试');
    } finally {
      setPreviewing(false);
    }
  };

  const catalog = state.status === 'ready' ? state.catalog : null;
  const modelOptions = catalog?.models.map(entry => ({
    value: entry.key,
    label: `${entry.key}${entry.available ? '' : '（不可用）'}`,
    disabled: !entry.available,
  })) ?? [];
  const agentOptions = catalog?.agents.map(entry => ({
    value: entry.id,
    label: `${entry.id}${entry.available ? '' : '（未安装/不可用）'}`,
    disabled: !entry.available,
  })) ?? [];

  return <Card title={<Space><span>模型与 Agent 配置中心</span><Tag>WB-025</Tag></Space>}
    className="model-catalog-panel"
    extra={projects !== null && projects.length > 0
      ? <Select aria-label="选择项目" value={projectId || undefined} style={{ minWidth: 220 }}
        onChange={value => setProjectId(value)} options={projects.map(project => ({ value: project.id, label: project.name }))} />
      : undefined}>
    {projects === null && <Text aria-label="配置中心加载中">正在读取已登记项目…</Text>}
    {projectsError && <Alert type="error" showIcon message="项目列表读取失败" description={projectsError} />}
    {projects !== null && projects.length === 0 && !projectsError &&
      <Empty description="尚未登记项目；登记项目后可查看其模型与 Agent 配置" />}
    {catalog !== null && <>
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Alert type="info" showIcon message="只读配置发现"
          description={<span>{catalog.compatibility.notice} 配置版本：<Text code>{catalog.configVersion.slice(0, 12)}</Text>
            ，校验版本 OpenCode {catalog.compatibility.verifiedVersion}。</span>} />
        {catalog.checks.filter(check => check.level !== 'ok').map((check, index) =>
          <Alert key={`${check.code}-${index}`} type={levelOf(check)} showIcon message={check.code} description={check.message} />)}
        {catalog.checks.filter(check => check.level !== 'ok').length === 0 &&
          <Alert type="success" showIcon message="配置未发现异常" />}
        <Card size="small" title="配置来源与优先级">
          <Space size="small" wrap>
            {catalog.sources.map(source =>
              <Tag key={source.id}>{source.priority} · {source.id} · {source.state}</Tag>)}
          </Space>
        </Card>
        <Card size="small" title={`Provider 与模型（${catalog.providers.length}）`}>
          {catalog.providers.length === 0
            ? <Empty description="项目配置中没有声明模型 Provider" />
            : <Table<ModelCatalogProvider> size="small" rowKey="id" pagination={false}
              columns={providerColumns} dataSource={catalog.providers} />}
        </Card>
        <Card size="small" title={`Agent（${catalog.agents.length}）`}>
          <Table<ModelCatalogAgent> size="small" rowKey="id" pagination={false}
            columns={agentColumns} dataSource={catalog.agents} />
        </Card>
        <Card size="small" title="选择预览（不写入配置）">
          <Space direction="vertical" size="small" style={{ width: '100%' }}>
            <Space wrap>
              <Select aria-label="选择模型" style={{ minWidth: 280 }} value={model} onChange={value => setModel(value)}
                options={modelOptions} placeholder="选择模型" allowClear />
              <Select aria-label="选择 Agent" style={{ minWidth: 240 }} value={agent} onChange={value => setAgent(value)}
                options={agentOptions} placeholder="选择 Agent" allowClear />
              <Button type="primary" loading={previewing} onClick={() => void runPreview()}>验证选择</Button>
            </Space>
            <Paragraph type="secondary" style={{ marginBottom: 0 }}>
              有效选择只作用于之后的新 Run；已开始的 Run 保留启动时的配置快照。
            </Paragraph>
            {previewError && <Alert type="error" showIcon message="选择被拒绝" description={previewError} />}
            {preview !== null && <Alert type="success" showIcon message="选择格式有效"
              description={<span>模型：{preview.model ?? '继承默认'}；Agent：{preview.agent ?? '继承默认'}。
                仅预览，尚未写入配置或创建 Run。</span>} />}
          </Space>
        </Card>
      </Space>
    </>}
    {state.status === 'loading' && <Text aria-label="模型与 Agent 配置加载中">正在读取模型与 Agent 配置…</Text>}
    {state.status === 'error' && <Alert type="error" showIcon message="模型与 Agent 配置读取失败"
      description={<Space direction="vertical"><Text>{state.message}</Text>
        <Button onClick={() => setReloadKey(value => value + 1)}>重试加载</Button></Space>} />}
  </Card>;
}
