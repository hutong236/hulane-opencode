import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Drawer, Empty, Input, Select, Space, Tag, Typography } from 'antd';
import {
  ApiError, flushWorkItem, getProjects, getWorkItem, linkWorkItem, listWorkItems,
  removeWorkItemLink, resolveWorkItem, verifyWorkItem,
  type RegisteredProject, type WorkItemEventView, type WorkItemLinkView,
} from '../api/client';
import type { Requirement } from '../api/client';

const { Text, Paragraph } = Typography;

type PanelState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; links: WorkItemLinkView[] };

const STATUS_TAG: Record<string, { text: string; color: string }> = {
  pending_local: { text: '待同步（离线已建单）', color: 'orange' },
  synced: { text: '已同步', color: 'green' },
  conflict: { text: '冲突（外部有变化）', color: 'red' },
};
const ACTION_TEXT: Record<string, string> = {
  linked: '关联', pending: '离线建单', flush_synced: '冲刷同步', verified: '核验一致',
  conflict: '发现冲突', conflict_resolved: '人工确认外部', unlinked: '解除关联',
};

/**
 * The work item sync of WB-009: a requirement version's projects point at the Hulane REQ/BUG tickets in their own
 * repositories. A ticket is linked by id or opened offline; the online window flushes it to its GitHub Issue; a
 * verification that sees the external side moved raises a conflict a person resolves. Nothing here edits hulane's
 * state and nothing fakes completion.
 */
