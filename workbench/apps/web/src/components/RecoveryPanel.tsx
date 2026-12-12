import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Alert, Button, Card, message, Select, Space, Table, Tag, Typography } from 'antd';
import {
  ApiError, deleteRecoveryOperation, RECOVERY_RESOLUTIONS, RECOVERY_STATUS_FILTERS,
  dismissRecoveryOperation, getProjects, getRecoveryOperation, listRecoveryOperations,
  purgeRecoveryOperations, resolveRecoveryOperation,
  type RecoveryHistoryView, type RecoveryOperationView, type RecoveryResolutionView,
  type RecoveryStatusView, type RegisteredProject,
} from '../api/client';
import { ConfirmAction } from './UiPrimitives';

const { Text } = Typography;

/**
 * The recovery channel's own words. They deliberately differ from the scheduler's and the runs tree's
 * vocabularies on this same page — one state must not read as two things. Colors stay the shared antd palette.
 */
export const RECOVERY_STATUS_TAG: Record<RecoveryStatusView, { text: string; color: string }> = {
  open: { text: '待处置', color: 'volcano' },
  resolved: { text: '已处置', color: 'green' },
  dismissed: { text: '已忽略', color: 'default' },
};

export const RECOVERY_CLASSIFICATION_TAG: Record<string, { text: string; color: string }> = {
  needs_attention: { text: '需人工', color: 'red' },
  deterministic_replay: { text: '确定性重放', color: 'blue' },
  reconciled: { text: '已对账', color: 'green' },
};

const SCOPE_TEXT: Record<string, string> = {
  job: '作业', workflow_run: '运行', workflow_step: '工作流步骤',
  scheduler_task: '调度任务', workspace: '工作区', work_item_link: '工单链接',
};

const ACTION_TEXT: Record<string, string> = {
  finding_opened: '发现建立', external_timeout: '外部读取超时', resolved: '人工处置',
  dismissed: '人工忽略', run_parked: '运行停入待关注', run_resumed: '运行恢复',
  step_requeued: '步骤重入队', job_requeued: '作业重入队',
};

/** The resolutions a person can meaningfully pick per scope; everything else is the 忽略 record alone. */
export function actionsFor(operation: RecoveryOperationView): RecoveryResolutionView[] {
  if (operation.status !== 'open') return [];
  if (operation.scope === 'workflow_step') return ['retried', 'skipped', 'confirmed_external'];
  if (operation.scope === 'job') return ['retried', 'confirmed_external'];
  if (operation.scope === 'workspace') return ['confirmed_external', 'repaired_local'];
  return [];
}

const RESOLUTION_TEXT: Record<RecoveryResolutionView, string> = {
  retried: '重试', skipped: '跳过', confirmed_external: '确认外部已生效', repaired_local: '本地已修复',
};

const MONO: CSSProperties = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' };

/** One history line, ids and counts only — the API's own object, flattened verbatim. */
function detailSummary(detail: Record<string, unknown>): string {
  const flat = Object.entries(detail)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(' · ');
  return flat.length > 0 ? flat.slice(0, 160) : '{}';
}

/**
 * The recovery panel of WB-019, folded into the execution monitoring page (/runs) below the run monitor and
 * the scheduler panel — the same page skeleton, untouched. Every row renders verbatim from the recovery API —
 * no fabricated findings, no local guesses — with the same light poll keeping it honest. A disposition sends
 * the revision the page saw: a stale page gets the API's 409 and a refresh, never a silent overwrite.
 */
