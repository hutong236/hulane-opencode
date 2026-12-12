import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Input, message as antdMessage, Select, Space, Table, Tag, Typography } from 'antd';
import {
  ApiError, deleteWorkflowRun, getHulaneTemplate, getWorkflowRun, listApprovals, listExecutionWorkItems,
  listPublishedWorkflows, listWorkflowRuns, purgeWorkflowRuns, startWorkflowRun, submitApprovalDecision,
  type ApprovalRowView, type ExecutionWorkItemRow, type WorkflowPointerView,
  type WorkflowRunRow, type WorkflowStepRow,
} from '../api/client';
import { ConfirmAction } from './UiPrimitives';
import { WorkItemDagPanel } from './WorkItemDagPanel';

const { Text } = Typography;

type LoadState = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; runs: WorkflowRunRow[] };

/** The launcher's compat option: the built-in Hulane template by its definition id (the pre-REQ-27 path). */
const TEMPLATE_CHOICE = '__hulane-template__';

export const RUN_TAG: Record<string, { text: string; color: string }> = {
  pending: { text: '待执行', color: 'orange' },
  running: { text: '推进中', color: 'processing' },
  waiting_approval: { text: '等待审批', color: 'gold' },
  succeeded: { text: '已完成', color: 'green' },
  failed: { text: '已失败', color: 'red' },
  cancelled: { text: '已取消', color: 'default' },
  needs_attention: { text: '需人工处理', color: 'volcano' },
};
export const STEP_TAG: Record<string, { text: string; color: string }> = {
  pending: { text: '待执行', color: 'default' },
  running: { text: '执行中', color: 'processing' },
  waiting_approval: { text: '等待审批', color: 'gold' },
  succeeded: { text: '完成', color: 'green' },
  failed: { text: '失败', color: 'red' },
  skipped: { text: '条件跳过', color: 'default' },
  cancelled: { text: '已取消', color: 'default' },
};

interface RunSelection {
  run: WorkflowRunRow;
  steps: WorkflowStepRow[];
}

/**
 * The workflow runs of WB-013: start the built-in Hulane template on a project's execution work item, and watch
 * the queue walk its frozen DAG — step states, the gate a person decides, the audit behind every transition.
 * The page is a window onto the queue; the walk never needed it.
 */