export function WorkItemsPanel({ requirement, open, onClose }: { requirement: Requirement; open: boolean; onClose: () => void }) {
  const [state, setState] = useState<PanelState>({ status: 'loading' });
  const [projects, setProjects] = useState<RegisteredProject[]>([]);
  const [pickedProject, setPickedProject] = useState<string | undefined>();
  const [mode, setMode] = useState<'existing' | 'create'>('create');
  const [existingId, setExistingId] = useState('');
  const [title, setTitle] = useState(`${requirement.title} — 子工单`);
  const [summary, setSummary] = useState(requirement.title);
  const [acceptance, setAcceptance] = useState('');
  const [linking, setLinking] = useState(false);
  const [actionError, setActionError] = useState('');
  const [saving, setSaving] = useState('');
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const [history, setHistory] = useState<WorkItemEventView[]>([]);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const links = await listWorkItems(requirement.id, signal);
      if (mounted.current && !signal?.aborted) { setState({ status: 'ready', links }); setActionError(''); }
    } catch (error) {
      if (signal?.aborted) return;
      if (mounted.current) {
        setState({ status: 'error', message: error instanceof ApiError ? error.message : '工单链接读取失败，请重试' });
      }
    }
  }, [requirement.id]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setState({ status: 'loading' });
    void refresh(controller.signal);
    getProjects(controller.signal).then(rows => {
      if (mounted.current && !controller.signal.aborted) setProjects(rows);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [open, refresh]);

  const link = async (): Promise<void> => {
    if (linking || pickedProject === undefined || state.status !== 'ready') return;
    setLinking(true);
    setActionError('');
    try {
      const created = await linkWorkItem(requirement.id, mode === 'existing'
        ? {
            projectId: pickedProject, idempotencyKey: crypto.randomUUID(), actor: '本机操作者',
            hulaneWorkItemId: existingId.trim(),
          }
        : {
            projectId: pickedProject, idempotencyKey: crypto.randomUUID(), actor: '本机操作者',
            create: {
              title: title.trim(), type: 'feature', riskLevel: 'medium', plannerSummary: summary.trim(),
              acceptanceCriteria: acceptance.split('\n').map(line => line.trim()).filter(line => line),
            },
          });
      if (!mounted.current) return;
      setState({ status: 'ready', links: [...state.links, created] });
      setPickedProject(undefined);
      setExistingId('');
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '关联失败，请重试');
    } finally {
      if (mounted.current) setLinking(false);
    }
  };

  const act = async (
    link: WorkItemLinkView,
    run: (expectedRevision: number) => Promise<WorkItemLinkView>,
    failureText: string,
  ): Promise<void> => {
    if (saving) return;
    setSaving(link.item.id);
    setActionError('');
    try {
      const updated = await run(link.item.revision);
      if (!mounted.current) return;
      if (state.status === 'ready') {
        setState({ status: 'ready', links: state.links.map(row => row.item.id === updated.item.id ? updated : row) });
      }
      if (historyFor === link.item.id) {
        const detail = await getWorkItem(requirement.id, link.item.id);
        if (mounted.current) setHistory(detail.events);
      }
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : failureText);
    } finally {
      if (mounted.current) setSaving('');
    }
  };

  const showHistory = async (link: WorkItemLinkView): Promise<void> => {
    if (historyFor === link.item.id) { setHistoryFor(null); return; }
    setHistoryFor(link.item.id);
    try {
      const detail = await getWorkItem(requirement.id, link.item.id);
      if (mounted.current) setHistory(detail.events);
    } catch { if (mounted.current) setHistory([]); }
  };

  const remove = async (link: WorkItemLinkView): Promise<void> => {
    setActionError('');
    try {
      await removeWorkItemLink(requirement.id, link.item.id, '本机操作者');
      if (!mounted.current) return;
      if (state.status === 'ready') {
        setState({ status: 'ready', links: state.links.filter(row => row.item.id !== link.item.id) });
      }
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '移除失败，请重试');
    }
  };

  return <Drawer open={open} onClose={onClose} width={680} destroyOnClose
    title={`工单同步 — ${requirement.requirement_key}`} aria-label={`需求 ${requirement.requirement_key} 的工单同步`}>
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Text type="secondary">
        把需求版本关联到各仓库里已有的 Hulane 工单，或离线建单后在线冲刷到 GitHub Issue。外部状态只读核验：
        远端有变化时显示冲突，由人工确认，绝不伪造完成。本页面不修改 .hulane 状态文件。
      </Text>
      {state.status === 'loading' && <Text aria-label="工单同步加载中">正在读取…</Text>}
      {state.status === 'error' && <Alert type="error" showIcon message="工单链接读取失败"
        description={<Space direction="vertical"><Text>{state.message}</Text>
          <Button size="small" onClick={() => void refresh()}>重试</Button></Space>} />}
      {state.status === 'ready' && <>
        {actionError && <Alert type="error" showIcon message={actionError} />}
        <Card size="small" title="关联工单" aria-label="关联工单">
          <Space direction="vertical" size="small" style={{ width: '100%' }}>
            <Space size="small" wrap>
              <Select style={{ width: 260 }} placeholder="选择项目…" aria-label="选择要关联的项目"
                value={pickedProject} onChange={value => setPickedProject(value)}
                options={projects.filter(row => !state.links.some(item => item.item.project_id === row.id))
                  .map(row => ({ value: row.id, label: `${row.name}（${row.slug}）` }))} />
              <Button size="small" aria-label="切换关联方式" onClick={() => setMode(mode === 'create' ? 'existing' : 'create')}>
                {mode === 'create' ? '改为关联已有工单' : '改为离线建单'}
              </Button>
            </Space>
            {pickedProject !== undefined && (mode === 'existing'
              ? <Input style={{ width: 260 }} placeholder="REQ-123 或 BUG-45" maxLength={20}
                  aria-label="已有工单编号" value={existingId}
                  onChange={event => setExistingId(event.target.value)} />
              : <>
                <Input style={{ width: 320 }} maxLength={200} aria-label="新工单标题" value={title}
                  onChange={event => setTitle(event.target.value)} placeholder="工单标题" />
                <Input.TextArea style={{ width: 460 }} maxLength={2000} autoSize={{ minRows: 2, maxRows: 4 }}
                  aria-label="新工单规划摘要" value={summary}
                  onChange={event => setSummary(event.target.value)} placeholder="规划摘要" />
                <Input.TextArea style={{ width: 460 }} maxLength={2000} autoSize={{ minRows: 2, maxRows: 4 }}
                  aria-label="新工单验收标准（每行一条）" value={acceptance}
                  onChange={event => setAcceptance(event.target.value)} placeholder={'验收标准，每行一条'} />
              </>)}
            <Button type="primary" aria-label="关联工单" loading={linking}
              disabled={pickedProject === undefined ||
                (mode === 'existing' ? existingId.trim() === '' : title.trim() === '' || acceptance.trim() === '')}
              onClick={() => void link()}>关联</Button>
          </Space>
        </Card>
        {state.links.length === 0 && <Empty description="尚无工单链接" aria-label="无工单链接" />}
        {state.links.map(link => <Card size="small" key={link.item.id} aria-label={`工单链接 ${link.ref?.hulane_work_item_id ?? ''}`}>
          <Space size="small" wrap style={{ marginBottom: 4 }}>
            <Text strong>{link.ref?.hulane_work_item_id ?? '?'}</Text>
            <Tag>{link.item.project_name}</Tag>
            <Tag color={STATUS_TAG[link.item.status]?.color ?? 'default'}>
              {STATUS_TAG[link.item.status]?.text ?? link.item.status}
            </Tag>
            {link.ref?.issue_pending === true && <Tag>Issue 未创建</Tag>}
            {link.ref?.github_issue_url && <a href={link.ref.github_issue_url} target="_blank" rel="noreferrer"
              aria-label={`打开 Issue ${link.ref.github_issue_number}`}>Issue #{link.ref.github_issue_number}</a>}
            <Text type="secondary" style={{ fontSize: 12 }}>
              外部：{link.ref?.external_status || '（无状态）'} · rev {link.ref?.external_revision ?? 0}
            </Text>
          </Space>
          {link.item.status === 'conflict' &&
            <Alert type="warning" showIcon style={{ marginBottom: 4 }} message="外部状态与本地镜像不一致"
              description={`外部 revision ${link.ref?.external_revision} 与镜像不符（外部状态：${link.ref?.external_status}）。确认外部为准后冲突才会解除。`} />}
          <Space size="small" wrap style={{ marginTop: 4 }}>
            {link.item.status === 'pending_local' &&
              <Button size="small" type="primary" aria-label={`冲刷 ${link.ref?.hulane_work_item_id}`}
                loading={saving === link.item.id}
                onClick={() => void act(link, revision => flushWorkItem(requirement.id, link.item.id,
                  { expectedRevision: revision, actor: '本机操作者' }), '冲刷失败，请重试')}>冲刷到 GitHub</Button>}
            <Button size="small" aria-label={`核验 ${link.ref?.hulane_work_item_id}`}
              loading={saving === link.item.id}
              onClick={() => void act(link, revision => verifyWorkItem(requirement.id, link.item.id,
                { expectedRevision: revision, actor: '本机操作者' }), '核验失败，请重试')}>核验外部状态</Button>
            {link.item.status === 'conflict' &&
              <Button size="small" type="primary" danger aria-label={`确认外部为准 ${link.ref?.hulane_work_item_id}`}
                loading={saving === link.item.id}
                onClick={() => void act(link, revision => resolveWorkItem(requirement.id, link.item.id,
                  { expectedRevision: revision, actor: '本机操作者' }), '确认失败，请重试')}>确认外部为准</Button>}
            <Button size="small" danger aria-label={`移除链接 ${link.ref?.hulane_work_item_id}`}
              onClick={() => void remove(link)}>移除链接</Button>
            <Button size="small" aria-label={`历史 ${link.ref?.hulane_work_item_id}`}
              onClick={() => void showHistory(link)}>{historyFor === link.item.id ? '收起历史' : '历史'}</Button>
          </Space>
          {historyFor === link.item.id && <Space direction="vertical" size={0} style={{ marginTop: 4 }}
            aria-label={`工单历史 ${link.ref?.hulane_work_item_id}`}>
            {history.length === 0 && <Text type="secondary" style={{ fontSize: 12 }}>无记录</Text>}
            {history.map(event => <Text key={event.id} type="secondary" style={{ fontSize: 12 }}>
              {new Date(event.created_at).toLocaleString()} · {event.actor} · {ACTION_TEXT[event.action] ?? event.action}
            </Text>)}
          </Space>}
        </Card>)}
      </>}
    </Space>
  </Drawer>;
}
