import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Drawer, Empty, Input, Select, Space, Tag, Typography } from 'antd';
import {
  addSubtaskDependency, analyzeImpact, ApiError, dispatchSubtasks, draftSubtasks, getSubtask,
  listSubtasks, patchSubtask, queueSubtask, removeSubtask, removeSubtaskDependency,
  type ImpactRead, type SubtaskEventView, type SubtaskStatusView, type SubtaskView,
} from '../api/client';
import type { Requirement } from '../api/client';

const { Text, Paragraph } = Typography;

type PanelState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; tasks: SubtaskView[]; impact: ImpactRead | null };

const STATUS_TAG: Record<string, { text: string; color: string }> = {
  draft: { text: '草稿', color: 'orange' },
  confirmed: { text: '已确认', color: 'green' },
  queued: { text: '已排队', color: 'blue' },
};
const ACTION_TEXT: Record<string, string> = {
  created: '创建', updated: '编辑', confirmed: '确认', queued: '排队', deleted: '删除',
  dependency_added: '添加依赖', dependency_removed: '移除依赖',
};

/** A draft row the person edits before anything is stored: one per approved candidate without a task yet. */
interface DraftRow {
  projectId: string;
  projectName: string;
  title: string;
  objective: string;
  executionOrder: number;
}

/**
 * The task split of WB-008: a requirement version's approved impact candidates become per-project subtasks a
 * person owns — draft, edit, order, link dependencies — and confirm with one idempotent dispatch. Nothing here
 * runs anything: a queued task is the handover a later execution stage reads, and drafts are invisible to it.
 */
