import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Alert, Badge, Button, Card, Col, Collapse, Empty, message, Row, Select, Space, Table, Tag, Tree, Typography } from 'antd';
import type { DataNode } from 'antd/es/tree';
import {
  ApiError, getJob, getProjects, getWorkflowRun, listJobs, listRunEvents, listWorkflowRuns,
  purgeExecutionEvents, streamRunEvents,
  type EventStreamStatus, type ExecutionEventView, type JobAttemptView, type JobView,
  type RegisteredProject, type WorkflowRunRow, type WorkflowStepRow,
} from '../api/client';
import { ConfirmAction } from './UiPrimitives';
import { JobsPanel, STATE_TAG } from './JobsPanel';
import { RUN_TAG, STEP_TAG, WorkflowRunsPanel } from './WorkflowRunsPanel';

const { Text } = Typography;

/** The step kinds the frozen Hulane template walks, in the words the page shows. */
const KIND_TEXT: Record<string, string> = {
  intake: '需求接收', design: '方案设计', code: '编码实现', test: '测试验证', review: '评审把关',
  gate: '人工审批门禁', condition: '条件判断', worktree: '工作树', pr_evidence: 'PR 证据',
};

/** Every event type the pipeline appends (worker, opencode, engine, human), in the page's words. */
const EVENT_TEXT: Record<string, string> = {
  job_claimed: '任务认领', job_succeeded: '任务成功', job_failed: '任务失败', job_waiting_approval: '等待审批',
  server_started: '服务就绪', agent_verified: 'Agent 校验', session_started: '会话建立',
  prompt_sent: '提示词写入', tool_call: '工具调用', answer_received: '回答接收',
  run_created: '运行创建', run_succeeded: '运行成功', step_started: '步骤开始', step_succeeded: '步骤完成',
  step_failed: '步骤失败', step_skipped: '条件跳过', gate_requested: '门禁待批',
  gate_approved: '门禁批准', gate_rejected: '门禁拒绝',
};

/** Events whose arrival is good or bad news get their tone from the shared status vocabulary. */
const EVENT_TONE: Record<string, 'success' | 'danger'> = {
  job_succeeded: 'success', run_succeeded: 'success', step_succeeded: 'success', answer_received: 'success',
  job_failed: 'danger', step_failed: 'danger', gate_rejected: 'danger',
};

/** The source of an event, as a colored chip: the four sources the pipeline writes today. */
const SOURCE_PRESET: Record<string, { color?: string; status?: 'default' }> = {
  worker: { color: 'blue' }, opencode: { color: 'green' }, engine: { status: 'default' }, human: { color: 'gold' },
};

const STATE_FILTERS = ['pending', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'needs_attention'];

/**
 * The task tree's own words for a job's state. The same job is rendered twice on this page — once here, once
 * in the jobs panel below (which keeps its own `STATE_TAG` words untouched) — and the acceptance flows count
 * page-wide texts, so the two views must not share a tag word. Colors stay the shared palette.
 */
const TREE_JOB_TEXT: Record<string, string> = {
  pending: '排队中', running: '推进中', waiting_approval: '等人工', succeeded: '已完成',
  failed: '失败', cancelled: '已终止', needs_attention: '需关注',
};

const MONO: CSSProperties = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' };
/** The task tree's four columns: 名称 / 状态 / 耗时 / 等待原因. */
const TREE_GRID: CSSProperties = {
  display: 'grid', gridTemplateColumns: 'minmax(0,1fr) 86px 52px minmax(0,118px)', gap: 8, alignItems: 'center',
};

type Selection =
  | { kind: 'run'; runId: string }
  | { kind: 'job'; jobId: string }
  | null;

type StreamStatusState =
  | { status: 'live'; lastSeq: number }
  | { status: 'reconnecting'; attempt: number; lastSeq: number }
  | { status: 'closed'; lastSeq: number }
  | { status: 'idle' };

const formatDuration = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

