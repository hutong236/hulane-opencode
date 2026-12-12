import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Alert, Button, Card, message, Select, Space, Table, Tag, Typography } from 'antd';
import {
  ApiError, cancelSchedulerTask, deleteSchedulerTask, getSchedulerTask, getProjects, listSchedulerTasks,
  pauseSchedulerTask, purgeSchedulerTasks, resumeSchedulerTask, retrySchedulerTask, SCHEDULER_STATE_FILTERS,
  type RegisteredProject, type SchedulerEventView, type SchedulerTaskStateView, type SchedulerTaskView,
} from '../api/client';
import { ConfirmAction } from './UiPrimitives';

const { Text } = Typography;

/**
 * The scheduler's own words for a task's state. The words deliberately differ from the jobs panel's and the
 * runs tree's vocabularies on this same page — the acceptance flows count page-wide texts, and one state must
 * not read as two things. Colors stay the shared antd palette.
 */
export const SCHEDULER_STATE_TAG: Record<SchedulerTaskStateView, { text: string; color: string }> = {
  runnable: { text: '可调度', color: 'orange' },
  blocked: { text: '已阻塞', color: 'volcano' },
  waiting_approval: { text: '停在审批门', color: 'gold' },
  running: { text: '调度执行中', color: 'processing' },
  failed: { text: '调度失败', color: 'red' },
  paused: { text: '已暂停', color: 'default' },
  cancelled: { text: '已取消调度', color: 'default' },
  completed: { text: '调度完成', color: 'green' },
};

/** Every audit action the scheduler writes, in the page's words; an unknown action renders verbatim. */
const ACTION_TEXT: Record<string, string> = {
  submitted: '提交', blocked: '阻塞', unblocked: '解除阻塞', dispatched: '派发',
  execution_bound: '执行绑定', failed: '失败', downstream_blocked: '下游阻塞', paused: '暂停',
  resumed: '继续', cancelled: '取消', retried: '重试', completed: '完成',
};

const ACTION_TONE: Record<string, 'success' | 'danger' | 'warning'> = {
  dispatched: 'success', completed: 'success', unblocked: 'success',
  failed: 'danger', downstream_blocked: 'danger', cancelled: 'danger',
  blocked: 'warning', paused: 'warning',
};

const MONO: CSSProperties = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' };

/** A decision detail line, ids and counts only — the API's own object, flattened verbatim. */
function detailSummary(detail: Record<string, unknown>): string {
  const flat = Object.entries(detail)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(' · ');
  return flat.length > 0 ? flat.slice(0, 160) : '{}';
}

/**
 * The scheduler panel of WB-018, folded into the execution monitoring page (/runs): every submitted task's
 * scheduling state, blocking reason and decision events, with the four moves a person can make. Everything
 * renders verbatim from the scheduling API — no fabricated rows, no local guesses — and the same light poll
 * as the panels above keeps it honest while the Worker rounds run.
 */
