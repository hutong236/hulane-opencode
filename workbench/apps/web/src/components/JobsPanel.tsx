import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, message as antdMessage, Select, Space, Table, Tag, Typography } from 'antd';
import {
  ApiError, cancelJob, deleteJob, enqueueEchoJob, getJob, getProjects, listJobs, purgeJobs,
  type JobAttemptView, type JobView, type RegisteredProject,
} from '../api/client';
import { ConfirmAction } from './UiPrimitives';

const { Text, Paragraph } = Typography;

export const STATE_TAG: Record<string, { text: string; color: string }> = {
  pending: { text: '待执行', color: 'orange' },
  running: { text: '执行中', color: 'processing' },
  waiting_approval: { text: '待审批', color: 'gold' },
  succeeded: { text: '已成功', color: 'green' },
  failed: { text: '已失败', color: 'red' },
  cancelled: { text: '已取消', color: 'default' },
  needs_attention: { text: '需人工处理', color: 'volcano' },
};
const OUTCOME_TEXT: Record<string, string> = {
  succeeded: '成功', failed: '失败', lease_expired: '租约过期', cancelled: '取消',
};
const STATE_FILTERS = ['pending', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'needs_attention'];

/**
 * The jobs view of WB-012: what the standalone Worker is doing, polled from the database the Worker shares —
 * the page is a window, not the owner. An echo job proves the loop end to end: enqueue, watch it leave, watch
 * the result come back; a gate-paused job is approved here, a running one asked to stop.
 */
