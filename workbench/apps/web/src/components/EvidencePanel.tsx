import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { Alert, Button, Card, Collapse, Empty, Select, Space, Table, Tag, Typography } from 'antd';
import {
  ApiError, getRequirementEvidence,
  type EvidenceFileChangeView, type EvidenceWorkItemRowView, type Requirement,
} from '../api/client';

const { Text } = Typography;

type PanelState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; rows: EvidenceWorkItemRowView[] };

/** The delivery states a reviewer reads, one tag each; nothing here says pushed or merged without a fact. */
const DELIVERY_TAG: Record<string, { text: string; color: string }> = {
  unprepared: { text: '未准备', color: 'default' },
  unavailable: { text: '证据不可读', color: 'red' },
  uncommitted: { text: '未提交', color: 'orange' },
  committed: { text: '已提交未推送', color: 'gold' },
  pushed: { text: '已推送', color: 'green' },
  pr_opened: { text: 'PR 已开启', color: 'blue' },
  pr_merged: { text: 'PR 已合并', color: 'purple' },
};

const INCONSISTENCY_TEXT: Record<string, string> = {
  head_mismatch: '数据库记录的 head 与工作区实际 HEAD 不一致',
  base_rebased: '基点已不在分支历史中（变基或强推）',
};

const shortSha = (sha: string | null): string => (sha === null ? '（无）' : sha.slice(0, 10));

const prLineOf = (row: EvidenceWorkItemRowView): ReactElement => {
  const pr = row.pr;
  if (pr.channel === 'unknown') {
    return <Text type="warning">PR 状态未知：{pr.reason ?? '读取失败'}</Text>;
  }
  if (pr.channel === 'none') return <Text type="secondary">无 PR（工单没有已开启的 PR）</Text>;
  const label = `PR #${pr.pr_number}`;
  const link = pr.pr_url !== null && pr.pr_url.startsWith('https://')
    ? <a href={pr.pr_url} target="_blank" rel="noreferrer" aria-label={`打开 ${label}`}>{label}</a>
    : <Text>{label}</Text>;
  return <Space size={4} wrap>{link}
    {pr.merged && <Tag color="purple">已合并</Tag>}
    {pr.checks === 'failed' && <Tag color="red">CI 失败</Tag>}
    {pr.checks === 'passed' && <Tag color="green">CI 通过</Tag>}
  </Space>;
};

/** One work item's evidence card: the facts it proved, the facts it honestly could not, and the runs it ran. */
function EvidenceRow({ row }: { row: EvidenceWorkItemRowView }) {
  const tag = DELIVERY_TAG[row.delivery_status] ?? { text: row.delivery_status, color: 'default' };
  return <Card size="small" aria-label={`证据 ${row.project_slug}`}
    title={<Space size={6} wrap>
      <Text strong>{row.project_name}</Text>
      <Tag color={tag.color}>{tag.text}</Tag>
      {row.ci_failed && <Tag color="red">ci_failed</Tag>}
      {row.evidence?.dirty && <Tag color="orange">有未提交变更</Tag>}
      {row.workspace_state !== null && <Tag>{row.workspace_state}</Tag>}
    </Space>}>
    {row.delivery_status === 'unprepared' && <Empty description="该工作项尚无活动工作区映射，未准备，不虚构证据"
      image={Empty.PRESENTED_IMAGE_SIMPLE} />}
    {row.delivery_status !== 'unprepared' && row.evidence === null &&
      <Alert type="warning" showIcon message="工作区证据不可读"
        description={row.evidence_error ?? '工作区的 Git 事实无法读取'} />}
    {row.evidence !== null && <>
      {row.inconsistencies.length > 0 && <Alert type="warning" showIcon style={{ marginBottom: 8 }}
        message="证据不一致（以标注为准，不做隐式对齐）"
        description={<ul style={{ margin: 0, paddingLeft: 20 }}>
          {row.inconsistencies.map((entry, index) => <li key={`${entry.kind}-${index}`}>
            {INCONSISTENCY_TEXT[entry.kind] ?? entry.kind}
            ：记录 {shortSha(entry.recorded_head_sha)} / 实际 {shortSha(entry.actual_head_sha)} /
            基点 {shortSha(entry.base_sha)}
          </li>)}
        </ul>} />}
      <Space direction="vertical" size={2} style={{ width: '100%' }}>
        <Space size={8} wrap>
          {prLineOf(row)}
        </Space>
        <Text type="secondary" style={{ fontSize: 12 }}>
          分支 {row.evidence.branch ?? '（无）'} · 基点 {shortSha(row.evidence.base_sha)} → 实际 HEAD
          {' '}{shortSha(row.evidence.actual_head_sha)}
          {row.evidence.upstream_branch === null ? ' · 无 upstream（如实视为未推送）'
            : ` · upstream ${row.evidence.upstream_branch}（tip ${shortSha(row.evidence.upstream_tip_sha)}）`}
        </Text>
        <Text type="secondary" style={{ fontSize: 12 }}>
          {row.evidence.diff === null ? 'diff 统计不可读'
            : `diff：${row.evidence.diff.files_changed} 个文件，+${row.evidence.diff.insertions} / -${row.evidence.diff.deletions}`}
          {' '}· 采集于 {row.evidence.collected_at}
        </Text>
        <Text type="secondary" style={{ fontSize: 12 }}>
          Remote：{row.evidence.remote_url ?? '（未配置 origin）'}
        </Text>
        {row.runs.length > 0 && <Space size={6} wrap style={{ marginTop: 2 }}>
          <Text type="secondary" style={{ fontSize: 12 }}>执行 Run：</Text>
          {row.runs.map(run => <Text key={run.run_id} code style={{ fontSize: 12 }}>
            {run.status} · {run.events_path}
          </Text>)}
        </Space>}
      </Space>
      <Collapse size="small" style={{ marginTop: 8 }} aria-label={`展开证据明细 ${row.project_slug}`}
        items={[{
          key: 'detail', label: '展开 diff 明细与提交',
          children: <>
            <Table<EvidenceWorkItemRowView['evidence'] extends null ? never : NonNullable<EvidenceWorkItemRowView['evidence']>['file_changes'][number]>
              rowKey="path" aria-label={`文件变化 ${row.project_slug}`} dataSource={row.evidence.file_changes}
              size="small" pagination={false} tableLayout="fixed" scroll={{ x: 420 }} columns={[
                { title: '文件', dataIndex: 'path', ellipsis: true },
                { title: '+', dataIndex: 'added', width: 70 },
                { title: '-', dataIndex: 'deleted', width: 70 },
                { title: '二进制', dataIndex: 'binary', width: 80,
                  render: (binary: boolean) => binary ? '是' : '否' },
              ]} />
            <Text strong style={{ display: 'block', marginTop: 8, fontSize: 12 }}>提交记录</Text>
            {row.evidence.commits.length === 0 && <Text type="secondary" style={{ fontSize: 12 }}>无提交</Text>}
            {row.evidence.commits.map(commit => <div key={commit.sha} style={{ fontSize: 12 }}>
              <Text code>{commit.short_sha}</Text> {commit.subject}
              <Text type="secondary"> · {commit.author_name} · {commit.committed_at}</Text>
            </div>)}
          </>,
        }]} />
    </>}
  </Card>;
}