export function RecoveryPanel() {
  const [projects, setProjects] = useState<RegisteredProject[]>([]);
  const [projectId, setProjectId] = useState<string | undefined>();
  const [statusFilter, setStatusFilter] = useState<RecoveryStatusView>('open');
  const [operations, setOperations] = useState<RecoveryOperationView[]>([]);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, RecoveryHistoryView[]>>({});
  const [messageApi, contextHolder] = message.useMessage();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const list = await listRecoveryOperations({
        ...(statusFilter === undefined ? {} : { status: statusFilter }),
        ...(projectId === undefined ? {} : { projectId }),
      }, signal);
      if (mounted.current && !signal?.aborted) { setOperations(list); setLoadError(''); }
    } catch (error) {
      if (signal?.aborted) return;
      if (mounted.current) setLoadError(error instanceof ApiError ? error.message : '恢复状态读取失败');
    }
  }, [statusFilter, projectId]);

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

  // The expanded finding's disposal history loads with it and refreshes on every poll of the list.
  useEffect(() => {
    if (expanded === null) return;
    const controller = new AbortController();
    getRecoveryOperation(expanded, controller.signal).then(detail => {
      if (controller.signal.aborted || !mounted.current) return;
      setDetails(previous => ({ ...previous, [expanded]: detail.history }));
    }).catch(() => undefined);
    return () => controller.abort();
  }, [expanded, operations]);

  const act = async (operation: RecoveryOperationView, move:
    (id: string, input: { expectedRevision: number }, signal?: AbortSignal) =>
      Promise<{ operation: RecoveryOperationView; replayed: boolean }>, label: string): Promise<void> => {
    setBusy(`${operation.id}:${label}`);
    setActionError('');
    try {
      const answer = await move(operation.id, { expectedRevision: operation.revision });
      if (mounted.current && !answer.replayed) await refresh();
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : `${label}失败`);
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  const resolve = (operation: RecoveryOperationView, resolution: RecoveryResolutionView, label: string) =>
    act(operation, (id, input, signal) =>
      resolveRecoveryOperation(id, { resolution, ...input }, signal) as
        Promise<{ operation: RecoveryOperationView; replayed: boolean }>, label);

  // REQ-48:删除一条恢复发现——任何状态都可删（open 行后端也允许），冻结事实与处置历史随之删除；
  // 或按当前时刻批量清理已处置（resolved/dismissed）的发现，open 行绝不进入批量集合。
  const remove = async (operationId: string): Promise<void> => {
    setBusy(`${operationId}:删除`);
    setActionError('');
    try {
      await deleteRecoveryOperation(operationId);
      if (!mounted.current) return;
      if (expanded === operationId) setExpanded(null);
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
      const deleted = await purgeRecoveryOperations(new Date().toISOString());
      if (!mounted.current) return;
      void messageApi.success(`已清理 ${deleted} 条`);
      await refresh();
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '清理失败');
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  const buttons = (operation: RecoveryOperationView): ReactNode => {
    const busyCheck = (label: string) => busy === `${operation.id}:${label}`;
    // REQ-48:任何状态的发现都有删除入口（后端允许 open 行单删）；已处置行显示其处置结论。
    const deleteButton =
      <ConfirmAction key="delete" size="small" danger label="删除" okText="确认删除"
        title={`确认删除恢复发现 ${operation.id.slice(0, 8)}？`}
        description="删除该发现及其冻结事实与处置历史，不可恢复；open 状态的发现也可删除。"
        ariaLabel={`删除恢复发现 ${operation.id.slice(0, 8)}`}
        disabled={busyCheck('删除')} loading={busyCheck('删除')}
        onConfirm={() => void remove(operation.id)} />;
    if (operation.status !== 'open') {
      return <Space size={4} wrap>
        <Text type="secondary">{operation.resolution === null ? '—' : RESOLUTION_TEXT[operation.resolution]}</Text>
        {deleteButton}
      </Space>;
    }
    const items: ReactNode[] = actionsFor(operation).map(resolution => (
      <Button key={resolution} size="small" danger={resolution === 'retried'}
        aria-label={`${RESOLUTION_TEXT[resolution]}恢复发现 ${operation.id.slice(0, 8)}`}
        disabled={busyCheck(resolution)} loading={busyCheck(resolution)}
        onClick={() => void resolve(operation, resolution, RESOLUTION_TEXT[resolution])}>
        {RESOLUTION_TEXT[resolution]}
      </Button>
    ));
    items.push(
      <Button key="dismiss" size="small" aria-label={`忽略恢复发现 ${operation.id.slice(0, 8)}`}
        disabled={busyCheck('忽略')} loading={busyCheck('忽略')}
        onClick={() => void act(operation, dismissRecoveryOperation, '忽略')}>忽略</Button>,
      deleteButton,
    );
    return <Space size={4} wrap>{items}</Space>;
  };

  const expandedOperation = operations.find(operation => operation.id === expanded);
  const timeline = expanded !== null ? details[expanded] : undefined;

  return <>{contextHolder}<Card size="small" aria-label="崩溃恢复状态"
    title={<Space size={8}>崩溃恢复 <Tag>WB-019 · 恢复发现与人工处置</Tag></Space>}
    extra={<Space size={8}>
      <ConfirmAction size="small" danger label="清理已处置发现" okText="确认清理"
        title="确认清理已处置恢复发现？"
        description="删除全部已处置与已忽略的发现及其冻结事实与处置历史；待处置行绝不进入清理，按当前时刻截断。"
        ariaLabel="清理已处置发现" loading={busy === 'purge'} disabled={busy === 'purge'}
        onConfirm={() => void purge()} />
      <Button size="small" aria-label="刷新恢复状态" onClick={() => void refresh()}>刷新</Button>
    </Space>}>
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Space wrap size={10} aria-label="恢复筛选">
        <Select style={{ minWidth: 200 }} placeholder="全部项目" aria-label="按项目筛选恢复发现" allowClear
          value={projectId} onChange={value => setProjectId(value)}
          options={projects.map(project => ({ value: project.id, label: `${project.name}（${project.slug}）` }))} />
        <Select style={{ minWidth: 140 }} aria-label="按处置状态筛选" value={statusFilter}
          onChange={value => setStatusFilter(value)}
          options={RECOVERY_STATUS_FILTERS.map(status => ({
            value: status, label: RECOVERY_STATUS_TAG[status].text,
          }))} />
        <Text type="secondary" style={{ fontSize: 12 }}>
          <Text strong>{operations.filter(operation => operation.status === 'open').length}</Text> 条待处置 ·{' '}
          <Text strong>{operations.filter(operation => operation.classification === 'needs_attention').length}</Text> 需人工 ·{' '}
          <Text strong>{operations.filter(operation => operation.finding.history.some(entry => entry.action === 'external_timeout')).length}</Text> 有外部超时
        </Text>
      </Space>
      {loadError && <Alert type="error" showIcon message={loadError} />}
      {actionError && <Alert type="warning" showIcon message={actionError} role="alert"
        aria-label="恢复操作失败提示" closable onClose={() => setActionError('')} />}
      <Table aria-label="恢复发现列表" rowKey="id" size="small"
        dataSource={operations} pagination={false}
        locale={{ emptyText: '当前没有恢复发现' }}
        expandable={{
          expandedRowKeys: expanded === null ? [] : [expanded],
          onExpand: (expandedRow, operation) => setExpanded(expandedRow ? (operation as RecoveryOperationView).id : null),
          expandedRowRender: () => <Space direction="vertical" size={8} style={{ width: '100%' }}>
            {expandedOperation !== null && expandedOperation !== undefined && <>
              <Space wrap size={12}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  范围 <Text strong>{SCOPE_TEXT[expandedOperation.scope] ?? expandedOperation.scope}</Text></Text>
                {expandedOperation.run_id !== null && <Text type="secondary" style={{ fontSize: 12 }}>
                  运行 <Text style={{ ...MONO, fontSize: 12 }}>{expandedOperation.run_id.slice(0, 8)}</Text></Text>}
                {expandedOperation.step_key !== null && <Text type="secondary" style={{ fontSize: 12 }}>
                  步骤 <Text style={{ ...MONO, fontSize: 12 }}>{expandedOperation.step_key}</Text></Text>}
                {expandedOperation.job_id !== null && <Text type="secondary" style={{ fontSize: 12 }}>
                  作业 <Text style={{ ...MONO, fontSize: 12 }}>{expandedOperation.job_id.slice(0, 8)}</Text></Text>}
                <Text type="secondary" style={{ fontSize: 12 }}>
                  只读对账工具 {expandedOperation.finding.readonly_tools.length === 0
                    ? <Text strong>无</Text>
                    : <Text strong>{expandedOperation.finding.readonly_tools.join('、')}</Text>}</Text>
              </Space>
              <Table aria-label="处置历史时间线" rowKey={(entry: RecoveryHistoryView) => `${entry.at}-${entry.action}`}
                size="small" dataSource={timeline ?? expandedOperation.finding.history} pagination={false}
                locale={{ emptyText: '暂无事件' }}
                columns={[
                  { title: '时间', key: 'time', width: 100,
                    render: (_, entry: RecoveryHistoryView) =>
                      <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>
                        {new Date(entry.at).toLocaleTimeString('zh-CN', { hour12: false })}</Text> },
                  { title: '动作', key: 'action', width: 130,
                    render: (_, entry: RecoveryHistoryView) =>
                      <Text strong style={{ fontSize: 12 }}>{ACTION_TEXT[entry.action] ?? entry.action}</Text> },
                  { title: '操作者', key: 'actor', width: 140,
                    render: (_, entry: RecoveryHistoryView) =>
                      <Text type="secondary" style={{ fontSize: 12 }}>{entry.actor}</Text> },
                  { title: '细节（API 原文）', key: 'detail', ellipsis: { showTitle: true },
                    render: (_, entry: RecoveryHistoryView) =>
                      <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>{detailSummary(entry.detail)}</Text> },
                ]} />
            </>}
          </Space>,
        }}
        columns={[
          { title: '项目', key: 'project', width: 140,
            render: (_, operation: RecoveryOperationView) =>
              <Text style={{ fontSize: 13 }}>{operation.project_name}
                <Text type="secondary" style={{ fontSize: 12 }}>（{operation.project_slug}）</Text></Text> },
          { title: '范围', key: 'scope', width: 100,
            render: (_, operation: RecoveryOperationView) =>
              <Text style={{ fontSize: 13 }}>{SCOPE_TEXT[operation.scope] ?? operation.scope}</Text> },
          { title: '目标', key: 'target', ellipsis: { showTitle: true },
            render: (_, operation: RecoveryOperationView) => {
              const target = operation.step_key ?? operation.job_id ?? operation.workspace_id ??
                operation.task_id ?? operation.run_id;
              if (target === null) return <Text type="secondary">—</Text>;
              const short = operation.step_key !== null ? target : String(target).slice(0, 8);
              return <Text style={{ ...MONO, fontSize: 12 }}>{short}</Text>;
            } },
          { title: '分级', key: 'classification', width: 100,
            render: (_, operation: RecoveryOperationView) => {
              const tag = RECOVERY_CLASSIFICATION_TAG[operation.classification] ??
                { text: operation.classification, color: 'default' };
              return <Tag color={tag.color}>{tag.text}</Tag>;
            } },
          { title: '处置状态', key: 'status', width: 96,
            render: (_, operation: RecoveryOperationView) =>
              <Tag color={RECOVERY_STATUS_TAG[operation.status].color}>
                {RECOVERY_STATUS_TAG[operation.status].text}</Tag> },
          { title: '发现时间', key: 'created', width: 100,
            render: (_, operation: RecoveryOperationView) =>
              <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>
                {new Date(operation.created_at).toLocaleTimeString('zh-CN', { hour12: false })}</Text> },
          { title: '处置', key: 'actions', width: 300, render: (_, operation: RecoveryOperationView) => buttons(operation) },
        ]} />
      <Text type="secondary" style={{ fontSize: 12 }}>
        恢复通道只读外部事实（hulane_status 等），绝不自动重跑危险类残留；重试与跳过留操作者与依据审计，
        携带过期版本的请求会收到冲突提示（409）。
      </Text>
      <Text type="secondary" style={{ fontSize: 12 }}>
        可选处置按发现范围给出；本面板仅记录与触发受控重入队，工作区与调度侧的实际修复仍走各自通道。
      </Text>
      <span style={{ display: 'none' }}>{RECOVERY_RESOLUTIONS.length}</span>
    </Space>
  </Card></>;
}