export function SchedulerPanel() {
  const [projects, setProjects] = useState<RegisteredProject[]>([]);
  const [projectId, setProjectId] = useState<string | undefined>();
  const [stateFilter, setStateFilter] = useState<SchedulerTaskStateView | undefined>();
  const [tasks, setTasks] = useState<SchedulerTaskView[]>([]);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [events, setEvents] = useState<Record<string, SchedulerEventView[]>>({});
  const [messageApi, contextHolder] = message.useMessage();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const list = await listSchedulerTasks({
        ...(stateFilter === undefined ? {} : { state: stateFilter }),
        ...(projectId === undefined ? {} : { projectId }),
      }, signal);
      if (mounted.current && !signal?.aborted) { setTasks(list); setLoadError(''); }
    } catch (error) {
      if (signal?.aborted) return;
      if (mounted.current) setLoadError(error instanceof ApiError ? error.message : '调度状态读取失败');
    }
  }, [stateFilter, projectId]);

  useEffect(() => {
    const controller = new AbortController();
    getProjects(controller.signal).then(list => {
      if (mounted.current && !controller.signal.aborted) setProjects(list);
    }).catch(() => undefined);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = setInterval(() => void refresh(), 3_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [refresh]);

  // The expanded task's event timeline loads with it and refreshes on every poll of the list.
  useEffect(() => {
    if (expanded === null) return;
    const controller = new AbortController();
    getSchedulerTask(expanded, controller.signal).then(detail => {
      if (controller.signal.aborted || !mounted.current) return;
      setEvents(previous => ({ ...previous, [expanded]: detail.events }));
    }).catch(() => undefined);
    return () => controller.abort();
  }, [expanded, tasks]);

  const act = async (taskId: string, move:
    (id: string, signal?: AbortSignal) => Promise<SchedulerTaskView>, label: string): Promise<void> => {
    setBusy(`${taskId}:${label}`);
    setActionError('');
    try {
      await move(taskId);
      await refresh();
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : `${label}失败`);
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  // REQ-48:删除一个终态调度任务（决策事件随之级联），或按当前时刻批量清理全部终态任务。
  // 进行中的任务没有入口，也不进入批量集合；409 拒绝由 client 翻译成可读文案。
  const remove = async (taskId: string): Promise<void> => {
    setBusy(`${taskId}:删除`);
    setActionError('');
    try {
      await deleteSchedulerTask(taskId);
      if (!mounted.current) return;
      if (expanded === taskId) setExpanded(null);
      await refresh();
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '删除失败');
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  const purge = async (): Promise<void> => {
    setBusy('purge');
    setActionError('');
    try {
      const deleted = await purgeSchedulerTasks(new Date().toISOString());
      if (!mounted.current) return;
      void messageApi.success(`已清理 ${deleted} 条`);
      await refresh();
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '清理失败');
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  const buttons = (task: SchedulerTaskView): ReactNode => {
    const busyCheck = (label: string) => busy === `${task.id}:${label}`;
    const items: ReactNode[] = [];
    if (task.state === 'paused') {
      items.push(
        <Button key="resume" size="small" aria-label={`继续调度任务 ${task.id.slice(0, 8)}`}
          disabled={busyCheck('继续')} loading={busyCheck('继续')}
          onClick={() => void act(task.id, resumeSchedulerTask, '继续')}>继续</Button>);
    }
    if (['runnable', 'blocked'].includes(task.state)) {
      items.push(
        <Button key="pause" size="small" aria-label={`暂停调度任务 ${task.id.slice(0, 8)}`}
          disabled={busyCheck('暂停')} loading={busyCheck('暂停')}
          onClick={() => void act(task.id, pauseSchedulerTask, '暂停')}>暂停</Button>);
    }
    if (task.state === 'failed') {
      items.push(
        <Button key="retry" size="small" aria-label={`重试调度任务 ${task.id.slice(0, 8)}`}
          disabled={busyCheck('重试')} loading={busyCheck('重试')}
          onClick={() => void act(task.id, retrySchedulerTask, '重试')}>重试</Button>);
    }
    if (!['cancelled', 'completed', 'failed'].includes(task.state)) {
      items.push(
        <Button key="cancel" size="small" danger aria-label={`取消调度任务 ${task.id.slice(0, 8)}`}
          disabled={busyCheck('取消')} loading={busyCheck('取消')}
          onClick={() => void act(task.id, cancelSchedulerTask, '取消')}>取消</Button>);
    }
    // REQ-48:终态任务的删除入口——决策事件随之级联，调度轮次不受影响。
    if (['failed', 'cancelled', 'completed'].includes(task.state)) {
      items.push(
        <ConfirmAction key="delete" size="small" danger label="删除" okText="确认删除"
          title={`确认删除调度任务 ${task.id.slice(0, 8)}？`}
          description="删除该终态任务及其决策事件，调度轮次不受影响，不可恢复。"
          ariaLabel={`删除调度任务 ${task.id.slice(0, 8)}`}
          disabled={busyCheck('删除')} loading={busyCheck('删除')}
          onConfirm={() => void remove(task.id)} />);
    }
    return items.length > 0 ? <Space size={4} wrap>{items}</Space> : <Text type="secondary">—</Text>;
  };

  const expandedTask = tasks.find(task => task.id === expanded);
  const timeline = expanded !== null ? events[expanded] : undefined;

  return <>{contextHolder}<Card size="small" aria-label="跨项目调度状态"
    title={<Space size={8}>跨项目调度 <Tag>WB-018 · 调度状态与决策</Tag></Space>}
    extra={<Space size={8}>
      <ConfirmAction size="small" danger label="清理终态任务" okText="确认清理"
        title="确认清理终态调度任务？"
        description="删除全部终态（失败/已取消/完成）任务及其决策事件，进行中的任务不受影响，按当前时刻截断。"
        ariaLabel="清理终态任务" loading={busy === 'purge'} disabled={busy === 'purge'}
        onConfirm={() => void purge()} />
      <Button size="small" aria-label="刷新调度状态" onClick={() => void refresh()}>刷新</Button>
    </Space>}>
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Space wrap size={10} aria-label="调度筛选">
        <Select style={{ minWidth: 200 }} placeholder="全部项目" aria-label="按项目筛选调度任务" allowClear
          value={projectId} onChange={value => setProjectId(value)}
          options={projects.map(project => ({ value: project.id, label: `${project.name}（${project.slug}）` }))} />
        <Select style={{ minWidth: 150 }} placeholder="全部调度状态" aria-label="按调度状态筛选" allowClear
          value={stateFilter} onChange={value => setStateFilter(value)}
          options={SCHEDULER_STATE_FILTERS.map(state => ({
            value: state, label: SCHEDULER_STATE_TAG[state].text,
          }))} />
        <Text type="secondary" style={{ fontSize: 12 }}>
          <Text strong>{tasks.length}</Text> 个调度任务 ·{' '}
          <Text strong>{tasks.filter(task => task.state === 'running').length}</Text> 调度执行中 ·{' '}
          <Text strong>{tasks.filter(task => task.state === 'blocked').length}</Text> 已阻塞
        </Text>
      </Space>
      {loadError && <Alert type="error" showIcon message={loadError} />}
      {actionError && <Alert type="warning" showIcon message={actionError} role="alert"
        aria-label="调度操作失败提示" closable onClose={() => setActionError('')} />}
      <Table aria-label="调度任务列表" rowKey="id" size="small"
        dataSource={tasks} pagination={false}
        locale={{ emptyText: '当前没有已提交的调度任务' }}
        expandable={{
          expandedRowKeys: expanded === null ? [] : [expanded],
          onExpand: (expandedRow, task) => setExpanded(expandedRow ? (task as SchedulerTaskView).id : null),
          expandedRowRender: () => <Space direction="vertical" size={8} style={{ width: '100%' }}>
            {expandedTask !== null && expandedTask !== undefined && <>
              <Space wrap size={12}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  快照 sha256 <Text style={{ ...MONO, fontSize: 12 }}>
                    {expandedTask.dag_snapshot_sha256.slice(0, 12)}…</Text></Text>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  派发尝试 <Text strong>{expandedTask.attempt_count}</Text> 次</Text>
                {expandedTask.workflow_run_id !== null && <Text type="secondary" style={{ fontSize: 12 }}>
                  运行 <Text style={{ ...MONO, fontSize: 12 }}>{expandedTask.workflow_run_id.slice(0, 8)}</Text></Text>}
              </Space>
              <Table aria-label="调度决策事件时间线" rowKey="id" size="small"
                dataSource={timeline ?? []} pagination={false}
                locale={{ emptyText: '暂无事件' }}
                columns={[
                  { title: '时间', key: 'time', width: 100,
                    render: (_, event: SchedulerEventView) =>
                      <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>
                        {new Date(event.created_at).toLocaleTimeString('zh-CN', { hour12: false })}</Text> },
                  { title: '决策', key: 'action', width: 100,
                    render: (_, event: SchedulerEventView) => {
                      const tone = ACTION_TONE[event.action];
                      return tone === undefined
                        ? <Text strong style={{ fontSize: 12 }}>{ACTION_TEXT[event.action] ?? event.action}</Text>
                        : <Text type={tone} strong style={{ fontSize: 12 }}>
                            {ACTION_TEXT[event.action] ?? event.action}</Text>;
                    } },
                  { title: '操作者', key: 'actor', width: 110,
                    render: (_, event: SchedulerEventView) =>
                      <Text type="secondary" style={{ fontSize: 12 }}>{event.actor}</Text> },
                  { title: '原因', key: 'reason', ellipsis: { showTitle: true },
                    render: (_, event: SchedulerEventView) =>
                      event.reason === null
                        ? <Text type="secondary">—</Text>
                        : <Text type="warning" style={{ fontSize: 12 }}>{event.reason}</Text> },
                  { title: '决策细节（API 原文）', key: 'detail', ellipsis: { showTitle: true },
                    render: (_, event: SchedulerEventView) =>
                      <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>{detailSummary(event.detail)}</Text> },
                ]} />
            </>}
          </Space>,
        }}
        columns={[
          { title: '项目', key: 'project', width: 150,
            render: (_, task: SchedulerTaskView) =>
              <Text style={{ fontSize: 13 }}>{task.project_name}
                <Text type="secondary" style={{ fontSize: 12 }}>（{task.project_slug}）</Text></Text> },
          { title: '优先级', key: 'priority', width: 76,
            render: (_, task: SchedulerTaskView) =>
              <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>{task.priority}</Text> },
          { title: '调度状态', key: 'state', width: 110,
            render: (_, task: SchedulerTaskView) =>
              <Tag color={SCHEDULER_STATE_TAG[task.state].color}>{SCHEDULER_STATE_TAG[task.state].text}</Tag> },
          { title: '阻塞原因', key: 'reason', ellipsis: { showTitle: true },
            render: (_, task: SchedulerTaskView) =>
              task.blocked_reason === null
                ? <Text type="secondary">—</Text>
                : <Text type="warning" style={{ fontSize: 12 }}>{task.blocked_reason}</Text> },
          { title: '提交时间', key: 'created', width: 100,
            render: (_, task: SchedulerTaskView) =>
              <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>
                {new Date(task.created_at).toLocaleTimeString('zh-CN', { hour12: false })}</Text> },
          { title: '操作', key: 'actions', width: 220, render: (_, task: SchedulerTaskView) => buttons(task) },
        ]} />
    </Space>
  </Card></>;
}
