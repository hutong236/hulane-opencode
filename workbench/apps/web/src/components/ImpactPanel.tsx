import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Drawer, Empty, Input, Select, Space, Tag, Typography } from 'antd';
import {
  addImpactCandidate, analyzeImpact, ApiError, deleteImpactAnalysis, getProjects, patchImpactCandidate,
  recommendImpact, removeImpactCandidate,
  type ImpactCandidateView, type ImpactRead, type RegisteredProject,
} from '../api/client';
import type { Requirement } from '../api/client';
import { ConfirmAction } from './UiPrimitives';

const { Text, Paragraph } = Typography;

type ImpactState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; read: ImpactRead };

const SOURCE_TEXT: Record<string, string> = { rule: '规则', ai: 'AI 推荐', manual: '人工添加' };
const STATUS_TAG: Record<string, { text: string; color: string }> = {
  pending: { text: '待审核', color: 'orange' },
  approved: { text: '已批准', color: 'green' },
  rejected: { text: '已驳回', color: 'default' },
};

/**
 * The impact panel of one requirement (WB-007): run the static rules for the current version, review the candidates
 * a person then owns — approve or reject, edit the reasons, add one by hand or remove one — and see the gate: only
 * approved projects may ever be triggered. Unreviewed results never execute.
 */
export function ImpactPanel({ requirement, open, onClose }: { requirement: Requirement; open: boolean; onClose: () => void }) {
  const [state, setState] = useState<ImpactState>({ status: 'loading' });
  const [analyzing, setAnalyzing] = useState(false);
  const [actionError, setActionError] = useState('');
  const [projects, setProjects] = useState<RegisteredProject[]>([]);
  const [pickedProject, setPickedProject] = useState<string | undefined>();
  const [adding, setAdding] = useState(false);
  const [aiError, setAiError] = useState('');
  const [recommending, setRecommending] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draftReasons, setDraftReasons] = useState('');
  const [saving, setSaving] = useState('');
  // The REQ-50 delete of the analysis on show: the ask is in flight, the refusal shows where the others do.
  const [deletingAnalysis, setDeletingAnalysis] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const read = await analyzeImpact(requirement.id, signal);
      if (mounted.current && !signal?.aborted) { setState({ status: 'ready', read }); setActionError(''); }
    } catch (error) {
      if (signal?.aborted) return;
      if (mounted.current) {
        setState({ status: 'error', message: error instanceof ApiError ? error.message : '影响分析失败，请重试' });
      }
    }
  }, [requirement.id]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setState({ status: 'loading' });
    // The signal cancels this mount's analyze when StrictMode immediately re-runs the effect, so only one
    // POST reaches the server and no late response clobbers the state the second mount set.
    void refresh(controller.signal);
    getProjects(controller.signal).then(rows => {
      if (mounted.current && !controller.signal.aborted) setProjects(rows);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [open, refresh]);

  const patch = async (candidate: ImpactCandidateView, input: {
    status?: 'pending' | 'approved' | 'rejected'; reasons?: string[];
  }): Promise<void> => {
    if (saving) return;
    setSaving(candidate.id);
    setActionError('');
    try {
      const analysisId = state.status === 'ready' ? state.read.analysis.id : '';
      const result = await patchImpactCandidate(requirement.id, analysisId,
        candidate.id, { expectedRevision: candidate.revision, ...input });
      if (!mounted.current) return;
      if (state.status === 'ready') {
        // The server is the authority on the gate: its approved list replaces the local guess.
        const candidates = state.read.candidates.map(row => row.id === result.candidate.id ? result.candidate : row);
        setState({ status: 'ready', read: { ...state.read, candidates, approved: result.approved } });
      }
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '评审失败，请重试');
    } finally {
      if (mounted.current) setSaving('');
    }
  };
  /** The optional AI recommendation: a failure degrades to the rule result, which stays on the page. */
  const recommend = async (): Promise<void> => {
    if (recommending || state.status !== 'ready') return;
    const controller = new AbortController();
    setRecommending(true);
    setAiError('');
    try {
      const result = await recommendImpact(requirement.id, state.read.analysis.id, controller.signal);
      if (!mounted.current) return;
      setState({ status: 'ready', read: { ...state.read, candidates: result.candidates, approved: result.approved } });
      if (result.aiError) setAiError(result.aiError);
    } catch (error) {
      if (mounted.current) setAiError(error instanceof ApiError ? error.message : 'AI 推荐失败，请重试');
    } finally {
      if (mounted.current) setRecommending(false);
    }
  };
  const addManual = async (): Promise<void> => {
    if (adding || pickedProject === undefined || state.status !== 'ready') return;
    setAdding(true);
    setActionError('');
    try {
      const candidate = await addImpactCandidate(requirement.id, state.read.analysis.id, pickedProject);
      if (!mounted.current) return;
      setState({ status: 'ready', read: { ...state.read, candidates: [...state.read.candidates, candidate] } });
      setPickedProject(undefined);
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '添加候选失败，请重试');
    } finally {
      if (mounted.current) setAdding(false);
    }
  };
  const remove = async (candidateId: string): Promise<void> => {
    if (state.status !== 'ready') return;
    try {
      await removeImpactCandidate(requirement.id, state.read.analysis.id, candidateId);
      if (!mounted.current) return;
      const candidates = state.read.candidates.filter(row => row.id !== candidateId);
      const approved = candidates.filter(row => row.status === 'approved').map(row => row.project_id);
      setState({ status: 'ready', read: { ...state.read, candidates, approved } });
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '移除失败，请重试');
    }
  };
  const saveReasons = async (candidate: ImpactCandidateView): Promise<void> => {
    if (state.status !== 'ready') return;
    const reasons = draftReasons.split('\n').map(line => line.trim()).filter(line => line);
    await patch(candidate, { reasons });
    setEditing(null);
  };
  // REQ-50: deletes the analysis on show — its candidates cascade, so the review states and reasons a person
  // edited are lost with them. After the delete the drawer closes: reopening (or 重新分析) runs the rules
  // again and builds a fresh analysis of the same version.
  const removeAnalysis = async (): Promise<void> => {
    if (state.status !== 'ready' || deletingAnalysis) return;
    setDeletingAnalysis(true);
    setActionError('');
    try {
      await deleteImpactAnalysis(requirement.id, state.read.analysis.id);
      if (!mounted.current) return;
      onClose();
    } catch (error) {
      if (mounted.current) setActionError(error instanceof ApiError ? error.message : '删除失败，请重试');
    } finally {
      if (mounted.current) setDeletingAnalysis(false);
    }
  };

  const versionNote = state.status === 'ready'
    ? `版本 ${new Date(state.read.analysis.created_at).toLocaleString()} 的分析结果`
    : '';

  return <Drawer open={open} onClose={onClose} width={680} destroyOnClose
    title={`影响分析 — ${requirement.requirement_key}`} aria-label={`需求 ${requirement.requirement_key} 的影响分析`}>
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Text type="secondary">静态规则按需求内容（含环境字段）匹配已登记项目的标签、接口路径与名称。每个候选须经人工审核；未审核结果不会触发任何执行。</Text>
      <Button type="primary" aria-label="重新运行影响分析" loading={analyzing} onClick={() => { setAnalyzing(true); void refresh().finally(() => setAnalyzing(false)); }}>
        重新分析当前版本
      </Button>
      <Button aria-label="请求 AI 推荐候选项目" loading={recommending}
        onClick={() => void recommend()}>AI 推荐候选项目</Button>
      {state.status === 'loading' && <Text aria-label="影响分析加载中">正在分析…</Text>}
      {state.status === 'error' && <Alert type="error" showIcon message="影响分析失败"
        description={<Space direction="vertical"><Text>{state.message}</Text>
          <Button size="small" onClick={() => void refresh()}>重试分析</Button></Space>} />}
      {state.status === 'ready' && <>
        {/* REQ-50:删除本次分析本体——候选随删与人工编辑丢失在确认文案里说清；删除后抽屉关闭，重新打开即重分析。 */}
        <Space size="small" wrap style={{ width: '100%' }} aria-label="本次分析">
          <Text type="secondary" aria-label="分析时间">{versionNote}</Text>
          <ConfirmAction size="small" danger label="删除本次分析" okText="确认删除"
            title="确认删除本次分析？"
            description="删除该分析本体，其全部候选随之删除，人工编辑的评审状态与理由一并丢失；删除后可重新分析当前版本。"
            ariaLabel="删除本次分析" loading={deletingAnalysis} disabled={deletingAnalysis}
            onConfirm={() => void removeAnalysis()} />
        </Space>
        {state.read.candidates.length === 0
          ? <Empty description="规则未命中任何项目；可手动添加候选" aria-label="无候选" />
          : <Space direction="vertical" size="small" style={{ width: '100%' }} aria-label="影响候选列表">
              {state.read.candidates.map(candidate => <Card size="small" key={candidate.id}
                aria-label={`候选 ${candidate.project_name}`}>
                <Space size="small" wrap style={{ marginBottom: 4 }}>
                  <Text strong>{candidate.project_name}</Text>
                  <Tag>{SOURCE_TEXT[candidate.source] ?? candidate.source}</Tag>
                  <Tag color={STATUS_TAG[candidate.status]?.color ?? 'default'}>
                    {STATUS_TAG[candidate.status]?.text ?? candidate.status}
                  </Tag>
                </Space>
                {editing === candidate.id ? <>
                  <Input.TextArea value={draftReasons} onChange={event => setDraftReasons(event.target.value)}
                    aria-label={`编辑 ${candidate.project_name} 的理由`} autoSize={{ minRows: 2, maxRows: 6 }} />
                  <Space size="small" style={{ marginTop: 4 }}>
                    <Button size="small" type="primary" aria-label="保存理由" loading={saving === candidate.id}
                      onClick={() => void saveReasons(candidate)}>保存理由</Button>
                    <Button size="small" aria-label="放弃编辑理由" onClick={() => setEditing(null)}>放弃</Button>
                  </Space>
                </> : <>
                  {candidate.reasons.map((reason, index) => <Paragraph key={index} style={{ fontSize: 12, marginBottom: 2 }}>
                    • {reason}
                  </Paragraph>)}
                  <Space size="small" style={{ marginTop: 4 }} wrap>
                    {candidate.status !== 'approved' && <Button size="small" type="primary" aria-label={`批准 ${candidate.project_name}`}
                      loading={saving === candidate.id} onClick={() => void patch(candidate, { status: 'approved' })}>批准</Button>}
                    {candidate.status !== 'rejected' && <Button size="small" danger aria-label={`驳回 ${candidate.project_name}`}
                      loading={saving === candidate.id} onClick={() => void patch(candidate, { status: 'rejected' })}>驳回</Button>}
                    <Button size="small" aria-label={`编辑 ${candidate.project_name} 的理由`}
                      onClick={() => { setEditing(candidate.id); setDraftReasons(candidate.reasons.join('\n')); }}>编辑理由</Button>
                    <Button size="small" danger type="text" aria-label={`移除候选 ${candidate.project_name}`}
                      onClick={() => void remove(candidate.id)}>移除</Button>
                  </Space>
                </>}
              </Card>)}
            </Space>}
        {/* The manual add stays available with zero candidates: the empty state promises it, so it must be here. */}
        <Space size="small" wrap aria-label="手动添加候选">
          <Select style={{ width: 280 }} placeholder="手动添加候选项目…" aria-label="选择要手动添加的项目"
            value={pickedProject} onChange={value => setPickedProject(value)} loading={adding}
            options={projects.filter(row => !state.read.candidates.some(candidate => candidate.project_id === row.id))
              .map(row => ({ value: row.id, label: `${row.name}（${row.slug}）` }))} />
          <Button aria-label="添加手动候选" loading={adding} disabled={pickedProject === undefined}
            onClick={() => void addManual()}>添加候选</Button>
        </Space>
        {aiError && <Alert type="warning" showIcon message="AI 推荐不可用（规则结果不受影响）" description={aiError} />}
      {actionError && <Alert type="error" showIcon message={actionError} />}
        <Card size="small" title="执行门禁" aria-label="已批准项目门禁">
          {state.read.approved.length === 0
            ? <Text type="secondary">尚无已批准项目；未审核结果不会触发任何执行。</Text>
            : <Space size="small" wrap aria-label="已批准项目列表">
                {state.read.approved.map(projectId => {
                  const candidate = state.read.candidates.find(row => row.project_id === projectId);
                  return <Tag key={projectId} color="green">{candidate?.project_name ?? projectId}</Tag>;
                })}
              </Space>}
        </Card>
      </>}
    </Space>
  </Drawer>;
}
