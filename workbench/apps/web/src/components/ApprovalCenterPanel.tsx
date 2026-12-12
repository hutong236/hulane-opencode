import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Alert, Button, Card, Empty, Input, Select, Space, Table, Tag, Typography, message } from 'antd';
import {
  ApiError, deleteApproval, getProjects, getWorkflowRun, listApprovals, purgeApprovals,
  submitApprovalDecision,
  type ApprovalRowView, type HulaneTicketView, type RegisteredProject, type TicketSourceView,
  type WorkflowEventRow,
} from '../api/client';
import { ConfirmAction } from './UiPrimitives';

const { Text, Paragraph } = Typography;

/**
 * The approval center's own status vocabulary (REQ-7): independent of every execution-monitor word list on
 * /runs (STATE_TAG / RUN_TAG / STEP_TAG / TREE_JOB_TEXT / EVENT_TEXT) — 逐词零冲突. 已超时 is a revoked
 * approval whose reason names the reaper's timeout; every other revoked reason reads 已失效.
 */
const APPROVAL_STATUS: Record<string, { text: string; color: string }> = {
  requested: { text: '待批', color: 'gold' },
  approved: { text: '已批准', color: 'green' },
  rejected: { text: '已拒绝', color: 'red' },
  revoked: { text: '已失效', color: 'red' },
  timeout: { text: '已超时', color: 'volcano' },
};
const STATUS_FILTERS = ['requested', 'approved', 'rejected', 'revoked'] as const;

/** The approval rows come from the workflow engine; the hulane tickets are a second, read-only source. */
const SOURCE_TEXT: Record<string, string> = { web: '工作流门禁', legacy: 'legacy', ticket: 'hulane 工单' };

/** Proof comments are approved with the login whose GitHub comment carries exactly this text. */
const DECIDE_NOTE = '此登录名仅为比对输入，授权以 GitHub 评论核验为准。';

const MONO: CSSProperties = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' };
const STAT_GRID: CSSProperties = {
  display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12,
};
const STAT: CSSProperties = { border: '1px solid rgba(0,0,0,0.06)', borderRadius: 6, padding: '8px 12px' };

/** The window turns urgent under two hours, in the words the prototype's queue shows. */
const URGENT_MS = 2 * 60 * 60 * 1000;

const formatRemain = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(total / 3600)).padStart(2, '0');
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
};

/** A revoked approval whose revocation was the reaper's timeout reads 已超时; anything else stays 已失效. */
const statusOf = (row: ApprovalRowView): { text: string; color: string } =>
  row.decision === 'revoked' && (row.reason ?? '').includes('审批超时')
    ? APPROVAL_STATUS.timeout
    : APPROVAL_STATUS[row.decision];

/**
 * The agent authorization gate's own marker (REQ-43): the row's gate kind names the family whose
 * approval releases the step into delegation instead of settling it, and whose evidence card carries the
 * named agent, the roster profile, the read-only verdict's basis and the execution binding.
 */
const AGENT_GATE_KIND = 'agent_authorization';

/** The frozen request an agent gate's evidence card reads: the audit event that asked for the person. */
interface AgentGateEvidence {
  agent?: unknown;
  allowedTools?: unknown;
  worktreeRequired?: unknown;
  readonly_profile?: unknown;
  basis?: unknown;
}

/** Finds the agent gate's own gate_requested event among the run's audit stream (matched by approval id). */
const agentGateEvidenceOf = (row: ApprovalRowView, stream: WorkflowEventRow[] | undefined): AgentGateEvidence | null => {
  if (row.gate_kind !== AGENT_GATE_KIND || stream === undefined) return null;
  const event = stream.find(candidate => candidate.event_type === 'gate_requested' &&
    (candidate.payload as { approval?: unknown }).approval === row.id) ??
    stream.find(candidate => candidate.event_type === 'gate_requested' &&
      (candidate.payload as { agent?: unknown }).agent !== undefined);
  return event === undefined ? null : event.payload as AgentGateEvidence;
};

/** The evidence card's agent-gate grid: same shape the frozen scope's four cells keep. */
const AGENT_GRID: CSSProperties = {
  display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12,
};

/** The proof comment shape an approval's bound item requires; the live revision only the channel knows. */
const proofOf = (row: ApprovalRowView): string | null => row.external_work_item_id === null ? null
  : `HULANE_APPROVAL approve_requirement ${row.external_work_item_id} revision=<工单当前版本>`;