/**
 * The cross-project code evidence of WB-020, folded under a requirement's details (the mount ruling: one
 * requirement page, every project's real code change, no new route). Everything renders as plain React text:
 * the Git facts come from the read-only evidence API, an unknown PR is never shown as "no PR", and the
 * project Select narrows the answer through the API's own project filter.
 */
export function EvidencePanel({ requirement }: { requirement: Requirement }) {
  const [state, setState] = useState<PanelState>({ status: 'idle' });
  const [picked, setPicked] = useState<string | undefined>();
  const [activeKey, setActiveKey] = useState<string[]>([]);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const load = useCallback(async (projectId?: string): Promise<void> => {
    setState({ status: 'loading' });
    try {
      const answer = await getRequirementEvidence(requirement.id,
        projectId === undefined ? {} : { projectId });
      if (mounted.current) setState({ status: 'ready', rows: answer.work_items });
    } catch (error) {
      if (mounted.current) {
        setState({ status: 'error', message: error instanceof ApiError ? error.message : '代码证据读取失败' });
      }
    }
  }, [requirement.id]);

  const projects = state.status === 'ready'
    ? [...new Map(state.rows.map(row => [row.project_id, row.project_name])).entries()]
    : [];

  return <Collapse aria-label={`需求 ${requirement.requirement_key} 的代码证据`} activeKey={activeKey}
    onChange={keys => {
      const next = Array.isArray(keys) ? keys : [keys];
      setActiveKey(next);
      if (next.length > 0 && state.status === 'idle') void load();
    }}
    items={[{
      key: 'evidence', label: '代码证据（各项目 worktree 的真实 Git 事实，只读）',
      children: <Space direction="vertical" size="small" style={{ width: '100%' }}>
        <Space size={8} wrap>
          <Select style={{ width: 240 }} placeholder="全部项目" aria-label="选择证据项目"
            value={picked} allowClear
            onChange={value => { setPicked(value); void load(value); }}
            options={projects.map(([id, name]) => ({ value: id, label: name }))} />
          <Button size="small" aria-label="刷新证据" loading={state.status === 'loading'}
            onClick={() => void load(picked)}>刷新</Button>
        </Space>
        {state.status === 'idle' && <Text type="secondary">展开后读取各项目工作区的代码证据。</Text>}
        {state.status === 'loading' && <Text aria-label="代码证据加载中">正在读取…</Text>}
        {state.status === 'error' && <Alert type="error" showIcon message="代码证据读取失败"
          description={<Space direction="vertical"><Text>{state.message}</Text>
            <Button size="small" onClick={() => void load(picked)}>重试</Button></Space>} />}
        {state.status === 'ready' && state.rows.length === 0 &&
          <Empty description="该需求下没有执行工作项，暂无代码证据" image={Empty.PRESENTED_IMAGE_SIMPLE} />}
        {state.status === 'ready' && state.rows.map(row => <EvidenceRow key={row.work_item_id} row={row} />)}
      </Space>,
    }]} />;
}