/** A started thing's wall-clock span, ticking while it is not finished yet. */
const spanOf = (start: string | null, end: string | null, now: number): string | null =>
  start === null ? null : formatDuration((end === null ? now : Date.parse(end)) - Date.parse(start));

const jobDuration = (attempts: JobAttemptView[] | undefined, now: number): string | null => {
  const last = attempts?.at(-1);
  if (last === undefined) return null;
  return spanOf(last.started_at, last.finished_at, now);
};

/** A short, human line about what a payload carries — never the raw JSON dump first. */
function payloadSummary(event: ExecutionEventView): string {
  const p = event.payload;
  switch (event.event_type) {
    case 'tool_call':
      return `${String(p.name ?? '工具')} · ${String(p.status ?? '')} · 输入 ${JSON.stringify(p.input ?? {}).slice(0, 80)} · 输出 ${String(p.output ?? '').slice(0, 80)}`;
    case 'prompt_sent':
      return `指令 ${String(p.instruction_chars ?? '?')} 字符（原文不落事件）`;
    case 'answer_received':
      return `回答 ${String(p.answer_chars ?? '?')} 字符 · ${formatDuration(Number(p.duration_ms ?? 0))}`;
    case 'job_failed':
      return String(p.error ?? p.reason ?? '');
    case 'job_claimed':
      return `${String(p.project_slug ?? '')} · 尝试 ${String(p.attempt ?? '?')} · ${String(p.worker ?? '')}`;
    case 'job_succeeded':
      return `耗时 ${formatDuration(Number(p.duration_ms ?? 0))}`;
    case 'session_started':
      return `会话 ${String(p.session_id ?? '').slice(0, 24)} · Agent ${String(p.agent ?? '')}`;
    case 'server_started':
      return `启动 ${formatDuration(Number(p.duration_ms ?? 0))} · 尝试 ${String(p.attempt ?? '?')}`;
    case 'agent_verified':
      return `${String(p.agent ?? '')} 只读已核验`;
    case 'job_waiting_approval':
      return String(p.reason ?? '等待人工审批');
    default: {
      const flat = Object.entries(p).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(' · ');
      return flat.length > 0 ? flat.slice(0, 160) : '{}';
    }
  }
}

function SourceChip({ source }: { source: string }) {
  const preset = SOURCE_PRESET[source];
  return preset?.color !== undefined
    ? <Badge color={preset.color} text={<Text style={{ fontSize: 12 }}>{source}</Text>} />
    : <Badge status="default" text={<Text style={{ fontSize: 12 }}>{source}</Text>} />;
}

/** The four columns one tree row shows, whatever the level. */
function TreeRow(props: { label: ReactNode; status: ReactNode; duration: string; wait: ReactNode }) {
  return <span style={{ ...TREE_GRID, width: '100%' }}>
    <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{props.label}</span>
    <span>{props.status}</span>
    <span style={{ textAlign: 'right' }}>{props.duration === '' ? <Text type="secondary">—</Text>
      : <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>{props.duration}</Text>}</span>
    <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{props.wait}</span>
  </span>;
}

/**
 * The /runs monitoring page of WB-014: a command bar (filters, counts, the stream's connection state), the task
 * tree (运行 → 步骤 → 作业) on the left and the live execution event stream on the right, with a failed job's
 * localization box. Everything here is read from the real API — the runs and jobs the database holds and the
 * events the pipeline appended — nothing on this page is demo data. The previous panels stay below, folded.
 */
