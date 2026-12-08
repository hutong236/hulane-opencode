import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Alert, Button, Card, Empty, Input, Space, Table, Tag, Typography, theme } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  ApiError, acceptRequirement, getAcceptanceOverview, getAcceptancePreview, getAcceptanceReport,
  getRequirement, linkAcceptanceRework, rejectRequirement, restoreRequirement,
  type AcceptanceCaseRowView, type AcceptanceDecisionState, type AcceptanceInvariantView,
  type AcceptanceOverviewView, type AcceptancePreviewView, type AcceptanceProjectBlockView,
  type AcceptanceRecordView, type AcceptanceStoredReportView, type Requirement,
} from '../api/client';
import { ConfirmAction, DataTable } from './UiPrimitives';

const { Text, Paragraph } = Typography;

/**
 * The requirement-level acceptance panel of WB-024, folded under a requirement's details below the evidence
 * panel (the mount ruling: one requirement page, no new route). Everything renders from the aggregate report
 * the API builds — the report header, the hard-invariant list, the per-project evidence with its per-case
 * drill-down, the decision actions and the version history. A greyed accept button is presentation only: the
 * server re-proves every invariant inside its own transaction, and a direct API call is refused with the same
 * per-item reasons. Colors come from the antd theme tokens and the preset tag palette only — the panel
 * carries no palette of its own, so the dark algorithm decides every value (the prototype's own dark CSS was
 * rated unreadable and is deliberately not reproduced here).
 */

/** The delivery words are the evidence panel's words, reused verbatim. */
const DELIVERY_TAG: Record<string, { text: string; color: string }> = {
  unprepared: { text: '未准备', color: 'default' },
  unavailable: { text: '证据不可读', color: 'red' },
  uncommitted: { text: '未提交', color: 'orange' },
  committed: { text: '已提交未推送', color: 'gold' },
  pushed: { text: '已推送', color: 'green' },
  pr_opened: { text: 'PR 已开启', color: 'blue' },
  pr_merged: { text: 'PR 已合并', color: 'purple' },
};

const DECISION_TAG: Record<AcceptanceDecisionState, { text: string; color: string }> = {
  accepted: { text: '已验收', color: 'success' },
  rejected: { text: '已驳回', color: 'error' },
};

const CASE_TAG: Record<string, { text: string; color: string }> = {
  passed: { text: '通过', color: 'green' },
  failed: { text: '失败', color: 'red' },
  skipped: { text: '跳过', color: 'default' },
};

const MONO: CSSProperties = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' };

const shortSha = (sha: string | null): string => (sha === null ? '—' : sha.slice(0, 10));

/** One hard invariant's row: the id, the name, the verdict tag and its reason; failed gates stand out. */
function InvariantRow({ invariant, token }: {
  invariant: AcceptanceInvariantView;
  token: ReturnType<typeof theme.useToken>['token'];
}): ReactNode {
  const label = invariant.gating ? (invariant.pass ? '通过' : '未通过') : '仅呈现';
  return <li
    id={`acceptance-${invariant.id.toLowerCase()}`}
    className={invariant.gating && !invariant.pass ? 'acceptance-inv-fail' : ''}
    style={{
      listStyle: 'none',
      padding: '6px 10px',
      borderRadius: 4,
      marginBottom: 4,
      ...(invariant.gating && !invariant.pass
        ? { background: token.colorErrorBg, borderInlineStart: `3px solid ${token.colorError}` }
        : {}),
    }}>
    <Space size={8} wrap>
      <Text strong style={MONO}>{invariant.id}</Text>
      <Tag color={invariant.gating ? (invariant.pass ? 'green' : 'red') : 'default'}>{label}</Tag>
      <Text style={{ fontSize: 13 }}>{invariant.name}</Text>
    </Space>
    {invariant.reason !== null && <div style={{ marginTop: 2 }}>
      <Text type={invariant.pass ? 'secondary' : 'danger'} style={{ fontSize: 12 }}>{invariant.reason}</Text>
    </div>}
  </li>;
}