/** Copies with a degrade: the async clipboard first, then a hidden textarea, then a spoken ask to copy by hand. */
async function copyProof(proof: string): Promise<'copied' | 'manual'> {
  if (navigator.clipboard?.writeText !== undefined) {
    try { await navigator.clipboard.writeText(proof); return 'copied'; } catch { /* fall through */ }
  }
  try {
    const area = document.createElement('textarea');
    area.value = proof;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok ? 'copied' : 'manual';
  } catch {
    return 'manual';
  }
}

interface DecisionForm {
  login: string;
  item: string;
  busy: '' | 'approved' | 'rejected';
}

/**
 * The human approval center of WB-015 (REQ-7): the queue of what waits on a person — the workflow engine's
 * gate approvals and, read-only, the hulane tickets their own store holds waiting_* — with each row's evidence
 * card: the proof comment to copy, the frozen scope, the audit timeline, the receipts, and the controlled
 * decision form. Every decision goes through the hulane-control verification channel; nothing here writes a
 * decision from a bare actor string, and a down channel is shown as unavailable instead of an empty queue.
 */
export function ApprovalCenterPanel() {
  const [projects, setProjects] = useState<RegisteredProject[]>([]);
  const [projectId, setProjectId] = useState<string | undefined>();
  const [statusFilter, setStatusFilter] = useState<string | undefined>();
  const [queue, setQueue] = useState<ApprovalRowView[]>([]);
  const [tickets, setTickets] = useState<HulaneTicketView[]>([]);
  const [sources, setSources] = useState<TicketSourceView[]>([]);
  const [total, setTotal] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [now, setNow] = useState(() => Date.now());
  // The expanded row is keyed by the approval's id (the table's rowKey); its run's events load beside it.
  const [expanded, setExpanded] = useState<string | null>(null);
  const [events, setEvents] = useState<Record<string, WorkflowEventRow[]>>({});
  const [forms, setForms] = useState<Record<string, DecisionForm>>({});
  // REQ-48:已决策（拒绝/已失效）审批行的删除与批量清理——待批行没有入口（删除不是决策），
  // 已批准行由后端的重放保护拒绝；入口的忙碌与错误走本组件既有的 messageApi 展示。
  const [deleting, setDeleting] = useState('');
  const [purging, setPurging] = useState(false);
  const [messageApi, contextHolder] = message.useMessage();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const page = await listApprovals({
        ...(projectId === undefined ? {} : { projectId }),
        ...(statusFilter === undefined ? {} : { decision: statusFilter }),
      }, signal);
      if (mounted.current && !signal?.aborted) {
        setQueue(page.approvals);
        setTickets(page.tickets);
        setSources(page.sources);
        setTotal(page.total);
        setLoadError('');
      }
    } catch (error) {
      if (signal?.aborted) return;
      if (mounted.current) setLoadError(error instanceof ApiError ? error.message : '审批队列读取失败');
    }
  }, [projectId, statusFilter]);

  useEffect(() => {
    const controller = new AbortController();
    getProjects(controller.signal).then(list => {
      if (mounted.current && !controller.signal.aborted) setProjects(list);
    }).catch(() => undefined);
    return () => controller.abort();
  }, []);

  // The same light poll the other panels keep: the queue follows the database, the page is a window.
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = setInterval(() => {
      void refresh();
      setNow(Date.now());
    }, 3_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [refresh]);

  // An expanded row reads its run's audit stream once — the timeline the evidence card shows.
  const expandedRow = expanded === null ? null : queue.find(row => row.id === expanded) ?? null;
  const expandedRun = expandedRow?.run_id ?? null;
  useEffect(() => {
    if (expandedRun === null || events[expandedRun] !== undefined) return;
    const controller = new AbortController();
    getWorkflowRun(expandedRun, controller.signal).then(detail => {
      if (controller.signal.aborted || !mounted.current) return;
      setEvents(previous => ({ ...previous, [expandedRun]: detail.events }));
    }).catch(() => {
      if (mounted.current) setEvents(previous => ({ ...previous, [expandedRun]: [] }));
    });
    return () => controller.abort();
  }, [expandedRun, events]);

  const stats = useMemo(() => {
    const count = (decision: string): number =>
      queue.filter(row => (row.decision === 'revoked' && (row.reason ?? '').includes('审批超时')
        ? 'timeout' : row.decision) === decision).length;
    return { requested: count('requested'), timeout: count('timeout'), revoked: count('revoked'),
      decided: count('approved') + count('rejected') };
  }, [queue]);

  const unreachable = sources.filter(source => !source.reachable);
  const channelTag = unreachable.length === 0
    ? <Tag color="success">核验通道 · 可用</Tag>
    : <Tag color="error">核验通道 · {unreachable.length} 项目不可达</Tag>;

  const setForm = (id: string, patch: Partial<DecisionForm>): void =>
    setForms(previous => ({ ...previous, [id]: { ...{ login: '', item: '', busy: '' as const }, ...previous[id], ...patch } }));

  const decide = async (row: ApprovalRowView, decision: 'approved' | 'rejected'): Promise<void> => {
    const form = forms[row.id] ?? { login: '', item: '', busy: '' };
    const login = form.login.trim();
    if (login === '') {
      void messageApi.warning('请先填写声称的 GitHub 登录名');
      return;
    }
    const item = form.item.trim();
    if (row.external_work_item_id === null && item === '') {
      void messageApi.warning('该审批未绑定 hulane 工单，请填写工单 ID（REQ-…/BUG-…）');
      return;
    }
    setForm(row.id, { busy: decision });
    try {
      const result = await submitApprovalDecision(row.id, {
        decision, claimedLogin: login,
        ...(row.external_work_item_id === null && item !== '' ? { hulaneWorkItemId: item } : {}),
      });
      if (!mounted.current) return;
      void messageApi.open({
        type: decision === 'approved' ? 'success' : 'warning',
        content: `决策已落库：${decision === 'approved' ? '已批准' : '已拒绝'} · verified_by=${result.receipt.actor} · ${result.receipt.summary}`,
        duration: 6,
      });
      await refresh();
    } catch (error) {
      if (mounted.current) {
        void messageApi.error(error instanceof ApiError ? error.message : '决策提交失败，审批保持待批');
      }
    } finally {
      if (mounted.current) setForm(row.id, { busy: '' });
    }
  };

  // REQ-48:删除一条已决策审批，或按当前时刻批量清理已拒绝/已撤销（含超时）的审批记录。
  // 运行审计流保留一条 approval_removed 摘要；成功后走既有刷新路径，失败显示可读原因。
  const remove = async (row: ApprovalRowView): Promise<void> => {
    setDeleting(row.id);
    try {
      await deleteApproval(row.id);
      if (!mounted.current) return;
      void messageApi.success(`已删除审批 ${row.id.slice(0, 8)}`);
      await refresh();
    } catch (error) {
      if (mounted.current) void messageApi.error(error instanceof ApiError ? error.message : '删除失败，请重试');
    } finally {
      if (mounted.current) setDeleting('');
    }
  };

  const purge = async (): Promise<void> => {
    setPurging(true);
    try {
      const deleted = await purgeApprovals(new Date().toISOString());
      if (!mounted.current) return;
      void messageApi.success(`已清理 ${deleted} 条`);
      await refresh();
    } catch (error) {
      if (mounted.current) void messageApi.error(error instanceof ApiError ? error.message : '清理失败，请重试');
    } finally {
      if (mounted.current) setPurging(false);
    }
  };

  const statCells = (row: ApprovalRowView): Array<[string, string]> => [
    ['目标仓库', row.target_repository ?? '—'],
    ['目标分支', row.target_branch ?? '—'],
    ['PR 与头 SHA', row.target_pr_sha === null ? '—' : `#${row.target_pr_sha.slice(0, 8)}`],
    ['运行冻结 sha256', row.bound_frozen_sha256 === null ? '—' : `${row.bound_frozen_sha256.slice(0, 8)}…`],
  ];

  const decideSection = (row: ApprovalRowView): ReactNode => {
    const form = forms[row.id] ?? { login: '', item: '', busy: '' };
    if (row.decision === 'approved' || row.decision === 'rejected') {
      const verification = row.verification as { summary?: unknown; actor?: unknown } | null;
      return <Alert type={row.decision === 'approved' ? 'success' : 'error'} showIcon role="status"
        message={row.decision === 'approved' ? '已批准' : '已拒绝'}
        description={<Text style={{ fontSize: 12 }}>
          回执已落库 · verified_by={row.verified_by ?? String(verification?.actor ?? '?')} ·{' '}
          {String(verification?.summary ?? '无摘要')}</Text>} />;
    }
    if (row.decision === 'revoked') {
      return <Alert type={(row.reason ?? '').includes('审批超时') ? 'warning' : 'error'} showIcon role="alert"
        message={statusOf(row).text}
        description={<Text style={{ fontSize: 12 }}>{row.reason ?? '审批已失效'}。如需继续，请重新发起门禁。</Text>} />;
    }
    const verifying = form.busy !== '';
    return <Space direction="vertical" size={8} style={{ width: '100%' }} aria-label={`受控决策 ${row.id}`}>
      {verifying && <Alert type="info" showIcon role="status"
        message="已提交，hulane-control 正在核验 GitHub 评论事实…" />}
      <Space size={12} wrap>
        <Input style={{ width: 220 }} placeholder="你的 GitHub 登录名" aria-label={`声称的 GitHub 登录名 ${row.id}`}
          value={form.login} maxLength={39} disabled={verifying}
          onChange={event => setForm(row.id, { login: event.target.value })} />
        {row.external_work_item_id === null &&
          <Input style={{ width: 220 }} placeholder="hulane 工单 ID（未绑定时必填）"
            aria-label={`hulane 工单 ID ${row.id}`} value={form.item} disabled={verifying}
            onChange={event => setForm(row.id, { item: event.target.value })} />}
        <ConfirmAction size="middle" label="批准" okText="确认批准"
          title={row.gate_kind === null ? '确认批准？' : `确认批准（${row.gate_kind}）？`}
          description={`系统将核验${row.external_issue_number === null ? '绑定工单的 Issue' : ` Issue #${row.external_issue_number}`} 是否存在你留下的证明评论，核验一致后回执落库并放行。`}
          disabled={verifying} loading={form.busy === 'approved'}
          onConfirm={() => void decide(row, 'approved')} />
        <ConfirmAction size="middle" danger label="拒绝" okText="确认拒绝"
          title="确认拒绝？"
          description="拒绝后本次门禁终止；核验通道仍须可达，回执同样落库留痕。"
          disabled={verifying} loading={form.busy === 'rejected'}
          onConfirm={() => void decide(row, 'rejected')} />
      </Space>
      <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>{DECIDE_NOTE}</Paragraph>
    </Space>;
  };

  const proofSection = (row: ApprovalRowView, proof: string | null, dead: boolean): ReactNode =>
    <Space direction="vertical" size={8} style={{ width: '100%' }}>
      <Space size={6} wrap aria-label="审批正确姿势">
        <Tag>1 复制证明原文</Tag><Text type="secondary">→</Text>
        {proof === null || row.external_issue_number === null
          ? <Tag>2 绑定 hulane 工单后去其 Issue 留评论</Tag>
          : <Tag>2 去工单的 Issue #{row.external_issue_number} 留评论</Tag>}
        <Text type="secondary">→</Text><Tag>3 回到本页提交登录名</Tag>
      </Space>
      <Space size={10} wrap>
        <code style={{ ...MONO, fontSize: 12, padding: '6px 10px', background: 'rgba(0,0,0,0.03)' }}>
          {proof ?? '尚未绑定 hulane 工单：提交决策时填写工单 ID，核验通道按工单 Issue 的评论核验。'}
        </code>
        {proof !== null && <Button size="small" aria-label={`复制证明模板 ${row.id}`} disabled={dead}
          onClick={() => void copyProof(proof).then(result => {
            if (result === 'copied') void messageApi.success('证明模板已复制到剪贴板');
            else void messageApi.info('请手动选择证明原文复制');
          })}>复制</Button>}
      </Space>
    </Space>;

  return <Space direction="vertical" size={16} style={{ width: '100%' }}>
    {contextHolder}
    {unreachable.length > 0 && <Alert type="warning" showIcon role="alert" aria-label="核验通道不可用提示"
      message="hulane-control 核验通道不可用"
      description={`hulane 工单来源（${unreachable.map(source => source.project_slug).join('、')}）的待批事项暂不可提交决策；该来源队列为只读快照，通道恢复后自动放行。工作流门禁来源不受影响。`}
      action={<Button size="small" type="primary" aria-label="重试核验通道连接"
        onClick={() => void refresh()}>重试连接</Button>} />}
    <Card size="small" aria-label="筛选与通道状态">
      <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
        <Space wrap size={10} aria-label="筛选">
          <Select style={{ minWidth: 200 }} placeholder="全部项目" aria-label="按项目筛选" allowClear
            value={projectId} onChange={value => setProjectId(value)}
            options={projects.map(project => ({ value: project.id, label: `${project.name}（${project.slug}）` }))} />
          <Select style={{ minWidth: 150 }} placeholder="全部状态" aria-label="按状态筛选" allowClear
            value={statusFilter} onChange={value => setStatusFilter(value)}
            options={STATUS_FILTERS.map(status => ({ value: status, label: APPROVAL_STATUS[status].text }))} />
          <Text type="secondary" style={{ fontSize: 12 }}>
            <Text strong>{projects.length}</Text> 项目 · <Text strong>{stats.requested}</Text> 待批 ·{' '}
            <Text strong>{stats.timeout}</Text> 已超时 · <Text strong>{stats.revoked}</Text> 已失效 ·{' '}
            <Text strong>{stats.decided}</Text> 已决策
          </Text>
        </Space>
        <Space size={10}>
          {channelTag}
          <Text type="secondary" style={{ ...MONO, fontSize: 12 }} aria-label="当前时间">
            {new Date(now).toLocaleTimeString('zh-CN', { hour12: false })}
          </Text>
          <Button size="small" aria-label="刷新审批队列" onClick={() => void refresh()}>刷新</Button>
        </Space>
      </Space>
    </Card>
    {loadError && <Alert type="error" showIcon message={loadError} />}
    <Card size="small" title={<Space size={8}>审批队列 <Tag>工作流门禁 · hulane 工单</Tag></Space>}
      extra={<Space size={10}>
        <Text type="secondary" style={{ fontSize: 12 }}>共 {total} 条本地审批</Text>
        <ConfirmAction size="small" danger label="清理已拒/已撤销审批" okText="确认清理"
          title="确认清理已拒/已撤销审批？"
          description="删除全部已拒绝与已失效（含超时）审批记录；待批行绝不进入清理，已批准行受重放保护，按当前时刻截断。"
          ariaLabel="清理已拒/已撤销审批" loading={purging} disabled={purging}
          onConfirm={() => void purge()} />
      </Space>}>
      <Table aria-label="审批队列" rowKey="id" size="small" dataSource={queue}
        pagination={{ pageSize: 10, showSizeChanger: false }}
        locale={{ emptyText: <Empty description="当前没有符合筛选的审批事项" /> }}
        onRow={record => ({ onClick: () => setExpanded(expanded === record.id ? null : record.id) })}
        columns={[
          { title: '事项', key: 'item', render: (_, row: ApprovalRowView) =>
            <Space size={6}><Text strong style={{ fontSize: 13 }}>
              {row.gate_kind ?? '审批'} · {row.id.slice(0, 8)}</Text>
              <Tag style={{ fontSize: 11 }}>{SOURCE_TEXT[row.source] ?? row.source}</Tag>
            </Space> },
          { title: '状态', key: 'status', render: (_, row: ApprovalRowView) => {
            const status = statusOf(row);
            return <Tag color={status.color}>{status.text}</Tag>;
          } },
          { title: '风险范围', key: 'scope', ellipsis: true, render: (_, row: ApprovalRowView) =>
            <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>
              {[row.target_repository, row.bound_frozen_sha256?.slice(0, 8)]
                .filter(part => part !== null && part !== undefined).join(' · ') || '—'}
            </Text> },
          { title: '剩余时间', key: 'remain', render: (_, row: ApprovalRowView) => {
            if (row.decision !== 'requested' || row.expires_at === null) {
              return <Text type="secondary" style={{ fontSize: 12 }}>—</Text>;
            }
            const remain = Date.parse(row.expires_at) - now;
            return remain <= 0
              ? <Text type="danger" style={{ fontSize: 12 }}>已截止</Text>
              : <Text type={remain < URGENT_MS ? 'warning' : 'secondary'} style={{ ...MONO, fontSize: 12 }}>
                  {formatRemain(remain)}</Text>;
          } },
          { title: '操作', key: 'action', render: (_, row: ApprovalRowView) =>
            <Space direction="vertical" size={4}>
              {row.decision === 'requested'
                ? <Text type="secondary" style={{ fontSize: 12 }}>在展开的证据卡中提交受控决策</Text>
                : <Text type="secondary" style={{ fontSize: 12 }}>{row.verified_by ?? '—'}</Text>}
              {/* REQ-48:已拒/已撤销行的删除入口；requested 行没有入口（删除不是决策）。 */}
              {(row.decision === 'rejected' || row.decision === 'revoked') &&
                <span onClick={event => event.stopPropagation()}>
                  <ConfirmAction size="small" danger label="删除" okText="确认删除"
                    title={`确认删除该审批（${statusOf(row).text}）？`}
                    description="删除该已决策审批记录；运行审计流保留一条 approval_removed 摘要，不可恢复。"
                    ariaLabel={`删除审批 ${row.id.slice(0, 8)}`} loading={deleting === row.id}
                    disabled={deleting === row.id}
                    onConfirm={() => void remove(row)} />
                </span>}
            </Space> },
        ]}
        expandable={{
          expandedRowKeys: expanded === null ? [] : [expanded],
          // The expand control stops propagation, so the row's click handler never sees it — wire it too.
          onExpand: (isExpanded, record) => setExpanded(isExpanded ? record.id : null),
          expandedRowRender: (row: ApprovalRowView) => <Space direction="vertical" size={16}
            style={{ width: '100%' }} aria-label={`证据卡 ${row.id}`}>
            <Text strong style={{ fontSize: 13 }}>1 审批证明</Text>
            {proofSection(row, proofOf(row), row.decision !== 'requested')}
            <Text strong style={{ fontSize: 13 }}>2 风险范围</Text>
            <div style={STAT_GRID} aria-label={`风险范围 ${row.id}`}>
              {statCells(row).map(([key, value]) => <div key={key} style={STAT}>
                <Text type="secondary" style={{ fontSize: 11 }}>{key}</Text>
                <div><Text style={{ ...MONO, fontSize: 12 }}>{value}</Text></div>
              </div>)}
            </div>
            {(() => {
              // The agent authorization gate's own card (REQ-43): the named agent, its roster profile,
              // the read-only verdict's basis and the execution binding — frozen into the audit when the
              // gate asked; approval here releases the step into delegation, it does not settle it.
              const evidence = agentGateEvidenceOf(row, events[row.run_id]);
              if (evidence === null) return null;
              const agent = String(evidence.agent ?? '—');
              const tools = Array.isArray(evidence.allowedTools)
                ? evidence.allowedTools.map(String) : [];
              const worktreeRequired = evidence.worktreeRequired === true;
              const readOnlyProfile = evidence.readonly_profile === true;
              const cells: Array<[string, string]> = [
                ['具名 agent', agent],
                ['名册 profile（允许工具面）', tools.length > 0 ? tools.join('、') : '—'],
                ['只读性判定依据', readOnlyProfile
                  ? 'profile 工具面 ⊆ 只读集（read/glob/list），只读直通'
                  : `profile 工具面超出只读集，需受控通道逐次核准${typeof evidence.basis === 'string' ? `（${evidence.basis}）` : ''}`],
                ['执行目标绑定', worktreeRequired || !readOnlyProfile
                  ? '须绑定已核验工作区 worktree（非只读 profile 强制）'
                  : '可选绑定（只读 profile 沿现状）'],
              ];
              return <>
                <Text strong style={{ fontSize: 13 }}>2b 具名 agent 授权</Text>
                <div style={AGENT_GRID} aria-label={`具名 agent 授权 ${row.id}`}>
                  {cells.map(([key, value]) => <div key={key} style={STAT}>
                    <Text type="secondary" style={{ fontSize: 11 }}>{key}</Text>
                    <div><Text style={{ ...MONO, fontSize: 12 }}>{value}</Text></div>
                  </div>)}
                </div>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  批准本门禁仅放行进入委托（步骤回到 running，由执行链证明后派发）；拒绝或超时失败关闭。
                </Text>
              </>;
            })()}
            <Text strong style={{ fontSize: 13 }}>3 审计时间线</Text>
            <Table aria-label={`审计时间线 ${row.id}`} rowKey="seq" size="small"
              dataSource={events[row.run_id] ?? []} pagination={false}
              locale={{ emptyText: <Text type="secondary" style={{ fontSize: 12 }}>暂无事件</Text> }}
              columns={[
                { title: '时间', key: 'time', width: 100, render: (_, event: WorkflowEventRow) =>
                  <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>
                    {new Date(event.occurred_at).toLocaleTimeString('zh-CN', { hour12: false })}</Text> },
                { title: 'seq', key: 'seq', width: 60, render: (_, event: WorkflowEventRow) =>
                  <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>{event.seq}</Text> },
                { title: '来源', key: 'source', width: 90, render: (_, event: WorkflowEventRow) =>
                  <Tag style={{ fontSize: 11 }}>{event.source}</Tag> },
                { title: '事件', key: 'event', width: 120, render: (_, event: WorkflowEventRow) =>
                  <Text strong style={{ fontSize: 12 }}>{event.event_type}</Text> },
                { title: '摘要（已脱敏）', key: 'payload', render: (_, event: WorkflowEventRow) => {
                  const payload = event.payload as { receipt?: { summary?: unknown }; reason?: unknown; key?: unknown };
                  const line = payload.receipt?.summary ?? payload.reason ?? payload.key ?? '';
                  return <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>
                    {String(line) || JSON.stringify(payload).slice(0, 80)}</Text>;
                } },
              ]} />
            <Text strong style={{ fontSize: 13 }}>4 核验回执</Text>
            {row.verification === null
              ? <Text type="secondary" style={{ fontSize: 12 }}>尚无核验回执</Text>
              : <Space size={8} wrap aria-label={`核验回执 ${row.id}`}>
                  <Tag color={row.decision === 'approved' ? 'success' : row.decision === 'rejected' ? 'error' : 'default'}>
                    {statusOf(row).text}</Tag>
                  <Text style={{ ...MONO, fontSize: 12 }}>verified_by {row.verified_by ?? '—'}</Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {String((row.verification as { summary?: unknown }).summary ?? '')}</Text>
                </Space>}
            {row.reason !== null && row.decision === 'revoked' &&
              <Text type="danger" style={{ fontSize: 12 }}>失效原因：{row.reason}</Text>}
            <Text strong style={{ fontSize: 13 }}>5 受控决策</Text>
            {decideSection(row)}
          </Space>,
        }} />
    </Card>
    <Card size="small" title={<Space size={8}>hulane 工单 <Tag>只读快照 · 决策由 hulane 自身通道核验</Tag></Space>}>
      <Table aria-label="hulane 工单等待队列" rowKey="key" size="small" dataSource={tickets}
        pagination={false} locale={{ emptyText: <Empty description="当前没有 waiting_* 工单（或通道不可达）" /> }}
        columns={[
          { title: '工单', key: 'item', render: (_, ticket: HulaneTicketView) =>
            <Space size={6}><Text strong style={{ fontSize: 13 }}>{ticket.item_id}</Text>
              <Tag style={{ fontSize: 11 }}>{ticket.project_slug}</Tag>
              <Text type="secondary" style={{ fontSize: 12 }}>{ticket.title}</Text></Space> },
          { title: '状态', key: 'status', render: (_, ticket: HulaneTicketView) =>
            <Tag color="gold">{ticket.status}</Tag> },
          { title: 'Issue', key: 'issue', render: (_, ticket: HulaneTicketView) =>
            ticket.issue_number === null
              ? <Text type="secondary" style={{ fontSize: 12 }}>未冲刷</Text>
              : <a href={ticket.github_issue_url ?? '#'} target="_blank" rel="noopener"
                  aria-label={`打开工单 Issue ${ticket.item_id}`}>#{ticket.issue_number}</a> },
          { title: '证明模板', key: 'proof', render: (_, ticket: HulaneTicketView) =>
            <Space size={8}>
              <code style={{ ...MONO, fontSize: 12 }}>{ticket.proof}</code>
              <Button size="small" aria-label={`复制工单证明模板 ${ticket.item_id}`}
                onClick={() => void copyProof(ticket.proof).then(result => {
                  if (result === 'copied') void messageApi.success('证明模板已复制到剪贴板');
                  else void messageApi.info('请手动选择证明原文复制');
                })}>复制</Button>
            </Space> },
          { title: '修订', key: 'revision', width: 70, render: (_, ticket: HulaneTicketView) =>
            <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>r{ticket.revision}</Text> },
        ]} />
    </Card>
  </Space>;
}