export function JobsPanel() {
  const [failed, setFailed] = useState(false);
  const [rows, setRows] = useState<JobView[]>([]);
  const [message, setMessage] = useState('');
  const [projects, setProjects] = useState<RegisteredProject[]>([]);
  const [pickedProject, setPickedProject] = useState<string | undefined>();
  const [states, setStates] = useState<string[]>([]);
  const [busy, setBusy] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [attempts, setAttempts] = useState<Record<string, JobAttemptView[]>>({});
  const [messageApi, contextHolder] = antdMessage.useMessage();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const list = await listJobs({
        ...(states.length > 0 ? { states: states.join(',') } : {}),
      }, signal);
      if (mounted.current && !signal?.aborted) { setRows(list); setFailed(false); setMessage(''); }
    } catch (error) {
      if (signal?.aborted) return;
      if (mounted.current) { setFailed(true); setMessage(error instanceof ApiError ? error.message : '任务列表读取失败'); }
    }
  }, [states]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    getProjects(controller.signal).then(list => {
      if (mounted.current && !controller.signal.aborted) setProjects(list);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [refresh]);

  // The Worker works while this page is closed: a light poll keeps the list current while it is open.
  useEffect(() => {
    const timer = setInterval(() => { void refresh(); }, 3_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const enqueueEcho = async (): Promise<void> => {
    if (pickedProject === undefined) return;
    setBusy('echo');
    setMessage('');
    try {
      await enqueueEchoJob({ projectId: pickedProject, payload: { from: '页面', at: new Date().toISOString() } });
      if (!mounted.current) return;
      await refresh();
    } catch (error) {
      if (mounted.current) setMessage(error instanceof ApiError ? error.message : '入队失败，请重试');
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  const act = async (job: JobView, run: () => Promise<JobView>): Promise<void> => {
    setBusy(job.id);
    setMessage('');
    try {
      await run();
      if (!mounted.current) return;
      await refresh();
    } catch (error) {
      if (mounted.current) setMessage(error instanceof ApiError ? error.message : '操作失败，请重试');
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  // REQ-48:删除一个终态任务（尝试记录与事件流随之级联），或按当前时刻批量清理全部终态任务。
  // 进行中的任务没有删除入口，也不进入批量集合；409 拒绝由 client 翻译成可读文案。
  const remove = async (job: JobView): Promise<void> => {
    setBusy(job.id);
    setMessage('');
    try {
      await deleteJob(job.id);
      if (!mounted.current) return;
      if (expanded === job.id) setExpanded(null);
      await refresh();
    } catch (error) {
      if (mounted.current) setMessage(error instanceof ApiError ? error.message : '删除失败，请重试');
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  const purge = async (): Promise<void> => {
    setBusy('purge');
    setMessage('');
    try {
      const deleted = await purgeJobs(new Date().toISOString());
      if (!mounted.current) return;
      void messageApi.success(`已清理 ${deleted} 条`);
      await refresh();
    } catch (error) {
      if (mounted.current) setMessage(error instanceof ApiError ? error.message : '清理失败，请重试');
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  const toggleDetail = async (job: JobView): Promise<void> => {
    if (expanded === job.id) { setExpanded(null); return; }
    setExpanded(job.id);
    try {
      const detail = await getJob(job.id);
      if (mounted.current) setAttempts(current => ({ ...current, [job.id]: detail.attempts }));
    } catch { if (mounted.current) setAttempts(current => ({ ...current, [job.id]: [] })); }
  };

  return <>{contextHolder}<Card title="执行任务" extra={
    <Space size="small" wrap>
      <Select style={{ width: 220 }} placeholder="项目（echo 入队用）" aria-label="选择 echo 项目"
        value={pickedProject} onChange={value => setPickedProject(value)} allowClear
        options={projects.map(project => ({ value: project.id, label: `${project.name}（${project.slug}）` }))} />
      <Button type="primary" aria-label="入队 echo 任务" loading={busy === 'echo'}
        disabled={pickedProject === undefined} onClick={() => void enqueueEcho()}>入队 echo 任务</Button>
      <ConfirmAction label="清理已完成/已取消作业" okText="确认清理" danger
        title="确认清理终态任务？"
        description="删除全部终态（已成功/已失败/已取消）任务及其尝试记录与事件流，按当前时刻截断，不可恢复。"
        ariaLabel="清理已完成/已取消作业" loading={busy === 'purge'} disabled={busy === 'purge'}
        onConfirm={() => void purge()} />
      <Button aria-label="刷新任务列表" onClick={() => void refresh()}>刷新</Button>
    </Space>
  }>
    <Space direction="vertical" size="small" style={{ width: '100%' }}>
      <Text type="secondary">
        任务由独立 Worker 进程执行（与工作台共享数据库，不经 HTTP）：关闭本页面任务仍在跑。
        echo 是内置演示任务；真实执行类任务随执行阶段接入。
      </Text>
      <Select mode="multiple" style={{ width: '100%' }} placeholder="按状态筛选…" aria-label="状态筛选"
        value={states} onChange={value => setStates(value)}
        options={STATE_FILTERS.map(state => ({ value: state, label: STATE_TAG[state]?.text ?? state }))} />
      {failed && message && <Alert type="error" showIcon message={message} />}
      {/* REQ-48:行级操作（删除/取消/入队）的失败也必须可见——终态删除被 409 拒绝时这里给出原因。 */}
      {!failed && message && <Alert type="warning" showIcon message={message} closable
        onClose={() => setMessage('')} />}
      <Table aria-label="任务列表" rowKey="id" size="small" dataSource={rows} pagination={{ pageSize: 10 }}
        onRow={record => ({ onClick: () => void toggleDetail(record) })}
        columns={[
          { title: '任务', dataIndex: 'kind', key: 'kind' },
          { title: '项目', dataIndex: 'project_name', key: 'project' },
          { title: '状态', key: 'state', render: (_, row: JobView) => <Tag color={STATE_TAG[row.state]?.color}>
            {STATE_TAG[row.state]?.text ?? row.state}{row.cancellation_requested ? '（取消请求中）' : ''}
          </Tag> },
          { title: '尝试', key: 'attempts', render: (_, row: JobView) => `${row.attempt_count}/${row.max_attempts}` },
          { title: '结果', key: 'result', render: (_, row: JobView) => row.error !== null
            ? <Text type="danger" style={{ fontSize: 12 }}>{row.error.slice(0, 60)}</Text>
            : row.result !== null ? <Text style={{ fontSize: 12 }}>{JSON.stringify(row.result).slice(0, 60)}</Text>
            : <Text type="secondary" style={{ fontSize: 12 }}>—</Text> },
          { title: '操作', key: 'actions', render: (_, row: JobView) => <Space size="small">
            {(row.state === 'pending' || row.state === 'running') &&
              <Button size="small" danger aria-label={`取消任务 ${row.kind}`} loading={busy === row.id}
                onClick={event => { event.stopPropagation(); void act(row, () => cancelJob(row.id)); }}>取消</Button>}
            {/* REQ-7 收口:裸批准按钮已移除——等待审批的作业只能经 /approvals 的受控核验通道恢复。 */}
            {row.state === 'waiting_approval' &&
              <Text type="secondary" style={{ fontSize: 12 }}>经人工审批中心恢复</Text>}
            {/* REQ-48:终态任务的删除入口；点击不触发行的展开。 */}
            {['succeeded', 'failed', 'cancelled'].includes(row.state) &&
              <span onClick={event => event.stopPropagation()}>
                <ConfirmAction size="small" danger label="删除" okText="确认删除"
                  title={`确认删除任务 ${row.kind}？`}
                  description="删除该终态任务及其尝试记录与事件流，不可恢复。"
                  ariaLabel={`删除任务 ${row.kind}`} loading={busy === row.id} disabled={busy === row.id}
                  onConfirm={() => void remove(row)} />
              </span>}
          </Space> },
        ]}
        expandable={{
          expandedRowKeys: expanded === null ? [] : [expanded],
          rowExpandable: () => true,
          expandedRowRender: row => <Space direction="vertical" size={0} aria-label={`任务历史 ${row.kind}`}>
            <Paragraph style={{ fontSize: 12, marginBottom: 2 }}>
              幂等键：{row.idempotency_key} · 创建于 {new Date(row.created_at).toLocaleString()}
              {row.next_run_at !== null ? ` · 下次尝试 ${new Date(row.next_run_at).toLocaleString()}` : ''}
            </Paragraph>
            {(attempts[row.id] ?? []).map(attempt => <Paragraph key={attempt.id} style={{ fontSize: 12, marginBottom: 0 }}>
              {new Date(attempt.started_at).toLocaleString()} · {attempt.worker_id} ·{' '}
              {attempt.finished_at === null ? '进行中' : OUTCOME_TEXT[attempt.outcome ?? ''] ?? attempt.outcome}
              {attempt.error !== null ? ` · ${attempt.error.slice(0, 80)}` : ''}
            </Paragraph>)}
            {(attempts[row.id] ?? []).length === 0 && <Text type="secondary" style={{ fontSize: 12 }}>无尝试记录</Text>}
          </Space>,
        }} />
    </Space>
  </Card></>;
}