/** One project's evidence block: delivery, PR, meta, commits and the per-case drill-down. */
function ProjectBlock({ project, token }: {
  project: AcceptanceProjectBlockView;
  token: ReturnType<typeof theme.useToken>['token'];
}): ReactNode {
  const [open, setOpen] = useState(false);
  const delivery = DELIVERY_TAG[project.delivery_status] ?? { text: project.delivery_status, color: 'default' };
  const firstItem = project.work_items[0] ?? null;
  const evidence = firstItem?.evidence ?? null;
  const failedCases = project.test_cases.filter(entry => entry.status === 'failed');
  const caseColumns: ColumnsType<AcceptanceCaseRowView> = [
    { title: '用例', dataIndex: 'case_id', ellipsis: true,
      render: (value: string) => <Text strong={false} style={{ fontSize: 12 }}>{value}</Text> },
    { title: '套件', dataIndex: 'suite_id', width: 130, ellipsis: true,
      render: (value: string) => <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>{value}</Text> },
    { title: '结果', dataIndex: 'status', width: 80,
      render: (value: string) => {
        const tag = CASE_TAG[value] ?? { text: value, color: 'default' };
        return <Tag color={tag.color}>{tag.text}</Tag>;
      } },
    { title: '耗时', dataIndex: 'duration_ms', width: 80,
      render: (value: number | null) => <Text type="secondary" style={{ fontSize: 12 }}>
        {value === null ? '—' : `${(value / 1000).toFixed(1)}s`}</Text> },
    { title: '错误原因', dataIndex: 'error', ellipsis: { showTitle: true },
      render: (value: string | null) => value === null
        ? <Text type="secondary" style={{ fontSize: 12 }}>—</Text>
        : <Text type="danger" style={{ fontSize: 12 }} title={value} ellipsis>{value}</Text> },
  ];
  return <Card size="small" aria-label={`项目证据 ${project.project_slug}`}
    title={<Space size={6} wrap>
      <Text strong>{project.project_name}</Text>
      <Tag color={delivery.color}>{delivery.text}</Tag>
      {project.ci_failed && <Tag color="red">CI 失败</Tag>}
    </Space>}>
    {firstItem?.pr.channel === 'unknown' && <Alert type="warning" showIcon style={{ marginBottom: 8 }}
      message="PR 状态未知" description={firstItem.pr.reason ?? '读取失败'} />}
    {firstItem?.pr.channel === 'linked' && <div style={{ marginBottom: 4 }}>
      <Space size={6} wrap>
        {firstItem.pr.pr_url !== null && firstItem.pr.pr_url.startsWith('https://')
          ? <a href={firstItem.pr.pr_url} target="_blank" rel="noreferrer"
              aria-label={`打开 ${project.project_slug} 的 PR #${firstItem.pr.pr_number}`}>
              PR #{firstItem.pr.pr_number}</a>
          : <Text>PR #{firstItem.pr.pr_number}</Text>}
        {firstItem.pr.merged && <Tag color="purple">已合并</Tag>}
        {firstItem.pr.checks === 'failed' && <Tag color="red">CI 失败</Tag>}
        {firstItem.pr.checks === 'passed' && <Tag color="green">CI 通过</Tag>}
      </Space>
    </div>}
    {evidence !== null && <Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
      分支 {evidence.branch ?? '（无）'} · 基点 {shortSha(evidence.base_sha)} → HEAD {shortSha(evidence.actual_head_sha)}
      {evidence.diff === null ? '' : ` · diff ${evidence.diff.files_changed} 文件 +${evidence.diff.insertions}/-${evidence.diff.deletions}`}
      {' '}· 采集于 {evidence.collected_at}
    </Text>}
    {evidence !== null && evidence.commits.length > 0 && <div style={{ marginTop: 4 }}>
      {evidence.commits.slice(0, 5).map(commit => <div key={commit.sha} style={{ fontSize: 12 }}>
        <Text code>{commit.short_sha}</Text> {commit.subject}
        <Text type="secondary"> · {commit.author_name}</Text>
      </div>)}
    </div>}
    <div style={{ marginTop: 8 }}>
      <Button size="small" type="link" style={{ padding: 0 }}
        aria-expanded={open} aria-label={`展开 ${project.project_slug} 的测试明细`}
        onClick={() => setOpen(value => !value)}>
        {open ? '收起测试明细' : `展开测试明细（${project.test_cases.length} 条）`}
      </Button>
      <div className="acceptance-cases" hidden={!open}>
        {project.test_cases.length === 0
          ? <Text type="secondary" style={{ fontSize: 12 }}>该项目的服务名下没有已结束运行的用例行。</Text>
          : <Table<AcceptanceCaseRowView> size="small" rowKey={entry => `${entry.suite_id}-${entry.case_id}`}
              aria-label={`${project.project_slug} 用例明细`} dataSource={project.test_cases}
              pagination={false} columns={caseColumns}
              rowClassName={(entry: AcceptanceCaseRowView) => entry.status === 'failed' ? 'acceptance-case-fail' : ''} />}
        {failedCases.length > 0 && <Alert type="error" showIcon style={{ marginTop: 8 }} role="alert"
          message={`失败定位：${[...new Set(failedCases.map(entry => entry.service)).values()].join('、')}`}
          description={<Text type="secondary" style={{ fontSize: 12 }}>{failedCases[0]!.error}</Text>} />}
      </div>
    </div>
  </Card>;
}

/**
 * The acceptance panel for one requirement: the live preview of the current version plus the whole decision
 * history. All writes go through the API's own invariant gate; this panel only renders what the server proved.
 */
export function AcceptancePanel(options: {
  requirement: Requirement;
  /** Test seam: seed the states so the static render can show them without a live fetch. Production mounts
    the panel bare, exactly like every other panel. */
  initialPreview?: AcceptancePreviewView | null;
  initialOverview?: AcceptanceOverviewView | null;
  initialError?: string;
}) {
  const { requirement } = options;
  const { token } = theme.useToken();
  const [preview, setPreview] = useState<AcceptancePreviewView | null>(options.initialPreview ?? null);
  const [overview, setOverview] = useState<AcceptanceOverviewView | null>(options.initialOverview ?? null);
  const [loadError, setLoadError] = useState(options.initialError ?? '');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [actor, setActor] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const [viewedReport, setViewedReport] = useState<AcceptanceStoredReportView | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const load = useCallback(async (): Promise<void> => {
    setLoadError('');
    try {
      const [nextPreview, nextOverview] = await Promise.all([
        getAcceptancePreview(requirement.id),
        getAcceptanceOverview(requirement.id),
      ]);
      if (mounted.current) {
        setPreview(nextPreview);
        setOverview(nextOverview);
      }
    } catch (error) {
      if (mounted.current) {
        setLoadError(error instanceof ApiError ? error.message : '验收报告读取失败');
      }
    }
  }, [requirement.id]);

  useEffect(() => { void load(); }, [load]);

  const decision: AcceptanceRecordView | null =
    overview?.records.find(record => record.requirement_version_id === preview?.report.requirement_version_id)
      ?? null;
  const report = preview?.report ?? null;
  const gatingFailed = (report?.invariants ?? []).filter(entry => entry.gating && !entry.pass);
  const acceptBlocked = gatingFailed.length > 0;
  const missingActor = actor.trim().length === 0;

  const runAction = async (action: () => Promise<void>): Promise<void> => {
    if (busy) return;
    if (!actor.trim()) { setActionError('请先填写操作人'); return; }
    setBusy(true);
    setActionError('');
    try {
      await action();
      if (mounted.current) await load();
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '操作失败，请重试');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const exportJson = (): void => {
    if (preview === null) return;
    const blob = new Blob([JSON.stringify(preview.report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `acceptance-${requirement.requirement_key}-v${report?.version ?? 0}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  interface HistoryRow {
    id: string;
    version: number;
    decision: AcceptanceDecisionState | null;
    actor: string;
    created_at: string;
    report_sha256: string;
    reason: string | null;
  }

  const historyColumns: ColumnsType<HistoryRow> = [
    { title: '版本', width: 70, render: (_, row) => <Text strong style={MONO}>V{row.version}</Text> },
    { title: '决策', width: 90, render: (_, row) => row.decision === null
      ? <Tag>无决策</Tag>
      : <Tag color={DECISION_TAG[row.decision].color}
          title={row.reason ?? undefined}>{DECISION_TAG[row.decision].text}</Tag> },
    { title: '决策人', dataIndex: 'actor', width: 110, ellipsis: true },
    { title: '采集时间', dataIndex: 'created_at', width: 190, ellipsis: true },
    { title: '快照 sha256', width: 130, render: (_, row) =>
      <Text code style={{ fontSize: 12 }} title={row.report_sha256}>{row.report_sha256.slice(0, 10)}</Text> },
    { title: '操作', width: 80, render: (_, row) => <Button size="small"
      onClick={() => { void getAcceptanceReport(requirement.id, row.id).then(setViewedReport)
        .catch(error => setActionError(error instanceof ApiError ? error.message : '报告加载失败')); }}
      aria-label={`查看 V${row.version} 的报告快照`}>查看</Button> },
  ];

  // The history rows: every snapshot with the decision that froze it (or none, if it is still only a report).
  const historyRows: HistoryRow[] = (overview?.reports ?? []).map(reportMeta => {
    const record = overview?.records.find(entry => entry.report_id === reportMeta.id) ?? null;
    return {
      id: reportMeta.id, version: reportMeta.version,
      decision: record?.decision ?? null, reason: record?.reason ?? null,
      actor: record?.actor ?? reportMeta.actor, created_at: reportMeta.created_at,
      report_sha256: reportMeta.report_sha256,
    };
  });

  const rejectedDecision = decision?.decision === 'rejected' ? decision : null;

  return <Card size="small" aria-label={`需求 ${requirement.requirement_key} 的验收报告`}
    title={<Space size={8}>验收报告 <Tag>WB-024 · 需求级验收</Tag></Space>}
    extra={<Space size={8} className="acceptance-head-extra">
      <Button size="small" aria-label="刷新验收报告" loading={preview === null && loadError === ''}
        onClick={() => void load()}>刷新</Button>
      <Button size="small" aria-label="导出报告 JSON" disabled={preview === null}
        onClick={exportJson}>导出 JSON</Button>
      <Button size="small" aria-label="打印报告" disabled={preview === null}
        onClick={() => window.print()}>打印报告</Button>
    </Space>}>
    {loadError !== '' && <Alert type="error" showIcon role="alert" style={{ marginBottom: 12 }}
      message="验收报告读取失败" description={<Space direction="vertical">
        <Text>{loadError}</Text>
        <Button size="small" aria-label="重试读取验收报告" onClick={() => void load()}>重试</Button>
      </Space>} />}
    {report !== null && <>
      {/* The report header: the four facts that pin the snapshot, in one strip. */}
      <div className="acceptance-report-strip" style={{
        background: token.colorFillQuaternary, borderRadius: 6, padding: '8px 12px', marginBottom: 12,
      }}>
        <Space size={12} wrap>
          <Text strong>{report.requirement_key} {report.title}</Text>
          <Tag color="processing">内容版本 V{report.version}</Tag>
          <Text code style={{ ...MONO, fontSize: 12 }} title={report.version_sha256}>
            {report.version_sha256.slice(0, 16)}…
          </Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            采集 {report.collected_at} · HEAD {shortSha(report.head_sha256)} · 验收条目覆盖{' '}
            {report.acceptance_coverage.covered}/{report.acceptance_coverage.total}
          </Text>
        </Space>
      </div>

      {decision !== null && <Alert role="status" style={{ marginBottom: 12 }}
        type={decision.decision === 'accepted' ? 'success' : 'error'} showIcon
        message={<Space size={8} wrap>
          <Text strong>{DECISION_TAG[decision.decision].text}</Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            决策人 {decision.actor} · {decision.created_at} · 快照 V{decision.version}（{decision.version_sha256.slice(0, 12)}…）
          </Text>
        </Space>}
        description={<Text type="secondary" style={{ fontSize: 12 }}>
          {decision.decision === 'rejected' && decision.reason !== null ? `驳回原因：${decision.reason}。` : ''}
          快照已冻结不可改写；重议须基于原版本出新草稿，验收从零开始且可追溯。
        </Text>} />}

      {/* The hard invariants: the list is the truth the server enforces, not a UI judgement. */}
      <div aria-label="硬性不变量清单" role="list" style={{ marginBottom: 12 }}>
        <Text type="secondary" style={{ fontSize: 12 }} aria-label="不变量计数">
          {report.invariants.length} 项不变量 · {report.invariants.filter(entry => entry.pass).length} 通过 ·{' '}
          {report.invariants.filter(entry => entry.gating && !entry.pass).length} 未通过
        </Text>
        <ul style={{ margin: '6px 0 0', padding: 0 }}>
          {report.invariants.map(invariant =>
            <InvariantRow key={invariant.id} invariant={invariant} token={token} />)}
        </ul>
      </div>

      {report.projects.length === 0 && <Empty description="该需求当前没有项目交付证据"
        image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginBottom: 12 }} />}
      <Space direction="vertical" size={8} style={{ width: '100%', marginBottom: 12 }}>
        {report.projects.map(project => <ProjectBlock key={project.project_id} project={project} token={token} />)}
      </Space>

      {/* The action area (undecided), the frozen strip (decided), and the rework entry (rejected). */}
      <div className="acceptance-actions">
        {decision === null && <>
          <div style={{ marginBottom: 8 }}>
            <label htmlFor="acceptance-actor" style={{ display: 'block', fontSize: 12, marginBottom: 2 }}>
              <Text type="secondary" style={{ fontSize: 12 }}>操作人（姓名 / 工号）</Text>
            </label>
            <Input id="acceptance-actor" style={{ width: 240 }} value={actor} placeholder="姓名 / 工号"
              aria-label="操作人" onChange={event => setActor(event.target.value)} />
          </div>
          <div style={{ marginBottom: 8 }}>
            <label htmlFor="acceptance-reject-reason" style={{ display: 'block', fontSize: 12, marginBottom: 2 }}>
              <Text type="secondary" style={{ fontSize: 12 }}>驳回原因（驳回时必填）</Text>
            </label>
            <Input.TextArea id="acceptance-reject-reason" rows={2} value={rejectReason}
              aria-label="驳回原因（必填）" placeholder="驳回时必须写明原因"
              onChange={event => setRejectReason(event.target.value)} />
          </div>
          {acceptBlocked && <div id="acceptance-blocked-reason" style={{ marginBottom: 8 }} role="alert">
            {gatingFailed.map(entry => <div key={entry.id}>
              <Text type="danger" style={{ fontSize: 12 }}>
                {entry.id} 未满足：{entry.reason}
              </Text>
            </div>)}
          </div>}
          <Space size={8} wrap>
            <span aria-disabled={acceptBlocked}
              aria-describedby={acceptBlocked ? 'acceptance-blocked-reason' : undefined}>
              <ConfirmAction label="验收通过" title={`确认验收通过 ${report.requirement_key} V${report.version}？`}
                description="服务端将再次逐项核验全部硬性不变量；任一不满足则拒绝落库。"
                okText="确认验收" cancelText="取消"
                disabled={acceptBlocked || missingActor} loading={busy}
                onConfirm={() => runAction(async () => {
                  await acceptRequirement(requirement.id, {
                    version: report.version, actor: actor.trim(), expectedReportId: preview?.facts_sha256,
                  });
                  setRejectReason('');
                })} />
            </span>
            <ConfirmAction danger label="驳回" title={`确认驳回 ${report.requirement_key} V${report.version}？`}
              description="驳回须填写原因；驳回不受不变量限制，任何时刻都可执行。"
              okText="确认驳回" cancelText="取消"
              disabled={missingActor || rejectReason.trim().length === 0} loading={busy}
              onConfirm={() => runAction(async () => {
                await rejectRequirement(requirement.id, {
                  version: report.version, actor: actor.trim(), reason: rejectReason.trim(),
                });
                setRejectReason('');
              })} />
          </Space>
          {acceptBlocked && <Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
            后端规则禁止验收，置灰仅为呈现；直连 API 也会得到同样的逐项 409 原因。
          </Paragraph>}
        </>}
        {decision !== null && <div
          className="acceptance-frozen"
          style={{ background: token.colorFillQuaternary, borderRadius: 6, padding: '6px 12px' }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            已冻结：V{decision.version} 已有终局决策（{DECISION_TAG[decision.decision].text} · {decision.actor}）。
            完整记录见上方横幅与版本历史；重议须出新版本。
          </Text>
        </div>}
        {rejectedDecision !== null && <Alert style={{ marginTop: 8 }} type="warning" showIcon
          message="返工追踪" description={<Space direction="vertical" size={4}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              被驳版本 V{rejectedDecision.version}（{rejectedDecision.version_sha256.slice(0, 12)}…）可复制为新草稿，
              新草稿创建后自动回链返工事件，验收从零开始。
            </Text>
            <ConfirmAction size="small" label={`复制 V${rejectedDecision.version} 为新草稿`}
              title={`确认将 V${rejectedDecision.version} 复制为新草稿并回链返工？`}
              description="历史快照保持只读；复制会生成一个新版本，并把新版本 id 回链到被驳快照。"
              okText="确认复制" cancelText="取消" loading={busy}
              onConfirm={() => runAction(async () => {
                const current = await getRequirement(requirement.id);
                const restored = await restoreRequirement(requirement.id, {
                  version: rejectedDecision.version, expectedRevision: current.revision,
                  actor: actor.trim(), summary: `复制 V${rejectedDecision.version} 为新草稿（返工回链）`,
                });
                await linkAcceptanceRework(requirement.id, {
                  version: rejectedDecision.version, newVersion: restored.current_version, actor: actor.trim(),
                });
              })} />
          </Space>} />}
      </div>

      {actionError !== '' && <Alert type="error" showIcon role="alert" style={{ marginBottom: 12 }}
        message="操作失败" description={actionError} />}

      {/* The version history: every snapshot and the decision that froze it. */}
      <div className="acceptance-history">
        <Text strong style={{ display: 'block', marginBottom: 6, fontSize: 13 }}>报告版本历史</Text>
        <DataTable aria-label="验收报告版本历史" rowKey="id" dataSource={historyRows}
          tableLayout="fixed" scroll={{ x: 720 }} columns={historyColumns}
          pagination={{ pageSize: 5, size: 'small', hideOnSinglePage: true }} />
        {viewedReport !== null && <Card size="small" style={{ marginTop: 8 }}
          title={<Space size={8}>快照 V{viewedReport.version}
            <Text code style={{ fontSize: 12 }} title={viewedReport.report_sha256}>
              {viewedReport.report_sha256.slice(0, 12)}…
            </Text>
          </Space>}
          extra={<Button size="small" aria-label="关闭快照查看" onClick={() => setViewedReport(null)}>关闭</Button>}>
          <ul style={{ margin: 0, padding: 0 }}>
            {viewedReport.invariants.map(invariant =>
              <InvariantRow key={invariant.id} invariant={invariant} token={token} />)}
          </ul>
          <Text type="secondary" style={{ fontSize: 12 }}>
            采集 {viewedReport.report.collected_at} · 项目 {viewedReport.report.projects.length} 个 ·
            {' '}套件 {viewedReport.report.suites.length} 个 · 决策人 {viewedReport.actor}
          </Text>
        </Card>}
        <Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
          决策与快照一经落库即不可改写；每版本至多一条终局决策，重复决策以冲突失败。
          报告在决策时冻结为不可变快照，其 sha256 与存储内容一致，可随时复核。
        </Paragraph>
        <Paragraph type="secondary" style={{ fontSize: 12, margin: 0 }}>
          环境汇总仅在本报告呈现（INV-5），不作为硬性门槛；返工以审计事件回链新草稿版本，可追溯到被驳快照。
        </Paragraph>
      </div>
    </>}
  </Card>;
}
