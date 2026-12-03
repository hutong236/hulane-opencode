import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Select, Space, Table, Tag, Typography } from 'antd';
import {
  ApiError, decideWorkflowGate, getHulaneTemplate, getWorkflowRun, listWorkflowRuns, startWorkflowRun,
  type WorkflowRunRow, type WorkflowStepRow,
} from '../api/client';

const { Text } = Typography;

type LoadState = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; runs: WorkflowRunRow[] };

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
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');
  const [selection, setSelection] = useState<RunSelection | null>(null);
  const [definitionId, setDefinitionId] = useState<string | undefined>();
  const [workItemId, setWorkItemId] = useState('');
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
    // The template definition is get-or-created once; the launcher uses its real id.
    getHulaneTemplate(controller.signal).then(template => {
      if (mounted.current && !controller.signal.aborted) setDefinitionId(template.id);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [refresh]);

  useEffect(() => {
    const timer = setInterval(() => { void refresh(); }, 3_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const start = async (): Promise<void> => {
    if (busy !== '' || definitionId === undefined || workItemId.trim() === '') return;
    setBusy('start');
    setMessage('');
    try {
      const created = await startWorkflowRun({ definitionId, workItemId: workItemId.trim() });
      if (!mounted.current) return;
      setSelection({ run: { ...created.run, created_at: '', definition_name: 'hulane-dev', definition_version: 0 } as WorkflowRunRow, steps: created.steps });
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

  const decide = async (run: WorkflowRunRow, stepKey: string, decision: 'approved' | 'rejected'): Promise<void> => {
    setBusy(`${run.id}:${stepKey}`);
    setMessage('');
    try {
      await decideWorkflowGate(run.id, stepKey, { decision, actor: '本机操作者' });
      if (!mounted.current) return;
      const detail = await getWorkflowRun(run.id);
      if (!mounted.current) return;
      setSelection({ run, steps: detail.steps });
      await refresh();
    } catch (error) {
      if (mounted.current) setMessage(error instanceof ApiError ? error.message : '决策失败，请重试');
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  return <Card title="工作流运行" extra={<Button aria-label="刷新运行列表" onClick={() => void refresh()}>刷新</Button>}>
    <Space direction="vertical" size="small" style={{ width: '100%' }}>
      <Text type="secondary">
        启动内置 Hulane 开发模板（intake → design → 门禁 → worktree → code → test → review → PR 证据）。
        模板按版本冻结：改动模板不影响已启动的运行。执行由队列推进，与本页面无关。
      </Text>
      {load.status === 'error' && <Alert type="error" showIcon message={load.message} />}
      {message && <Alert type="warning" showIcon message={message} />}
      <Space size="small" wrap aria-label="启动工作流">
        <InputWorkItem value={workItemId} onChange={setWorkItemId} />
        <Button type="primary" aria-label="启动工作流运行" loading={busy === 'start'}
          disabled={workItemId.trim() === ''} onClick={() => void start()}>启动 Hulane 模板</Button>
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
                  {step.status === 'waiting_approval' && <>
                    <Button size="small" type="primary" aria-label={`批准门禁 ${step.step_key}`} loading={busy === `${row.id}:${step.step_key}`}
                      onClick={() => void decide(row, step.step_key, 'approved')}>批准</Button>
                    <Button size="small" danger aria-label={`拒绝门禁 ${step.step_key}`} loading={busy === `${row.id}:${step.step_key}`}
                      onClick={() => void decide(row, step.step_key, 'rejected')}>拒绝</Button>
                  </>}
                </Space>)}
              </Space>
            : <Text type="secondary" style={{ fontSize: 12 }}>点击行以查看步骤状态</Text>,
        }} />
    </Space>
  </Card>;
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