export function WorkflowRunsPanel() {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [runs, setRuns] = useState<WorkflowRunRow[]>([]);
  const [workItems, setWorkItems] = useState<ExecutionWorkItemRow[]>([]);
  const [published, setPublished] = useState<WorkflowPointerView[]>([]);
  const [workflowChoice, setWorkflowChoice] = useState<string>(TEMPLATE_CHOICE);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');
  const [selection, setSelection] = useState<RunSelection | null>(null);
  const [definitionId, setDefinitionId] = useState<string | undefined>();
  const [workItemId, setWorkItemId] = useState('');
  // REQ-7 受控通道:the gate decision's claimed login and hulane item are form inputs beside the gate
  // buttons (the approval center's own pattern), keyed by run+step so a stale form never crosses runs.
  const [gateForm, setGateForm] = useState<{ key: string; login: string; item: string }>(
    { key: '', login: '', item: '' });
  const [messageApi, contextHolder] = antdMessage.useMessage();
  const mounted = useRef(true);

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const list = await listWorkflowRuns({}, signal);
      if (mounted.current && !signal?.aborted) { setRuns(list); setLoad({ status: 'ready', runs: list }); setMessage(''); }
    } catch (error) {
      if (signal?.aborted) return;
      if (mounted.current) {
        setLoad({ status: 'error', message: error instanceof ApiError ? error.message : '运行列表读取失败' });
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    // The template definition is get-or-created once; the launcher keeps it as the compat option.
    getHulaneTemplate(controller.signal).then(template => {
      if (mounted.current && !controller.signal.aborted) setDefinitionId(template.id);
    }).catch(() => undefined);
    // The start-face selector's options: the queued handovers (and anything else stored), read once.
    listExecutionWorkItems({}, controller.signal).then(items => {
      if (mounted.current && !controller.signal.aborted) setWorkItems(items);
    }).catch(() => undefined);
    // REQ-27 pointer wiring: the published manifest feeds the by-name launcher (the pointer is the
    // default version; the response names the version it actually froze).
    listPublishedWorkflows(controller.signal).then(pointers => {
      if (mounted.current && !controller.signal.aborted) setPublished(pointers);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [refresh]);

  useEffect(() => {
    const timer = setInterval(() => { void refresh(); }, 3_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const start = async (): Promise<void> => {
    if (busy !== '' || workItemId.trim() === '') return;
    if (workflowChoice === TEMPLATE_CHOICE && definitionId === undefined) return;
    setBusy('start');
    setMessage('');
    try {
      // REQ-27 (WB-027 CP2): by-name starts freeze the name's pointer version; the built-in template
      // keeps its definitionId path. Exactly one of the two reaches the API.
      const input = workflowChoice === TEMPLATE_CHOICE
        ? { definitionId: definitionId!, workItemId: workItemId.trim() }
        : { name: workflowChoice, workItemId: workItemId.trim() };
      const created = await startWorkflowRun(input);
      if (!mounted.current) return;
      setSelection({
        run: {
          ...created.run, created_at: '',
          definition_name: created.definition.name, definition_version: created.definition.version,
        } as WorkflowRunRow,
        steps: created.steps,
      });
      await refresh();
    } catch (error) {
      if (mounted.current) setMessage(error instanceof ApiError ? error.message : '启动失败，请重试');
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  const open = async (run: WorkflowRunRow): Promise<void> => {
    try {
      const detail = await getWorkflowRun(run.id);
      if (!mounted.current) return;
      setSelection({ run, steps: detail.steps });
    } catch (error) {
      if (mounted.current) setMessage(error instanceof ApiError ? error.message : '运行详情读取失败');
    }
  };

  // REQ-48:删除一个终态运行（步骤与审批绑定由后端单事务解绑），或按当前时刻批量清理全部终态运行。
  // 进行中的运行没有入口，也不进入批量集合；被删的展开行先收起，409 拒绝由 client 翻译成可读文案。
  const remove = async (run: WorkflowRunRow): Promise<void> => {
    setBusy(run.id);
    setMessage('');
    try {
      await deleteWorkflowRun(run.id);
      if (!mounted.current) return;
      if (selection?.run.id === run.id) setSelection(null);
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
      const deleted = await purgeWorkflowRuns(new Date().toISOString());
      if (!mounted.current) return;
      void messageApi.success(`已清理 ${deleted} 条`);
      await refresh();
    } catch (error) {
      if (mounted.current) setMessage(error instanceof ApiError ? error.message : '清理失败，请重试');
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  // REQ-7 受控通道:the gate decision the panel submits goes through the approval center's controlled
  // endpoint with the claimed login an explicit input — the hardcoded 「本机操作者」 bare actor is gone, and
  // the write happens only after the hulane-control verification. The gate's requested approval row is
  // resolved first; without one there is nothing to decide on. (The old static Modal.confirm + window.prompt
  // flow never rendered under React 19 — antd 5's static methods need a React ≤18 renderer — so the inputs
  // live in the row and the confirmation is the repository's shared ConfirmAction popconfirm.)
  const decide = async (run: WorkflowRunRow, step: WorkflowStepRow, decision: 'approved' | 'rejected'): Promise<void> => {
    const key = `${run.id}:${step.step_key}`;
    const form = gateForm.key === key ? gateForm : { key, login: '', item: '' };
    const login = form.login.trim();
    const item = form.item.trim();
    if (login === '') {
      setMessage('请先填写声称的 GitHub 登录名（仅为比对输入，授权以 GitHub 评论核验为准）');
      return;
    }
    setBusy(key);
    setMessage('');
    try {
      const page = await listApprovals({ runId: run.id, decision: 'requested' });
      const approval: ApprovalRowView | undefined = page.approvals.find(row => row.step_id === step.id);
      if (approval === undefined) throw new ApiError('该门禁没有待批审批行，请刷新后重试', 409);
      if (approval.external_work_item_id === null && item === '') {
        throw new ApiError('该审批未绑定 hulane 工单：请填写工单 ID（REQ-…/BUG-…）以便核验通道读取', 400);
      }
      const result = await submitApprovalDecision(approval.id, {
        decision, claimedLogin: login,
        ...(item !== '' ? { hulaneWorkItemId: item } : {}),
      });
      if (!mounted.current) return;
      setMessage(`决策已提交：${decision === 'approved' ? '已批准' : '已拒绝'} · ${result.receipt.summary}`);
      const detail = await getWorkflowRun(run.id);
      if (!mounted.current) return;
      setSelection({ run, steps: detail.steps });
      await refresh();
    } catch (error) {
      if (mounted.current) setMessage(error instanceof ApiError ? error.message : '决策失败，审批保持待批');
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  return <>{contextHolder}<Card title="工作流运行" extra={
    <Space size="small">
      <Button href="/workflows/designer" aria-label="打开工作流设计器">设计器</Button>
      <ConfirmAction label="清理终态运行" okText="确认清理" danger
        title="确认清理终态运行？"
        description="删除全部终态（已完成/已失败/已取消）运行及其步骤与审批绑定，按当前时刻截断，不可恢复。"
        ariaLabel="清理终态运行" loading={busy === 'purge'} disabled={busy === 'purge'}
        onConfirm={() => void purge()} />
      <Button aria-label="刷新运行列表" onClick={() => void refresh()}>刷新</Button>
    </Space>}>
    <Space direction="vertical" size="small" style={{ width: '100%' }}>
      <Text type="secondary">
        选择要启动的工作流：已发布工作流按名称启动，缺省冻结其当前指针版本；内置 Hulane 开发模板
        （intake → design → 门禁 → worktree → code → test → review → PR 证据）保留兼容。模板按版本冻结：
        改动模板不影响已启动的运行。执行由队列推进，与本页面无关。
      </Text>
      {load.status === 'error' && <Alert type="error" showIcon message={load.message} />}
      {message && <Alert type="warning" showIcon message={message} />}
      <Space size="small" wrap aria-label="启动工作流">
        {/* REQ-27 pointer wiring: the published manifest (the pointer table) drives the by-name start;
            the built-in template stays as the compat choice. */}
        <Select
          aria-label="选择已发布工作流"
          style={{ width: 260 }}
          value={workflowChoice}
          onChange={value => setWorkflowChoice(value)}
          options={[
            ...published.map(pointer => ({
              value: pointer.name,
              label: `${pointer.name}（当前 v${pointer.definition.version}）`,
            })),
            { value: TEMPLATE_CHOICE, label: '内置 Hulane 模板（hulane-dev）' },
          ]}
        />
        <InputWorkItem value={workItemId} onChange={setWorkItemId} />
        {/* The selector offers the stored execution work items and fills the input above; the input and its
            own aria-label are the acceptance surface real-workflow.spec.ts fills and stay untouched. */}
        <Select
          aria-label="选择执行工作项"
          style={{ width: 300 }}
          placeholder="选择执行工作项"
          allowClear
          showSearch
          optionFilterProp="label"
          value={workItems.some(item => item.id === workItemId) ? workItemId : undefined}
          onChange={value => setWorkItemId(value ?? '')}
          options={workItems.map(item => ({
            value: item.id,
            label: `${item.title || item.id}（${item.project_name}）`,
          }))}
        />
        <Button type="primary" aria-label="启动工作流运行" loading={busy === 'start'}
          disabled={workItemId.trim() === '' ||
            (workflowChoice === TEMPLATE_CHOICE && definitionId === undefined)}
          onClick={() => void start()}>
          {workflowChoice === TEMPLATE_CHOICE ? '启动 Hulane 模板' : `启动 ${workflowChoice}`}
        </Button>
      </Space>
      <Table aria-label="工作流运行列表" rowKey="id" size="small" dataSource={runs} pagination={{ pageSize: 8 }}
        onRow={record => ({ onClick: () => void open(record) })}
        columns={[
          { title: '工作流', key: 'wf', render: (_, row: WorkflowRunRow) => `${row.definition_name} v${row.definition_version}` },
          { title: '状态', key: 'status', render: (_, row: WorkflowRunRow) => <Tag color={RUN_TAG[row.status]?.color}>
            {RUN_TAG[row.status]?.text ?? row.status}</Tag> },
          { title: '冻结校验', key: 'frozen', render: (_, row: WorkflowRunRow) =>
            <Text style={{ fontSize: 12 }}>{(row.frozen_sha256 ?? '').slice(0, 8)}</Text> },
          { title: '创建时间', dataIndex: 'created_at', key: 'created', render: (value: string) =>
            <Text style={{ fontSize: 12 }}>{new Date(value).toLocaleString()}</Text> },
          { title: '操作', key: 'actions', render: (_, row: WorkflowRunRow) =>
            ['succeeded', 'failed', 'cancelled'].includes(row.status)
              ? <Space size="small">
                  {/* REQ-48:终态运行的删除入口；点击不触发行展开。 */}
                  <span onClick={event => event.stopPropagation()}>
                    <ConfirmAction size="small" danger label="删除" okText="确认删除"
                      title={`确认删除运行 ${row.definition_name} v${row.definition_version}？`}
                      description="删除该终态运行及其步骤与审批绑定（后端单事务解绑），不可恢复。"
                      ariaLabel={`删除运行 ${row.id.slice(0, 8)}`} loading={busy === row.id}
                      disabled={busy === row.id}
                      onConfirm={() => void remove(row)} />
                  </span>
                </Space>
              : <Text type="secondary" style={{ fontSize: 12 }}>—</Text> },
        ]}
        expandable={{
          expandedRowKeys: selection === null ? [] : [selection.run.id],
          rowExpandable: () => true,
          expandedRowRender: row => selection?.run.id === row.id
            ? <Space direction="vertical" size="small" style={{ width: '100%' }} aria-label={`运行步骤 ${row.id}`}>
                {selection.steps.map(step => <Space key={step.id} size="small" wrap>
                  <Tag color={STEP_TAG[step.status]?.color ?? 'default'}>{STEP_TAG[step.status]?.text ?? step.status}</Tag>
                  <Text strong style={{ fontSize: 12 }}>{step.step_key}</Text>
                  <Tag>{step.kind}</Tag>
                  {step.error !== null && <Text type="danger" style={{ fontSize: 12 }}>{step.error.slice(0, 60)}</Text>}
                  {step.skip_reason !== null && <Text type="secondary" style={{ fontSize: 12 }}>{step.skip_reason.slice(0, 60)}</Text>}
                  {step.status === 'waiting_approval' && (() => {
                    const formKey = `${row.id}:${step.step_key}`;
                    const form = gateForm.key === formKey ? gateForm : { key: formKey, login: '', item: '' };
                    const verifying = busy === formKey;
                    return <Space size={8} wrap aria-label={`门禁决策 ${step.step_key}`}>
                      <Input style={{ width: 200 }} placeholder="你的 GitHub 登录名"
                        aria-label={`声称的 GitHub 登录名 ${step.step_key}`} value={form.login} maxLength={39}
                        disabled={verifying}
                        onChange={event => setGateForm({ key: formKey, login: event.target.value, item: form.item })} />
                      <Input style={{ width: 220 }} placeholder="hulane 工单 ID（未绑定时必填）"
                        aria-label={`门禁 hulane 工单 ID ${step.step_key}`} value={form.item} disabled={verifying}
                        onChange={event => setGateForm({ key: formKey, login: form.login, item: event.target.value })} />
                      <ConfirmAction size="small" label="批准" okText="确认批准"
                        title={`确认批准门禁 ${step.step_key}？`}
                        description="决策经受控核验通道提交：系统将核验 hulane 工单 Issue 的证明评论，核验一致后回执落库并放行。"
                        disabled={verifying} loading={verifying}
                        onConfirm={() => void decide(row, step, 'approved')} />
                      <ConfirmAction size="small" danger label="拒绝" okText="确认拒绝"
                        title={`确认拒绝门禁 ${step.step_key}？`}
                        description="拒绝后本次门禁终止，运行结束为失败；核验通道仍须可达，回执落库留痕。"
                        disabled={verifying} loading={verifying}
                        onConfirm={() => void decide(row, step, 'rejected')} />
                      <Text type="secondary" style={{ fontSize: 12 }}>此登录名仅为比对输入，授权以 GitHub 评论核验为准。</Text>
                    </Space>;
                  })()}
                </Space>)}
              </Space>
            : <Text type="secondary" style={{ fontSize: 12 }}>点击行以查看步骤状态</Text>,
        }} />
      {/* WB-016: the cross-project work-item dependency graph lives on the same page as the runs it feeds —
          a collapsed list panel below the run table, never a second route. */}
      <WorkItemDagPanel />
    </Space>
  </Card></>;
}

function InputWorkItem({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return <input
    value={value}
    onChange={event => onChange(event.target.value)}
    placeholder="执行工作项 ID（UUID）"
    aria-label="执行工作项 ID"
    maxLength={36}
    style={{
      width: 300, height: 32, border: '1px solid #d9d9d9', borderRadius: 6, padding: '0 11px',
      fontFamily: 'inherit', fontSize: 14,
    }} />;
}