export function RunMonitorPanel() {
  const [projects, setProjects] = useState<RegisteredProject[]>([]);
  const [projectId, setProjectId] = useState<string | undefined>();
  const [statusFilter, setStatusFilter] = useState<string | undefined>();
  const [runs, setRuns] = useState<WorkflowRunRow[]>([]);
  const [jobs, setJobs] = useState<JobView[]>([]);
  const [loadError, setLoadError] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const [expandedKeys, setExpandedKeys] = useState<React.Key[]>([]);
  const [runDetails, setRunDetails] = useState<Record<string, { steps: WorkflowStepRow[] }>>({});
  const [jobAttempts, setJobAttempts] = useState<Record<string, JobAttemptView[]>>({});
  const [selection, setSelection] = useState<Selection>(null);
  const [events, setEvents] = useState<Map<number, ExecutionEventView>>(new Map());
  const [eventTotal, setEventTotal] = useState<number | null>(null);
  const [stream, setStream] = useState<StreamStatusState>({ status: 'idle' });
  const [retryNonce, setRetryNonce] = useState(0);
  // REQ-48:执行事件的历史清理——事件流没有单条删除（避免 seq 空洞），批量按当前时刻截断。
  const [purging, setPurging] = useState(false);
  const [purgeError, setPurgeError] = useState('');
  const [messageApi, contextHolder] = message.useMessage();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const [runList, jobList] = await Promise.all([
        listWorkflowRuns(projectId === undefined ? {} : { projectId }, signal),
        listJobs(projectId === undefined ? {} : { projectId }, signal),
      ]);
      if (mounted.current && !signal?.aborted) {
        setRuns(runList);
        setJobs(jobList);
        setLoadError('');
      }
    } catch (error) {
      if (signal?.aborted) return;
      if (mounted.current) setLoadError(error instanceof ApiError ? error.message : '监控数据读取失败');
    }
  }, [projectId]);

  useEffect(() => {
    const controller = new AbortController();
    getProjects(controller.signal).then(list => {
      if (mounted.current && !controller.signal.aborted) setProjects(list);
    }).catch(() => undefined);
    return () => controller.abort();
  }, []);

  // The Worker works while the page is closed; the same light poll as the other panels keeps this one honest.
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = setInterval(() => {
      void refresh();
      setNow(Date.now());
    }, 3_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [refresh]);

  // A run that is alive opens itself, so the tree answers with the interesting part from the first paint; the
  // jobs that belong to no run (the queue's standalone work) open with it — they are the usual subjects here.
  useEffect(() => {
    setExpandedKeys(previous => {
      if (previous.length > 0) return previous;
      const alive = runs.filter(run => !['succeeded', 'failed', 'cancelled'].includes(run.status));
      const keys: React.Key[] = (alive.length > 0 ? alive : runs).slice(0, 2).map(run => `run:${run.id}`);
      if (jobs.some(job => job.workflow_run_id === null)) keys.push('jobs-unlinked');
      return keys;
    });
  }, [runs, jobs]);

  // An expanded run loads its steps; the jobs under it load their attempts, for 耗时 and 等待原因.
  useEffect(() => {
    const controller = new AbortController();
    for (const key of expandedKeys) {
      const runId = String(key).startsWith('run:') ? String(key).slice(4) : null;
      if (runId === null || runDetails[runId] !== undefined) continue;
      getWorkflowRun(runId).then(detail => {
        if (controller.signal.aborted || !mounted.current) return;
        setRunDetails(previous => ({ ...previous, [runId]: { steps: detail.steps } }));
        const linked = jobs.filter(job => job.workflow_run_id === runId);
        for (const job of linked) {
          if (jobAttempts[job.id] !== undefined) continue;
          getJob(job.id).then(loaded => {
            if (controller.signal.aborted || !mounted.current) return;
            setJobAttempts(previous => ({ ...previous, [job.id]: loaded.attempts }));
          }).catch(() => undefined);
        }
      }).catch(() => undefined);
    }
    return () => controller.abort();
  }, [expandedKeys, runs, runDetails, jobAttempts, jobs]);

  // The selected tree node's stream: the backlog replays first, then new events arrive as they are appended.
  const selectionKey = selection === null ? '' :
    selection.kind === 'run' ? `run:${selection.runId}` : `job:${selection.jobId}`;
  useEffect(() => {
    if (selection === null) return;
    const controller = new AbortController();
    const target = selection.kind === 'run' ? { runId: selection.runId } : { jobId: selection.jobId };
    setEvents(new Map());
    setEventTotal(null);
    setStream({ status: 'reconnecting', attempt: 0, lastSeq: 0 });
    listRunEvents(target, 0, 200, controller.signal).then(page => {
      if (controller.signal.aborted || !mounted.current) return;
      setEventTotal(page.total);
      setEvents(previous => {
        const next = new Map(previous);
        for (const event of page.events) next.set(event.seq, event);
        return next;
      });
    }).catch(() => undefined);
    streamRunEvents(target, {
      signal: controller.signal,
      onEvent: event => {
        if (controller.signal.aborted || !mounted.current) return;
        setEvents(previous => new Map(previous).set(event.seq, event));
        setStream(previous => ({
          ...previous, lastSeq: 'lastSeq' in previous ? Math.max(previous.lastSeq, event.seq) : event.seq,
        }));
      },
      onStatus: (status, meta) => {
        if (controller.signal.aborted || !mounted.current) return;
        setStream(status === 'live' ? { status: 'live', lastSeq: meta.lastSeq }
          : status === 'reconnecting' ? { status: 'reconnecting', attempt: meta.attempt, lastSeq: meta.lastSeq }
          : { status: 'closed', lastSeq: meta.lastSeq });
      },
    });
    return () => controller.abort();
  }, [selectionKey, retryNonce]); // eslint-disable-line react-hooks/exhaustive-deps

  // The stream's total is cheap to keep current: one event is enough to read the counter.
  useEffect(() => {
    if (selection === null) return;
    const target = selection.kind === 'run' ? { runId: selection.runId } : { jobId: selection.jobId };
    const timer = setInterval(() => {
      void listRunEvents(target, 0, 1).then(page => {
        if (mounted.current) setEventTotal(page.total);
      }).catch(() => undefined);
    }, 3_000);
    return () => clearInterval(timer);
  }, [selectionKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const stats = useMemo(() => {
    const running = jobs.filter(job => job.state === 'running').length +
      runs.filter(run => run.status === 'running').length;
    const waiting = jobs.filter(job => job.state === 'waiting_approval').length +
      runs.filter(run => run.status === 'waiting_approval').length;
    const failed = jobs.filter(job => job.state === 'failed').length +
      runs.filter(run => run.status === 'failed').length;
    return { running, waiting, failed };
  }, [jobs, runs]);

  // REQ-48:清理当前时刻之前落库的全部执行事件（跨所有流）。清空后新事件从 seq 1 重新编号，
  // 当前选中的流立即重放；失败显示 API 已翻译的原因。
  const purgeEvents = async (): Promise<void> => {
    setPurging(true);
    setPurgeError('');
    try {
      const deleted = await purgeExecutionEvents(new Date().toISOString());
      if (!mounted.current) return;
      void messageApi.success(`已清理 ${deleted} 条事件`);
      setEvents(new Map());
      setEventTotal(null);
      setRetryNonce(value => value + 1);
    } catch (error) {
      if (mounted.current) setPurgeError(error instanceof ApiError ? error.message : '清理失败，请重试');
    } finally {
      if (mounted.current) setPurging(false);
    }
  };

  const treeData: DataNode[] = useMemo(() => {
    const statuses = statusFilter === undefined ? null : [statusFilter];
    const jobNode = (job: JobView, withFailBox: boolean): DataNode => {
      const duration = jobDuration(jobAttempts[job.id], now);
      const wait = job.state === 'waiting_approval'
        ? <Text type="warning" style={{ fontSize: 12 }}>等人工</Text>
        : job.state === 'failed' && job.error !== null
          ? <Text type="danger" style={{ fontSize: 12 }}>{job.error.slice(0, 24)}</Text>
          : <Text type="secondary">—</Text>;
      const children: DataNode[] = [];
      if (withFailBox && job.state === 'failed') {
        // The failed job's localization: which project, which job, which run — and why, in words.
        children.push({
          key: `fail:${job.id}`, selectable: false, title:
            <Alert type="error" showIcon aria-label={`失败定位 ${job.id}`}
              message={<Text strong style={{ fontSize: 12 }}>失败定位</Text>}
              description={<Space direction="vertical" size={0}>
                <Text style={{ fontSize: 12 }}>{job.project_name}（{job.project_slug}）· 作业 {job.id.slice(0, 8)}
                  {job.workflow_run_id !== null ? <> · 运行 {job.workflow_run_id.slice(0, 8)}</> : null}</Text>
                <Text style={{ fontSize: 12 }}>{job.error ?? ''}</Text>
              </Space>} />,
        });
      }
      return {
        key: `job:${job.id}`, title:
          <TreeRow
            label={<Space size={4}><Text style={{ fontSize: 13 }}>作业 {job.kind}</Text>
              <Tag style={{ fontSize: 11, lineHeight: '16px', marginInlineEnd: 0 }}>{job.project_name}</Tag></Space>}
            status={<Tag color={STATE_TAG[job.state]?.color}>{TREE_JOB_TEXT[job.state] ?? job.state}</Tag>}
            duration={duration ?? ''} wait={wait} />,
        children: children.length > 0 ? children : undefined,
      };
    };
    const nodes: DataNode[] = [];
    for (const run of runs) {
      if (statuses !== null && !statuses.includes(run.status)) continue;
      const steps = runDetails[run.id]?.steps ?? [];
      const linked = jobs.filter(job => job.workflow_run_id === run.id &&
        (statuses === null || statuses.includes(job.state)));
      const children: DataNode[] = steps.map(step => ({
        key: `step:${step.id}`, title:
          <TreeRow
            label={<Text style={{ fontSize: 13 }}>{step.step_key} · {KIND_TEXT[step.kind] ?? step.kind}</Text>}
            status={<Tag color={STEP_TAG[step.status]?.color ?? 'default'}>
              {STEP_TAG[step.status]?.text ?? step.status}</Tag>}
            duration={spanOf(step.started_at, step.finished_at, now) ?? ''}
            wait={step.status === 'waiting_approval'
              ? <Text type="warning" style={{ fontSize: 12 }}>等待审批</Text> : <Text type="secondary">—</Text>} />,
      }));
      for (const job of linked) children.push(jobNode(job, true));
      nodes.push({
        key: `run:${run.id}`, title:
          <TreeRow
            label={<Text strong style={{ fontSize: 13 }}>
              运行 {run.id.slice(0, 8)} · {run.definition_name} v{run.definition_version}</Text>}
            status={<Tag color={RUN_TAG[run.status]?.color}>{RUN_TAG[run.status]?.text ?? run.status}</Tag>}
            duration={spanOf(run.started_at, run.finished_at, now) ?? ''}
            wait={run.status === 'waiting_approval'
              ? <Text type="warning" style={{ fontSize: 12 }}>等待审批</Text> : <Text type="secondary">—</Text>} />,
        children,
      });
    }
    const unlinked = jobs.filter(job => job.workflow_run_id === null &&
      (statuses === null || statuses.includes(job.state)));
    if (unlinked.length > 0) {
      nodes.push({
        key: 'jobs-unlinked', title: <Text type="secondary" style={{ fontSize: 13 }}>未关联运行的任务</Text>,
        children: unlinked.map(job => jobNode(job, true)),
      });
    }
    return nodes;
  }, [runs, jobs, runDetails, jobAttempts, statusFilter, now]);

  const onSelect = (keys: readonly React.Key[]): void => {
    const key = keys.at(-1);
    if (typeof key !== 'string') return;
    if (key.startsWith('run:')) setSelection({ kind: 'run', runId: key.slice(4) });
    else if (key.startsWith('job:')) setSelection({ kind: 'job', jobId: key.slice(4) });
    else if (key.startsWith('step:')) {
      const stepId = key.slice(5);
      const run = runs.find(candidate => runDetails[candidate.id]?.steps.some(step => step.id === stepId));
      if (run !== undefined) setSelection({ kind: 'run', runId: run.id });
    }
  };

  const eventRows = useMemo(() =>
    [...events.values()].sort((a, b) => b.seq - a.seq).slice(0, 500), [events]);
  const newestSeq = eventRows[0]?.seq ?? 0;

  const connectionTag = stream.status === 'live'
    ? <Badge status="processing" text="事件流 · 实时" />
    : stream.status === 'reconnecting'
      ? <Badge status="warning" text={`事件流 · 重连中（第 ${stream.attempt} 次）`} />
      : stream.status === 'closed'
        ? <Badge status="error" text="事件流 · 已断开" />
        : <Badge status="default" text="事件流 · 未选择目标" />;

  const streamAlert = stream.status === 'reconnecting'
    ? <Alert type="warning" showIcon role="alert" aria-label="事件流断流提示" style={{ marginBottom: 12 }}
        message={`实时事件流已断开，正在自动重连（第 ${stream.attempt} 次）· 最后接收 seq ${stream.lastSeq}`}
        action={<Button size="small" type="primary" aria-label="立即重试事件流连接"
          onClick={() => setRetryNonce(value => value + 1)}>立即重试</Button>} />
    : stream.status === 'closed'
      ? <Alert type="error" showIcon role="alert" aria-label="事件流断开提示" style={{ marginBottom: 12 }}
          message={`实时事件流已断开 · 最后接收 seq ${stream.lastSeq}`}
          action={<Button size="small" type="primary" aria-label="立即重试事件流连接"
            onClick={() => setRetryNonce(value => value + 1)}>立即重试</Button>} />
      : null;

  return <Space direction="vertical" size={16} style={{ width: '100%' }}>
    {contextHolder}
    <Card size="small" aria-label="筛选与连接状态">
      <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
        <Space wrap size={10} aria-label="筛选">
          <Select style={{ minWidth: 200 }} placeholder="全部项目" aria-label="按项目筛选" allowClear
            value={projectId} onChange={value => setProjectId(value)}
            options={projects.map(project => ({ value: project.id, label: `${project.name}（${project.slug}）` }))} />
          <Select style={{ minWidth: 150 }} placeholder="全部状态" aria-label="按状态筛选" allowClear
            value={statusFilter} onChange={value => setStatusFilter(value)}
            options={STATE_FILTERS.map(state => ({ value: state, label: STATE_TAG[state]?.text ?? state }))} />
          <Text type="secondary" style={{ fontSize: 12 }}>
            <Text strong>{projects.length}</Text> 项目 · <Text strong>{stats.running}</Text> 推进中 ·{' '}
            <Text strong>{stats.waiting}</Text> 等待审批 · <Text strong>{stats.failed}</Text> 已失败
          </Text>
        </Space>
        <Space size={10}>
          {connectionTag}
          <Text type="secondary" style={{ ...MONO, fontSize: 12 }} aria-label="当前时间">
            {new Date(now).toLocaleTimeString('zh-CN', { hour12: false })}
          </Text>
          <ConfirmAction size="small" danger label="清理历史事件" okText="确认清理"
            title="确认清理执行事件历史？"
            description="删除当前时刻之前落库的全部执行事件（跨所有流）；事件流没有单条删除，清空后新事件从 seq 1 重新编号。"
            ariaLabel="清理历史事件" loading={purging} disabled={purging}
            onConfirm={() => void purgeEvents()} />
          <Button size="small" aria-label="刷新监控数据" onClick={() => void refresh()}>刷新</Button>
        </Space>
      </Space>
    </Card>
    {loadError && <Alert type="error" showIcon message={loadError} />}
    {purgeError && <Alert type="warning" showIcon role="alert" message={purgeError} closable
      aria-label="清理历史事件失败提示" onClose={() => setPurgeError('')} />}
    <Row gutter={16}>
      <Col xs={24} xl={10} aria-label="任务树">
        <Card size="small" title={<Space size={8}>任务树 <Tag>运行 → 步骤 → 作业</Tag></Space>}>
          <div style={{ ...TREE_GRID, padding: '0 8px 6px' }} aria-hidden>
            <Text type="secondary" style={{ fontSize: 12 }}>名称</Text>
            <Text type="secondary" style={{ fontSize: 12 }}>状态</Text>
            <Text type="secondary" style={{ fontSize: 12, textAlign: 'right' }}>耗时</Text>
            <Text type="secondary" style={{ fontSize: 12 }}>等待原因</Text>
          </div>
          {treeData.length === 0
            ? <Empty description="当前没有可监控的运行或任务" style={{ padding: '24px 0' }} />
            : <Tree treeData={treeData} blockNode selectable expandedKeys={expandedKeys}
                onExpand={keys => setExpandedKeys([...keys])} onSelect={onSelect}
                aria-label="任务树，运行、步骤与作业" />}
        </Card>
      </Col>
      <Col xs={24} xl={14} aria-label="实时事件流">
        <Card size="small" title={<Space size={8}>实时事件流
          {selection !== null && <Tag>{selection.kind === 'run'
            ? `运行 ${selection.runId.slice(0, 8)}` : `作业 ${selection.jobId.slice(0, 8)}`}</Tag>}
        </Space>}
          extra={<Space size={8}>{connectionTag}
            {stream.status !== 'idle' && <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>
              seq {'lastSeq' in stream ? stream.lastSeq : 0}</Text>}</Space>}>
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            {selection === null &&
              <Text type="secondary">在左侧任务树中选择一个运行或作业，查看它的实时执行事件流。</Text>}
            {selection !== null && streamAlert}
            <Table aria-label="事件流列表，最新事件在上" rowKey="seq" size="small"
              dataSource={eventRows} pagination={false} scroll={{ y: 460 }}
              locale={{ emptyText: selection === null ? '未选择目标' : '暂无事件' }}
              columns={[
                { title: '时间', key: 'time', width: 96,
                  render: (_, event: ExecutionEventView) =>
                    <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>
                      {new Date(event.occurred_at).toLocaleTimeString('zh-CN', { hour12: false })}</Text> },
                { title: 'seq', key: 'seq', width: 64,
                  render: (_, event: ExecutionEventView) =>
                    <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>{event.seq}</Text> },
                { title: '来源', key: 'source', width: 120,
                  render: (_, event: ExecutionEventView) => <SourceChip source={event.source} /> },
                { title: '事件', key: 'event', width: 110,
                  render: (_, event: ExecutionEventView) => {
                    const tone = EVENT_TONE[event.event_type];
                    return tone === undefined
                      ? <Text strong style={{ fontSize: 13 }}>{EVENT_TEXT[event.event_type] ?? event.event_type}</Text>
                      : <Text type={tone} strong style={{ fontSize: 13 }}>
                          {EVENT_TEXT[event.event_type] ?? event.event_type}</Text>;
                  } },
                { title: '载荷摘要（已脱敏）', key: 'payload', ellipsis: { showTitle: true },
                  render: (_, event: ExecutionEventView) =>
                    <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>{payloadSummary(event)}</Text> },
              ]} />
            {selection !== null && <Text type="secondary" style={{ fontSize: 12 }}>
              已加载最近 {eventRows.length} 条{eventTotal !== null ? ` · 共 ${eventTotal} 条` : ''}</Text>}
          </Space>
        </Card>
      </Col>
    </Row>
    {/* Both folded panels open by default, as the prototype's details element does: the echo enqueue controls
      stay reachable on /runs without an extra click, and folding one away remains one click. */}
    <Collapse aria-label="既有面板" defaultActiveKey={['workflow-runs', 'jobs']} items={[
      { key: 'workflow-runs', label: <Space size={8}>工作流运行 <Tag>既有组件 · 含清理入口</Tag></Space>,
        children: <WorkflowRunsPanel /> },
      { key: 'jobs', label: <Space size={8}>执行任务 <Tag>既有组件 · 含清理入口</Tag></Space>,
        children: <JobsPanel /> },
    ]} />
  </Space>;
}