export function SubtasksPanel({ requirement, open, onClose }: { requirement: Requirement; open: boolean; onClose: () => void }) {
  const [state, setState] = useState<PanelState>({ status: 'loading' });
  const [draftRows, setDraftRows] = useState<DraftRow[]>([]);
  const [drafting, setDrafting] = useState(false);
  const [actionError, setActionError] = useState('');
  const [dispatching, setDispatching] = useState(false);
  const [dispatchNote, setDispatchNote] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftObjective, setDraftObjective] = useState('');
  const [draftOrder, setDraftOrder] = useState(0);
  const [saving, setSaving] = useState('');
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const [history, setHistory] = useState<SubtaskEventView[]>([]);
  const [dependencyPick, setDependencyPick] = useState<Record<string, string>>({});
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const tasks = await listSubtasks(requirement.id, signal);
      let impact: ImpactRead | null = null;
      try { impact = await analyzeImpact(requirement.id, signal); } catch { /* the evidence stays optional */ }
      if (mounted.current && !signal?.aborted) { setState({ status: 'ready', tasks, impact }); setActionError(''); }
    } catch (error) {
      if (signal?.aborted) return;
      if (mounted.current) {
        setState({ status: 'error', message: error instanceof ApiError ? error.message : '任务读取失败，请重试' });
      }
    }
  }, [requirement.id]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setState({ status: 'loading' });
    void refresh(controller.signal);
    return () => controller.abort();
  }, [open, refresh]);

  // The draft rows follow the approved candidates that do not have a task yet on their version.
  const approvedWithoutTask = state.status === 'ready'
    ? state.impact?.candidates.filter(candidate =>
        candidate.status === 'approved' &&
        !state.tasks.some(task => task.project_id === candidate.project_id &&
          task.analysis_id === state.impact?.analysis.id)) ?? []
    : [];

  useEffect(() => {
    if (state.status !== 'ready') return;
    setDraftRows(approvedWithoutTask.map(candidate => ({
      projectId: candidate.project_id,
      projectName: candidate.project_name,
      title: `${candidate.project_name} 子任务`,
      objective: candidate.reasons[0] ?? '',
      executionOrder: 0,
    })));
    // Recomputed only when the ready state itself changes; the person's edits live in the rows until drafted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.status, state.status === 'ready' ? state.tasks.length : 0]);

  const draft = async (): Promise<void> => {
    if (drafting || draftRows.length === 0 || state.status !== 'ready') return;
    setDrafting(true);
    setActionError('');
    try {
      const result = await draftSubtasks(requirement.id, draftRows.map(row => ({
        projectId: row.projectId, title: row.title, objective: row.objective,
        executionOrder: row.executionOrder, boundary: '只改本项目',
      })), '本机操作者');
      if (!mounted.current) return;
      setState({ status: 'ready', tasks: result.subtasks, impact: state.impact });
      setDraftRows([]);
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '起草失败，请重试');
    } finally {
      if (mounted.current) setDrafting(false);
    }
  };

  const confirmAll = async (): Promise<void> => {
    if (dispatching || state.status !== 'ready') return;
    const drafts = state.tasks.filter(task => task.status === 'draft');
    if (drafts.length === 0) return;
    setDispatching(true);
    setActionError('');
    setDispatchNote('');
    try {
      const result = await dispatchSubtasks(requirement.id, {
        dispatchKey: crypto.randomUUID(),
        tasks: drafts.map(task => ({ subtaskId: task.id, expectedRevision: task.revision })),
        actor: '本机操作者',
      });
      if (!mounted.current) return;
      // The stored tasks replace the local view: the server is the authority on statuses and revisions.
      const others = state.tasks.filter(task => task.status !== 'draft');
      setState({ status: 'ready', tasks: [...result.subtasks, ...others], impact: state.impact });
      setDispatchNote(result.replayed ? '该确认已提交过，直接返回了原结果' : `已确认 ${result.subtasks.length} 项任务`);
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '确认失败，请重试');
    } finally {
      if (mounted.current) setDispatching(false);
    }
  };

  const patch = async (task: SubtaskView): Promise<void> => {
    if (saving) return;
    setSaving(task.id);
    setActionError('');
    try {
      const updated = await patchSubtask(requirement.id, task.id, {
        expectedRevision: task.revision,
        actor: '本机操作者',
        patch: { title: draftTitle, objective: draftObjective, executionOrder: draftOrder },
      });
      if (!mounted.current) return;
      if (state.status === 'ready') {
        setState({ status: 'ready', tasks: state.tasks.map(row => row.id === updated.id ? updated : row), impact: state.impact });
      }
      setEditing(null);
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '保存失败，请重试');
    } finally {
      if (mounted.current) setSaving('');
    }
  };

  const queue = async (task: SubtaskView): Promise<void> => {
    if (saving) return;
    setSaving(task.id);
    setActionError('');
    try {
      const queued = await queueSubtask(requirement.id, task.id, { expectedRevision: task.revision, actor: '本机操作者' });
      if (!mounted.current) return;
      if (state.status === 'ready') {
        setState({ status: 'ready', tasks: state.tasks.map(row => row.id === queued.id ? queued : row), impact: state.impact });
      }
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '排队失败，请重试');
    } finally {
      if (mounted.current) setSaving('');
    }
  };

  const removeTask = async (task: SubtaskView): Promise<void> => {
    setActionError('');
    try {
      await removeSubtask(requirement.id, task.id);
      if (!mounted.current) return;
      if (state.status === 'ready') {
        setState({ status: 'ready', tasks: state.tasks.filter(row => row.id !== task.id), impact: state.impact });
      }
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '移除失败，请重试');
    }
  };

  const depend = async (task: SubtaskView): Promise<void> => {
    const dependsOnId = dependencyPick[task.id];
    if (!dependsOnId) return;
    setActionError('');
    try {
      const result = await addSubtaskDependency(requirement.id, task.id, { dependsOnId, actor: '本机操作者' });
      if (!mounted.current) return;
      if (state.status === 'ready') {
        setState({
          status: 'ready',
          tasks: state.tasks.map(row => result.dependencies.find(updated => updated.id === row.id) ?? row),
          impact: state.impact,
        });
      }
      setDependencyPick(pick => ({ ...pick, [task.id]: undefined as unknown as string }));
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '添加依赖失败，请重试');
    }
  };

  const undepend = async (task: SubtaskView, dependency: SubtaskView): Promise<void> => {
    setActionError('');
    try {
      await removeSubtaskDependency(requirement.id, task.id, dependency.id, '本机操作者');
      if (!mounted.current || state.status !== 'ready') return;
      const detail = await getSubtask(requirement.id, task.id);
      if (!mounted.current || state.status !== 'ready') return;
      setState({
        status: 'ready',
        tasks: state.tasks.map(row => row.id === detail.subtask.id ? detail.subtask : row),
        impact: state.impact,
      });
      if (historyFor === task.id) setHistory(detail.events);
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '移除依赖失败，请重试');
    }
  };

  const showHistory = async (task: SubtaskView): Promise<void> => {
    if (historyFor === task.id) { setHistoryFor(null); return; }
    setHistoryFor(task.id);
    try {
      const detail = await getSubtask(requirement.id, task.id);
      if (mounted.current) setHistory(detail.events);
    } catch { if (mounted.current) setHistory([]); }
  };

  const startEdit = (task: SubtaskView): void => {
    setEditing(task.id);
    setDraftTitle(task.title);
    setDraftObjective(task.objective);
    setDraftOrder(task.execution_order);
  };

  const evidenceOf = (task: SubtaskView): string[] =>
    state.status === 'ready'
      ? state.impact?.candidates.find(candidate => candidate.project_id === task.project_id)?.reasons ?? []
      : [];

  const drafts = state.status === 'ready' ? state.tasks.filter(task => task.status === 'draft') : [];

  return <Drawer open={open} onClose={onClose} width={720} destroyOnClose
    title={`任务拆分 — ${requirement.requirement_key}`} aria-label={`需求 ${requirement.requirement_key} 的任务拆分`}>
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Text type="secondary">
        把影响分析的已批准候选拆成按项目的子任务。草稿可自由编辑；「统一确认」一次确认全部草稿（重复点击返回同一结果）；
        已确认任务可排队交付。任何任务都不会在此执行。
      </Text>
      {state.status === 'loading' && <Text aria-label="任务拆分加载中">正在读取…</Text>}
      {state.status === 'error' && <Alert type="error" showIcon message="任务拆分失败"
        description={<Space direction="vertical"><Text>{state.message}</Text>
          <Button size="small" onClick={() => void refresh()}>重试</Button></Space>} />}
      {state.status === 'ready' && <>
        {dispatchNote && <Alert type="success" showIcon message={dispatchNote} />}
        {actionError && <Alert type="error" showIcon message={actionError} />}
        {draftRows.length > 0 && <Card size="small" title="待起草（来自已批准影响候选）" aria-label="待起草列表">
          <Space direction="vertical" size="small" style={{ width: '100%' }}>
            {draftRows.map((row, index) => <Space key={row.projectId} size="small" wrap aria-label={`起草行 ${row.projectName}`}>
              <Tag>{row.projectName}</Tag>
              <Input value={row.title} maxLength={200} style={{ width: 220 }} aria-label={`起草标题 ${row.projectName}`}
                onChange={event => setDraftRows(rows => rows.map((item, at) => at === index ? { ...item, title: event.target.value } : item))} />
              <Input value={row.objective} maxLength={2000} style={{ width: 320 }} aria-label={`起草目标 ${row.projectName}`}
                onChange={event => setDraftRows(rows => rows.map((item, at) => at === index ? { ...item, objective: event.target.value } : item))} />
              <Input type="number" min={0} value={row.executionOrder} style={{ width: 80 }} aria-label={`起草顺序 ${row.projectName}`}
                onChange={event => setDraftRows(rows => rows.map((item, at) => at === index
                  ? { ...item, executionOrder: Number(event.target.value) || 0 } : item))} />
            </Space>)}
            <Button type="primary" aria-label="起草子任务" loading={drafting} onClick={() => void draft()}>
              起草 {draftRows.length} 项
            </Button>
          </Space>
        </Card>}
        {state.tasks.length === 0 && draftRows.length === 0 &&
          <Empty description="尚无子任务；先在影响分析中批准候选" aria-label="无子任务" />}
        {state.tasks.map(task => <Card size="small" key={task.id} aria-label={`子任务 ${task.title}`}>
          <Space size="small" wrap style={{ marginBottom: 4 }}>
            <Text strong>{task.title}</Text>
            <Tag>{task.project_name}</Tag>
            <Tag color={STATUS_TAG[task.status]?.color ?? 'default'}>{STATUS_TAG[task.status]?.text ?? task.status}</Tag>
            <Tag>顺序 {task.execution_order}</Tag>
            <Text type="secondary" style={{ fontSize: 12 }}>版本 {task.requirement_version_id.slice(0, 8)} · {task.version_sha256.slice(0, 8)}</Text>
          </Space>
          {editing === task.id ? <>
            <Input value={draftTitle} maxLength={200} aria-label={`编辑标题 ${task.title}`}
              onChange={event => setDraftTitle(event.target.value)} style={{ marginBottom: 4 }} />
            <Input.TextArea value={draftObjective} maxLength={2000} autoSize={{ minRows: 2, maxRows: 6 }}
              aria-label={`编辑目标 ${task.title}`} onChange={event => setDraftObjective(event.target.value)}
              style={{ marginBottom: 4 }} />
            <Space size="small">
              <Input type="number" min={0} value={draftOrder} style={{ width: 90 }} aria-label={`编辑顺序 ${task.title}`}
                onChange={event => setDraftOrder(Number(event.target.value) || 0)} />
              <Button size="small" type="primary" aria-label="保存子任务" loading={saving === task.id}
                onClick={() => void patch(task)}>保存</Button>
              <Button size="small" aria-label="放弃编辑子任务" onClick={() => setEditing(null)}>放弃</Button>
            </Space>
          </> : <>
            <Paragraph style={{ fontSize: 12, marginBottom: 2 }}>{task.objective}</Paragraph>
            {task.acceptance.map((item, index) => <Paragraph key={index} style={{ fontSize: 12, marginBottom: 0 }}>
              • 验收：{item}</Paragraph>)}
            {evidenceOf(task).length > 0 && <Paragraph style={{ fontSize: 12, marginBottom: 2, marginTop: 2 }} type="secondary">
              影响证据：{evidenceOf(task).join('；')}</Paragraph>}
            {task.status !== 'queued' && <Space size="small" wrap style={{ marginTop: 4 }}>
              {task.status === 'draft' &&
                <Button size="small" aria-label={`编辑 ${task.title}`} onClick={() => startEdit(task)}>编辑</Button>}
              {task.status === 'confirmed' &&
                <Button size="small" type="primary" aria-label={`排队 ${task.title}`} loading={saving === task.id}
                  onClick={() => void queue(task)}>排队</Button>}
              <Button size="small" danger aria-label={`移除 ${task.title}`} onClick={() => void removeTask(task)}>移除</Button>
              <Select style={{ width: 200 }} placeholder="依赖…" aria-label={`选择依赖 ${task.title}`}
                value={dependencyPick[task.id]}
                onChange={value => setDependencyPick(pick => ({ ...pick, [task.id]: value }))}
                options={state.tasks.filter(other => other.id !== task.id &&
                  other.requirement_version_id === task.requirement_version_id)
                  .map(other => ({ value: other.id, label: `${other.title}（${other.project_name}）` }))} />
              <Button size="small" aria-label={`添加依赖 ${task.title}`}
                disabled={!dependencyPick[task.id]} onClick={() => void depend(task)}>添加依赖</Button>
            </Space>}
            <Button size="small" style={{ marginTop: 4 }} aria-label={`历史 ${task.title}`} onClick={() => void showHistory(task)}>
              {historyFor === task.id ? '收起历史' : '历史'}
            </Button>
            {historyFor === task.id && <Space direction="vertical" size={0} style={{ marginTop: 4 }} aria-label={`历史 ${task.title}`}>
              {history.length === 0 && <Text type="secondary" style={{ fontSize: 12 }}>无记录</Text>}
              {history.map(event => <Text key={event.id} type="secondary" style={{ fontSize: 12 }}>
                {new Date(event.created_at).toLocaleString()} · {event.actor} · {ACTION_TEXT[event.action] ?? event.action}
              </Text>)}
            </Space>}
          </>}
        </Card>)}
        {drafts.length > 0 && <Button type="primary" aria-label="统一确认全部草稿" loading={dispatching}
          onClick={() => void confirmAll()}>统一确认 {drafts.length} 项草稿</Button>}
      </>}
    </Space>
  </Drawer>;
}
