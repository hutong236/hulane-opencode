import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  Alert, Button, Card, Checkbox, Drawer, Empty, Input, InputNumber, Popconfirm, Select, Space,
  Switch, Table, Tag, Timeline, Typography, message,
} from 'antd';
import {
  Background, BackgroundVariant, Handle, Position, ReactFlow,
  type Connection, type Edge, type EdgeChangeset, type Node, type NodeChangeset, type NodeProps,
  type NodeTypes,
} from '@xyflow/react';
import {
  DESIGNER_REFUSAL_MESSAGES, WorkflowDefinitionErrorsError, createDesignerDraft,
  deletePublishedDefinition, exportDesignerDefinition, getDesignerDraft, getProjects,
  importDesignerEnvelope, listDesignerDrafts, listPublishedWorkflows, previewDesignerDraft,
  publishDesignerDraft, updateDesignerDraft, type RegisteredProject, type WorkflowDraftView,
  type WorkflowPointerView, type WorkflowPreviewView,
} from '../api/client';
import {
  MAX_CANVAS_STEPS, STEP_KIND_GROUPS, WORKFLOW_STEP_KINDS, addStep, connect, dependsOnCandidates,
  disconnect, edgeViewModel, nodeViewModel, removeStep, renameStep, simulateAdvance, stepsToCanvas,
  type WorkflowDocumentInput, type WorkflowStepInput,
} from './workflow-canvas';
import { STEP_KIND_TITLES } from './workflow-kinds';
import { ConfirmAction } from './UiPrimitives';
import { WorkflowNodeCardView } from './WorkflowNodeCard';

const { Text, Paragraph } = Typography;

/**
 * The workflow designer of REQ-27 (WB-027 CP2) at /workflows/designer (D2): toolbar, node palette,
 * the @xyflow/react canvas (D1) whose document ⇄ canvas conversion lives in workflow-canvas.ts, the
 * per-kind property sidebar, the status bar and the preview / template-library drawers. Layout
 * coordinates persist in the draft document only and never travel in published bytes (D3); the
 * environment-facts source is the draft's own binding, the explicit project select being the override
 * (D4); the honest states are presented as they are — since REQ-37 (D6 收窄) an agent step is annotated
 * as running through the proven read-only agent and an mcp step as validating against the host's
 * read-only status list, while project_task keeps its 暂无执行器 fail-closed annotation. The preview and
 * its simulated advance are zero-write presentations over the stored draft bytes, never over a
 * hypothetical backend.
 */

interface DesignerFlowData extends Record<string, unknown> {
  vm: ReturnType<typeof nodeViewModel>;
  invalid: boolean;
}
type DesignerFlowNode = Node<DesignerFlowData, 'workflow'>;
type DesignerFlowEdge = Edge;

/** The draft's decoded document narrowed to the five-field steps plus the layout the canvas holds. */
function documentOf(draft: WorkflowDraftView): WorkflowDocumentInput {
  const steps: WorkflowStepInput[] = [];
  for (const raw of draft.document.steps) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    if (typeof row.key !== 'string' || typeof row.kind !== 'string') continue;
    steps.push({
      key: row.key,
      kind: row.kind,
      ...(Array.isArray(row.dependsOn) && row.dependsOn.every(item => typeof item === 'string')
        ? { dependsOn: row.dependsOn as string[] } : {}),
      ...(Number.isSafeInteger(row.timeoutMs) ? { timeoutMs: row.timeoutMs as number } : {}),
      ...(row.payload !== undefined && row.payload !== null && typeof row.payload === 'object' && !Array.isArray(row.payload)
        ? { payload: row.payload as Record<string, unknown> } : {}),
    });
  }
  const layoutRaw = (draft.document as Record<string, unknown>).layout;
  const layout: Record<string, { x: number; y: number }> = {};
  if (layoutRaw && typeof layoutRaw === 'object' && !Array.isArray(layoutRaw)) {
    for (const [key, value] of Object.entries(layoutRaw as Record<string, unknown>)) {
      if (value && typeof value === 'object' && !Array.isArray(value) &&
          Number.isFinite((value as { x?: unknown }).x) && Number.isFinite((value as { y?: unknown }).y)) {
        layout[key] = { x: (value as { x: number }).x, y: (value as { y: number }).y };
      }
    }
  }
  return { steps, ...(Object.keys(layout).length === 0 ? {} : { layout }) };
}

/** The keys a server itemized validation report locates: every leading `key:` prefix it names. */
function errorKeysOf(errors: readonly string[]): Set<string> {
  const keys = new Set<string>();
  for (const error of errors) {
    const match = /^([a-z0-9][a-z0-9-]{0,63}):/.exec(error);
    if (match !== null) keys.add(match[1]!);
  }
  return keys;
}

const STEP_TITLE_OF = (kind: string): string =>
  STEP_KIND_TITLES[kind as keyof typeof STEP_KIND_TITLES] ?? kind;

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready' };

const TRANSIENT_MS = 2_600;

export function WorkflowDesignerPanel() {
  const [load, setLoad] = useState<LoadState>({ status: 'ready' });
  const [drafts, setDrafts] = useState<WorkflowDraftView[]>([]);
  const [draftId, setDraftId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [revision, setRevision] = useState(0);
  const [document, setDocument] = useState<WorkflowDocumentInput>({ steps: [] });
  const [storedDocument, setStoredDocument] = useState<WorkflowDocumentInput | null>(null);
  const [dirty, setDirty] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [saving, setSaving] = useState(false);
  const [projects, setProjects] = useState<RegisteredProject[]>([]);
  const [projectId, setProjectId] = useState<string | undefined>(undefined);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [connectMode, setConnectMode] = useState(false);
  const [connectingSource, setConnectingSource] = useState<string | null>(null);
  const [rejected, setRejected] = useState<{ source: string; target: string; error: string } | null>(null);
  const [serverErrors, setServerErrors] = useState<string[]>([]);
  const [preview, setPreview] = useState<WorkflowPreviewView | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [published, setPublished] = useState<WorkflowPointerView[]>([]);
  const [deleteCandidate, setDeleteCandidate] = useState<string | null>(null);
  const [templateName, setTemplateName] = useState('hulane-dev-template');
  const [importText, setImportText] = useState('');
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [messageApi, contextHolder] = message.useMessage();
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const rejectTimer = useRef<number | undefined>(undefined);

  /* ------------------------------ data loading ------------------------------ */

  const refreshLists = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const [draftList, publishedList] = await Promise.all([
        listDesignerDrafts(signal), listPublishedWorkflows(signal),
      ]);
      if (signal?.aborted) return;
      setDrafts(draftList);
      setPublished(publishedList);
    } catch { /* the drawer shows its own empty state; the toolbar stays usable */ }
  }, []);

  const loadDraft = useCallback(async (id: string, signal?: AbortSignal): Promise<void> => {
    try {
      const draft = await getDesignerDraft(id, signal);
      if (signal?.aborted) return;
      const parsed = documentOf(draft);
      setDraftId(draft.id);
      setDraftName(draft.name);
      setRevision(draft.revision);
      setDocument(parsed);
      setStoredDocument(parsed);
      setProjectId(draft.project_id ?? undefined);
      setDirty(false);
      setConflict(false);
      setSavedAt(null);
      setServerErrors([]);
      setSelectedKey(null);
      setTitles({});
      setLoad({ status: 'ready' });
    } catch (error) {
      if (signal?.aborted) return;
      setLoad({ status: 'error', message: error instanceof Error ? error.message : '草稿读取失败' });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void (async (): Promise<void> => {
      try {
        const projectList = await getProjects(controller.signal);
        if (!controller.signal.aborted) setProjects(projectList);
      } catch { /* the target select shows empty; publishing fails closed if it needs facts */ }
      await refreshLists(controller.signal);
    })();
    return () => controller.abort();
  }, [refreshLists]);

  useEffect(() => () => window.clearTimeout(rejectTimer.current), []);

  /* ------------------------- REQ-51: the published delete ------------------------- */

  const [deletingPublished, setDeletingPublished] = useState<string | null>(null);

  // One published name is deleted outright — versions, pointer and publish-chain audit events leave
  // together (the approved channel). A run still referencing any version of the name is the API's 409
  // `run_reference`, said in the page's words by the client's CLEANUP_REFUSALS mapping; the notice is
  // the stateful one (the toast path is unreliable under React 19).
  const deletePublishedAction = useCallback(async (name: string): Promise<void> => {
    if (deletingPublished !== null) return;
    setDeletingPublished(name);
    try {
      await deletePublishedDefinition(name);
      setNotice({ type: 'success', text: `已删除已发布定义 ${name}：其发布链审计事件、发布指针与全部版本定义一并消失` });
      await refreshLists();
    } catch (error) {
      const text = error instanceof Error ? error.message : '已发布定义删除失败';
      setNotice({ type: 'error', text });
    } finally {
      setDeletingPublished(null);
    }
  }, [deletingPublished, refreshLists]);

  /* --------------------------- canvas ⇄ document ---------------------------- */

  const stepByKey = useMemo(() => new Map(document.steps.map(step => [step.key, step] as const)), [document]);
  const invalidKeys = useMemo(() => errorKeysOf(serverErrors), [serverErrors]);
  const canvas = useMemo(() => stepsToCanvas(document), [document]);
  const dependencyCount = document.steps.reduce((total, step) => total + (step.dependsOn?.length ?? 0), 0);

  const [flowNodes, setFlowNodes] = useState<DesignerFlowNode[]>([]);
  const [flowEdges, setFlowEdges] = useState<DesignerFlowEdge[]>([]);

  // The canvas model follows the document; existing positions survive every edit (dragging stays put).
  useEffect(() => {
    setFlowNodes(previous => {
      const positions = new Map(previous.map(node => [node.id, node.position] as const));
      return canvas.nodes.flatMap(node => {
        const step = stepByKey.get(node.key);
        if (step === undefined) return [];
        return [{
          id: node.key, type: 'workflow' as const,
          position: positions.get(node.key) ?? { x: node.x, y: node.y },
          data: {
            vm: nodeViewModel(step, { invalid: invalidKeys.has(node.key) }),
            invalid: invalidKeys.has(node.key),
          },
        }];
      });
    });
  }, [canvas, stepByKey, invalidKeys]);

  useEffect(() => {
    const edges: DesignerFlowEdge[] = canvas.edges.map(edge => {
      const model = edgeViewModel(edge);
      return {
        id: model.id, source: model.source, target: model.target,
        className: 'wf-edge', deletable: true,
      };
    });
    if (rejected !== null) {
      // The refused edge shows itself as the dashed red edge for its short lifetime; it never lands.
      const model = edgeViewModel({
        id: `rejected-${rejected.source}-${rejected.target}`,
        source: rejected.source, target: rejected.target,
      }, true);
      edges.push({
        id: model.id, source: model.source, target: model.target,
        className: 'wf-edge-rejected', deletable: false,
      });
    }
    setFlowEdges(edges);
  }, [canvas, rejected]);

  const applyEdit = useCallback((next: WorkflowDocumentInput | null, error?: string): void => {
    if (next === null) {
      if (error !== undefined) messageApi.error(error);
      return;
    }
    setDocument(next);
    setDirty(true);
  }, [messageApi]);

  const refuseWithCycle = useCallback((source: string, target: string, error: string): void => {
    setRejected({ source, target, error });
    window.clearTimeout(rejectTimer.current);
    rejectTimer.current = window.setTimeout(() => setRejected(null), TRANSIENT_MS);
  }, []);

  const attemptConnect = useCallback((source: string, target: string): void => {
    if (source === target) return;
    const result = connect(document, source, target);
    if (result.ok) {
      setRejected(null);
      applyEdit(result.document);
      return;
    }
    refuseWithCycle(source, target, result.error);
  }, [document, applyEdit, refuseWithCycle]);

  const onConnect = useCallback((connection: Connection): void => {
    if (connection.source === null || connection.target === null) return;
    attemptConnect(connection.source, connection.target);
  }, [attemptConnect]);

  const onNodesChange = useCallback((changes: NodeChangeset<DesignerFlowNode>): void => {
    // v13 hands the change queue over as a changeset object; applyTo is its own canonical application,
    // and the two change kinds we own (drag-end layout, removal) are read back through getByType.
    setFlowNodes(previous => changes.applyTo(previous));
    for (const change of changes.getByType('position')) {
      if (change.dragging === false && change.position !== undefined) {
        setDocument(previous => ({
          ...previous,
          layout: { ...(previous.layout ?? {}), [change.id]: change.position! },
        }));
        setDirty(true);
      }
    }
    for (const change of changes.getByType('remove')) {
      if (!stepByKey.has(change.id)) continue;
      const result = removeStep(document, change.id);
      if (result.ok) applyEdit(result.document);
    }
  }, [applyEdit, document, stepByKey]);

  const onEdgesChange = useCallback((changes: EdgeChangeset<DesignerFlowEdge>): void => {
    for (const change of changes.getByType('remove')) {
      const edge = flowEdges.find(candidate => candidate.id === change.id);
      if (edge === undefined) continue;
      const result = disconnect(document, edge.source, edge.target);
      if (result.ok) applyEdit(result.document);
    }
  }, [applyEdit, document, flowEdges]);

  const onNodeClick = useCallback((key: string): void => {
    if (connectMode && connectingSource !== null && connectingSource !== key) {
      attemptConnect(connectingSource, key);
      setConnectingSource(null);
      setConnectMode(false);
      return;
    }
    if (connectMode && connectingSource === null) {
      setConnectingSource(key);
      return;
    }
    setSelectedKey(key);
  }, [attemptConnect, connectMode, connectingSource]);

  const onNodeKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>, key: string): void => {
    const order = simulateAdvance(document.steps).order;
    const index = order.indexOf(key);
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onNodeClick(key);
      return;
    }
    if (event.key === 'ArrowRight' && index >= 0 && index < order.length - 1) {
      event.preventDefault();
      setSelectedKey(order[index + 1]!);
      return;
    }
    if (event.key === 'ArrowLeft' && index > 0) {
      event.preventDefault();
      setSelectedKey(order[index - 1]!);
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      setSelectedKey(key);
      setDeleteCandidate(key);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (connectingSource !== null) setConnectingSource(null);
      else if (connectMode) setConnectMode(false);
      else setSelectedKey(null);
    }
  }, [connectMode, connectingSource, document.steps, onNodeClick]);

  /* ------------------------------ node actions ------------------------------ */

  const addStepOfKind = useCallback((kind: (typeof WORKFLOW_STEP_KINDS)[number]): void => {
    // The generated key counts this kind's own steps, then bumps until it is free.
    let index = document.steps.filter(step => step.kind === kind).length + 1;
    let key = `${kind}-${index}`;
    while (stepByKey.has(key)) {
      index += 1;
      key = `${kind}-${index}`;
    }
    const result = addStep(document, { key, kind });
    if (!result.ok) { messageApi.error(result.error); return; }
    applyEdit(result.document);
    setSelectedKey(key);
  }, [applyEdit, document, messageApi, stepByKey]);

  /** Removes one node (and the edges naming it); both the popconfirm and the keyboard-armed alert land here. */
  const removeNode = useCallback((key: string): void => {
    const result = removeStep(document, key);
    setDeleteCandidate(null);
    setSelectedKey(null);
    if (result.ok) applyEdit(result.document);
    else messageApi.error(result.error);
  }, [applyEdit, document, messageApi]);

  const patchPayload = useCallback((key: string, patch: Record<string, unknown>, removals: readonly string[] = []): void => {
    setDocument(previous => ({
      ...previous,
      steps: previous.steps.map(step => {
        if (step.key !== key) return step;
        const payload = { ...(step.payload ?? {}) };
        for (const [field, value] of Object.entries(patch)) payload[field] = value;
        for (const field of removals) delete payload[field];
        return { ...step, ...(Object.keys(payload).length === 0 && step.payload === undefined ? {} : { payload }) };
      }),
    }));
    setDirty(true);
  }, []);

  const patchStep = useCallback((key: string, patch: Partial<Pick<WorkflowStepInput, 'timeoutMs'>>): void => {
    setDocument(previous => ({
      ...previous,
      steps: previous.steps.map(step => (step.key === key ? { ...step, ...patch } : step)),
    }));
    setDirty(true);
  }, []);

  const setDependsOn = useCallback((key: string, candidate: string, checked: boolean): void => {
    if (checked) { attemptConnect(candidate, key); return; }
    const result = disconnect(document, candidate, key);
    if (result.ok) applyEdit(result.document); else messageApi.error(result.error);
  }, [applyEdit, attemptConnect, document, messageApi]);

  const renameKey = useCallback((from: string, to: string): void => {
    if (from === to) return;
    const result = renameStep(document, from, to);
    if (!result.ok) { messageApi.error(result.error); return; }
    setTitles(previous => {
      const next = { ...previous };
      if (previous[from] !== undefined) { next[to] = previous[from]!; delete next[from]; }
      return next;
    });
    setSelectedKey(to);
    applyEdit(result.document);
  }, [applyEdit, document, messageApi]);

  /* ------------------------------ draft actions ----------------------------- */

  const createBlankDraft = useCallback(async (): Promise<void> => {
    const name = draftName.trim();
    if (!/^[a-z0-9][a-z0-9-_]{1,63}$/.test(name)) {
      messageApi.error('发布名需为 2–64 个小写字母、数字、连字符或下划线');
      return;
    }
    try {
      const draft = await createDesignerDraft({
        source: 'blank', name,
        ...(projectId !== undefined ? { projectId } : {}),
      });
      // The local canvas (a build in progress) stays; the first save lands it as revision 2.
      setDraftId(draft.id);
      setRevision(draft.revision);
      setConflict(false);
      setSavedAt(null);
      setDirty(true);
      await refreshLists();
      void messageApi.success(`草稿 ${draft.name} 已创建（r${draft.revision}），保存后将写入当前画布`);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : '草稿创建失败');
    }
  }, [draftName, messageApi, projectId, refreshLists]);

  /** Saves the local canvas over the stored draft bytes; returns the new revision, or null on conflict. */
  const saveDraft = useCallback(async (): Promise<number | null> => {
    if (draftId === null || conflict) return null;
    setSaving(true);
    try {
      const updated = await updateDesignerDraft(draftId, document, revision);
      setRevision(updated.revision);
      setStoredDocument(document);
      setDirty(false);
      setSavedAt(new Date());
      setConflict(false);
      return updated.revision;
    } catch (error) {
      if (error instanceof Error && error.message === DESIGNER_REFUSAL_MESSAGES.draft_conflict) {
        setConflict(true);
      } else {
        messageApi.error(error instanceof Error ? error.message : '草稿保存失败');
      }
      return null;
    } finally {
      setSaving(false);
    }
  }, [conflict, draftId, document, messageApi, revision]);

  const runPreview = useCallback(async (): Promise<void> => {
    if (draftId === null) { messageApi.warning('请先选择或创建草稿'); return; }
    try {
      const result = await previewDesignerDraft(draftId, projectId !== undefined ? { projectId } : {});
      setPreview(result);
      setPreviewOpen(true);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : '预览读取失败');
    }
  }, [draftId, messageApi, projectId]);

  const runPublish = useCallback(async (): Promise<void> => {
    if (draftId === null) return;
    // The publish validates the stored draft bytes: unsaved canvas changes are saved first, so the
    // bytes that get validated are the bytes the canvas shows.
    const currentRevision = dirty ? await saveDraft() : revision;
    if (currentRevision === null) return;
    try {
      const result = await publishDesignerDraft(draftId, {
        expectedRevision: currentRevision,
        ...(projectId !== undefined ? { projectId } : {}),
      });
      setServerErrors([]);
      // The publish result is a stateful notice, not a transient toast: it stays readable and is
      // assertable (the antd static/toast path is unreliable under React 19 — the runs panel precedent).
      setNotice({
        type: 'success',
        text: `${result.replayed ? '相同字节已发布，指针未变' : '已发布'}：${result.definition.name} v${result.definition.version}，可在启动面按名称启动`,
      });
      await refreshLists();
    } catch (error) {
      if (error instanceof WorkflowDefinitionErrorsError) {
        setServerErrors(error.errors);
        setPreview({ validation: { valid: false, errors: error.errors }, order: [] });
        setPreviewOpen(true);
        return;
      }
      if (error instanceof Error && error.message === DESIGNER_REFUSAL_MESSAGES.draft_conflict) {
        setConflict(true);
        return;
      }
      const text = error instanceof Error ? error.message : '发布失败';
      setNotice({ type: 'error', text });
      messageApi.error(text);
    }
  }, [dirty, draftId, messageApi, projectId, refreshLists, revision, saveDraft]);

  const copyAsDraft = useCallback(async (name: string, fromDefinitionId: string): Promise<void> => {
    try {
      const draft = await createDesignerDraft({ source: 'copy', name, fromDefinitionId });
      await refreshLists();
      await loadDraft(draft.id);
      setTemplateOpen(false);
      void messageApi.success(`已复制为草稿 ${draft.name}（r1）`);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : '复制为草稿失败');
    }
  }, [loadDraft, messageApi, refreshLists]);

  const exportEnvelope = useCallback(async (definitionId: string, name: string): Promise<void> => {
    try {
      const envelope = await exportDesignerDefinition(definitionId);
      const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = window.document.createElement('a');
      anchor.href = url;
      anchor.download = `${name}-workflow-envelope.json`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : '导出失败');
    }
  }, [messageApi]);

  const importEnvelope = useCallback(async (): Promise<void> => {
    let parsed: unknown;
    try { parsed = JSON.parse(importText); }
    catch { messageApi.error('导入信封须为 JSON 文本'); return; }
    try {
      const draft = await importDesignerEnvelope(parsed);
      await refreshLists();
      await loadDraft(draft.id);
      setTemplateOpen(false);
      setImportText('');
      void messageApi.success(`已导入为草稿 ${draft.name}（r1）`);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : '信封校验未通过，导入被拒');
    }
  }, [importText, loadDraft, messageApi, refreshLists]);

  /* --------------------------------- render --------------------------------- */

  const nodeTypes: NodeTypes = useMemo(() => ({
    workflow: function WorkflowNode({ data, selected }: NodeProps<DesignerFlowNode>) {
      const handleClass = `wf-handle wf-handle-${data.vm.group.id}`;
      return <>
        <Handle type="target" position={Position.Left} className={handleClass}
          aria-label={`依赖入点 ${data.vm.key}`} isConnectable />
        <div onKeyDown={event => onNodeKeyDown(event, data.vm.key)}>
          <WorkflowNodeCardView vm={data.vm} selected={selected === true} invalid={data.invalid}
            connecting={connectingSource === data.vm.key} />
        </div>
        <Handle type="source" position={Position.Right} className={handleClass}
          aria-label={`依赖出点 ${data.vm.key}`} isConnectable />
      </>;
    },
  }), [connectingSource, onNodeKeyDown]);

  const selectedStep = selectedKey === null ? null : stepByKey.get(selectedKey) ?? null;
  const candidates = useMemo(
    () => (selectedKey === null ? [] : dependsOnCandidates(document, selectedKey)),
    [document, selectedKey]);
  const simulation = useMemo(
    () => simulateAdvance((storedDocument ?? document).steps), [document, storedDocument]);
  const atCap = document.steps.length >= MAX_CANVAS_STEPS;

  const saveStateText = conflict
    ? '冲突'
    : dirty ? '未保存' : savedAt === null
      ? '已载入' : `已保存 ${savedAt.toLocaleTimeString('zh-CN', { hour12: false })}`;
  const validationChip = serverErrors.length > 0
    ? <Tag color="error" style={{ cursor: 'pointer' }} onClick={() => void runPreview()}>校验未通过 · 点击查看</Tag>
    : preview !== null && preview.validation.valid
      ? <Tag color="success" style={{ cursor: 'pointer' }} onClick={() => void runPreview()}>校验通过 · 点击查看</Tag>
      : <Tag style={{ cursor: 'pointer' }} onClick={() => void runPreview()}>校验 · 点击预览</Tag>;

  const previewErrorKeys = preview !== null && !preview.validation.valid
    ? errorKeysOf(preview.validation.errors) : new Set<string>();

  return <Space direction="vertical" size={12} style={{ width: '100%' }} aria-label="工作流设计器">
    {contextHolder}
    {/* ------------------------------- toolbar ------------------------------- */}
    <Card size="small" title="工作流设计器" extra={
      <Space size="small" wrap>
        <Tag color="info">布局随草稿保存，不入发布字节</Tag>
        <Select<string>
          aria-label="选择草稿" style={{ width: 220 }} placeholder="选择草稿"
          value={draftId ?? undefined}
          onChange={id => { if (id !== undefined) void loadDraft(id); }}
          options={drafts.map(draft => ({ value: draft.id, label: `${draft.name}（r${draft.revision}）` }))} />
        <Input
          aria-label="发布名（新建草稿用）" style={{ width: 180 }}
          placeholder="发布名（2–64 小写）" value={draftName} maxLength={64}
          disabled={draftId !== null}
          onChange={event => setDraftName(event.target.value.toLowerCase())} />
        <Select<string>
          aria-label="目标项目（环境发现）" style={{ width: 200 }} placeholder="目标项目（环境发现）"
          allowClear value={projectId}
          onChange={value => setProjectId(value)}
          options={projects.map(project => ({ value: project.id, label: `${project.name}（${project.slug}）` }))} />
        <Button aria-label="新建空白草稿" onClick={() => void createBlankDraft()}>新建</Button>
        <Button aria-label="保存草稿" disabled={draftId === null || conflict} loading={saving}
          onClick={() => void saveDraft()}>保存</Button>
        <Button aria-label="预览" onClick={() => void runPreview()}>预览</Button>
        <Button aria-label="模板库" onClick={() => setTemplateOpen(true)}>模板库</Button>
        <Popconfirm
          title="确认发布该草稿？"
          description="发布前先保存未保存改动；发布经发布级校验并移动当前版本指针，校验未通过将逐项列出错误且零落行。"
          okText="发布" cancelText="取消"
          onConfirm={() => void runPublish()}>
          <Button type="primary" aria-label="发布" disabled={draftId === null}>发布</Button>
        </Popconfirm>
      </Space>}>
      {conflict && <Alert type="error" showIcon role="alert" style={{ marginBottom: 8 }}
        message={DESIGNER_REFUSAL_MESSAGES.draft_conflict}
        description={<Button size="small" onClick={() => { if (draftId !== null) void loadDraft(draftId); }}>刷新草稿</Button>} />}
      {notice !== null && <Alert type={notice.type} showIcon style={{ marginBottom: 8 }}
        message={notice.text} closable onClose={() => setNotice(null)} />}
      {load.status === 'error' && <Alert type="error" showIcon style={{ marginBottom: 8 }}
        message="草稿读取失败" description={load.message}
        action={<Button size="small" onClick={() => { if (draftId !== null) void loadDraft(draftId); }}>重试加载</Button>} />}
      <Text type="secondary">
        步骤为节点、依赖为入边；连线成环即时拒绝并给出与发布校验同源的环错误；目标项目未绑定时，
        含 agent/mcp 步骤的发布按 fail-closed 拒绝。
      </Text>
    </Card>

    {/* ------------------------- palette / canvas / sidebar ------------------------- */}
    <div className="wf-designer-grid">
      <div className="wf-palette" aria-label="节点面板">
        {STEP_KIND_GROUPS.map(group => <div key={group.id} className="wf-palette-group">
          <div className="wf-palette-group-title">
            <span className={`wf-dot wf-dot-${group.id}`} aria-hidden="true" />{group.label}
          </div>
          {group.kinds.map(kind => (
            <Button key={kind} size="small" block className="wf-chip" disabled={atCap}
              aria-label={`添加${STEP_TITLE_OF(kind)}`}
              onClick={() => addStepOfKind(kind)}>
              <span className={`wf-dot wf-dot-${group.id}`} aria-hidden="true" />
              {STEP_TITLE_OF(kind)}
            </Button>
          ))}
        </div>)}
        {atCap && <Alert type="warning" showIcon message="已达 50 步上限" />}
      </div>

      <div className="wf-canvas-area" aria-label="画布区">
        <div className="wf-canvas-overlay">
          <Space size="small">
            <span>连线模式</span>
            <Switch aria-label="连线模式开关" checked={connectMode}
              onChange={checked => { setConnectMode(checked); if (!checked) setConnectingSource(null); }} />
            {connectingSource !== null && <Tag color="processing">连线起点 {connectingSource}：点击目标节点</Tag>}
          </Space>
        </div>
        {rejected !== null && <Alert type="error" showIcon role="alert" className="wf-cycle-alert"
          message="连线被拒绝：会形成依赖环"
          description={rejected.error}
          closable onClose={() => setRejected(null)} />}
        {document.steps.length === 0
          ? <Empty description="画布为空" style={{ paddingTop: 80 }}>
            <Space>
              <Button type="primary" onClick={() => addStepOfKind('intake')}>添加第一个步骤</Button>
              <Button onClick={() => setTemplateOpen(true)}>打开模板库</Button>
            </Space>
          </Empty>
          : <ReactFlow<DesignerFlowNode>
            className="wf-canvas"
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onNodeClick={(_, node) => onNodeClick(node.id)}
            onEdgeClick={(_, edge) => setSelectedKey(edge.target)}
            deleteKeyCode={null}
            fitView
            proOptions={{ hideAttribution: true }}
            aria-label="工作流画布">
            <Background variant={BackgroundVariant.Dots} gap={18} size={1}
              color="var(--wf-canvas-dot)" />
          </ReactFlow>}
      </div>

      <div className="wf-sidebar" aria-label="属性侧栏">
        {selectedStep === null
          ? <div aria-label="分组图例">
            <Paragraph type="secondary">未选中节点。点击画布节点查看与编辑属性。</Paragraph>
            {STEP_KIND_GROUPS.map(group => <div key={group.id} className="wf-legend-row">
              <span className={`wf-dot wf-dot-${group.id}`} aria-hidden="true" />
              <Text>{group.label}：{group.kinds.map(kind => STEP_TITLE_OF(kind)).join(' / ')}</Text>
            </div>)}
          </div>
          : <Space direction="vertical" size={8} style={{ width: '100%' }}>
            <Text strong>属性 · {STEP_TITLE_OF(selectedStep.kind)}</Text>
            <label className="wf-field">
              <span className="wf-field-label">key</span>
              <Input.Search aria-label={`步骤 key ${selectedStep.key}`} defaultValue={selectedStep.key}
                key={selectedStep.key} enterButton="改名"
                onSearch={value => renameKey(selectedStep.key, value.trim())} />
            </label>
            <label className="wf-field">
              <span className="wf-field-label">标题（展示名，仅本页呈现）</span>
              <Input aria-label={`步骤标题 ${selectedStep.key}`} value={titles[selectedStep.key] ?? ''}
                placeholder={selectedStep.key.slice(0, 8)}
                onChange={event => setTitles(previous => ({ ...previous, [selectedStep.key]: event.target.value }))} />
            </label>
            <div className="wf-field">
              <span className="wf-field-label">dependsOn（成环候选已禁用）</span>
              {candidates.length === 0 && <Text type="secondary">没有其他步骤可依赖</Text>}
              {candidates.map(candidate => (
                <div key={candidate.key} className="wf-dependency-row">
                  <Checkbox
                    aria-label={`依赖 ${candidate.key}${candidate.disabled ? '（会形成依赖环，已禁用）' : ''}`}
                    checked={candidate.connected} disabled={candidate.disabled}
                    onChange={event => setDependsOn(selectedStep.key, candidate.key, event.target.checked)}>
                    {candidate.key}
                  </Checkbox>
                  {candidate.disabled && <Text type="secondary" style={{ fontSize: 12 }}>{candidate.disabledReason}</Text>}
                </div>
              ))}
            </div>
            <label className="wf-field">
              <span className="wf-field-label">timeoutMs（可选，1000–1800000）</span>
              <InputNumber aria-label={`超时 ${selectedStep.key}`} style={{ width: '100%' }}
                min={1000} max={1800000} step={1000}
                value={selectedStep.timeoutMs ?? undefined}
                onChange={value => patchStep(selectedStep.key, { timeoutMs: typeof value === 'number' ? value : undefined })} />
            </label>
            <StepPayloadForm step={selectedStep} onPatch={patchPayload} />
            <ConfirmAction label="删除节点" danger okText="确认删除" cancelText="取消"
              title={`确认删除节点 ${selectedStep.key}？`}
              description="删除该节点与涉及它的依赖边；保存草稿后生效。"
              onConfirm={() => removeNode(selectedStep.key)} />
            {invalidKeys.has(selectedStep.key) && <Alert type="error" showIcon role="alert"
              message="该节点存在校验错误"
              description={serverErrors.filter(error => error.startsWith(`${selectedStep.key}:`)).join('；')} />}
            {selectedStep.kind === 'agent' &&
              <Alert type="info" showIcon
                message="将以只读代理执行：有指令时委托只读代理作业，无指令记录态结算" />}
            {selectedStep.kind === 'mcp' &&
              <Alert type="info" showIcon
                message="将以校验型执行：只读宿主状态列表，未持有或非 connected 失败关闭" />}
            {selectedStep.kind === 'project_task' &&
              <Alert type="warning" showIcon message="运行期暂无执行器：推进到此将失败关闭" />}
            {deleteCandidate === selectedStep.key && <Alert type="warning" showIcon
              message={`确认删除节点 ${selectedStep.key}？`}
              description={<Space>
                <Button danger size="small" onClick={() => removeNode(selectedStep.key)}>确认删除</Button>
                <Button size="small" onClick={() => setDeleteCandidate(null)}>取消</Button>
              </Space>} />}
          </Space>}
      </div>
    </div>

    {/* ------------------------------ status bar ------------------------------ */}
    <div className="wf-statusbar" aria-live="polite" aria-label="状态条">
      <span>节点 {document.steps.length}/{MAX_CANVAS_STEPS}</span>
      <span>依赖 {dependencyCount} 条</span>
      {validationChip}
      <span>修订 r{revision}</span>
      <span>{saveStateText}</span>
      {dirty && !conflict && <Button size="small" type="link" onClick={() => void saveDraft()}>立即保存</Button>}
    </div>

    {/* ----------------------------- preview drawer ----------------------------- */}
    <Drawer title="预览" width={520} open={previewOpen}
      onClose={() => setPreviewOpen(false)} aria-label="预览抽屉">
      <Alert type="info" showIcon style={{ marginBottom: 12 }}
        message="只读预览 · 与发布同一校验 · 零副作用" />
      {dirty && draftId !== null && <Alert type="warning" showIcon style={{ marginBottom: 12 }}
        message="预览基于最近保存的草稿字节；本地未保存改动不在其中，请先保存后再预览。" />}
      {preview === null
        ? <Empty description="尚未预览" />
        : !preview.validation.valid
          ? <Space direction="vertical" size={8} style={{ width: '100%' }}>
            {preview.validation.errors.map((error, index) => {
              const key = [...previewErrorKeys].find(candidate => error.startsWith(`${candidate}:`));
              return <Alert key={index} type="error" showIcon message={error}
                action={key !== undefined
                  ? <Button size="small" onClick={() => { setSelectedKey(key); setPreviewOpen(false); }}>定位</Button>
                  : undefined} />;
            })}
          </Space>
          : <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <div>
              <Text strong>拓扑推进序</Text>
              <div className="wf-order-chips" aria-label="拓扑推进序">
                {preview.order.map(key => {
                  const step = (storedDocument ?? document).steps.find(candidate => candidate.key === key);
                  const group = STEP_KIND_GROUPS.find(candidate =>
                    step !== undefined && (candidate.kinds as readonly string[]).includes(step.kind));
                  return <Tag key={key} className="wf-order-chip">
                    <span className={`wf-dot wf-dot-${group?.id ?? 'delegate'}`} aria-hidden="true" />{key}
                  </Tag>;
                })}
              </div>
            </div>
            <div>
              <Text strong>模拟推进（推演呈现，不产生真实运行）</Text>
              <Timeline aria-label="模拟推进时间线" style={{ marginTop: 8 }}
                items={simulation.timeline.map(entry => ({
                  children: <span>
                    <Tag>{entry.key}</Tag>
                    <Tag color={entry.tone === 'gate' ? 'gold' : entry.tone === 'no-executor' ? 'orange'
                      : entry.tone === 'condition' ? 'purple' : entry.tone === 'readonly-agent' ? 'green'
                        : entry.tone === 'validate' ? 'blue' : 'default'}>{entry.note}</Tag>
                  </span>,
                }))} />
              {simulation.stopsAtGate !== null &&
                <Text type="secondary">推演将停在门禁 {simulation.stopsAtGate} 等待人工决策。</Text>}
              {simulation.failsClosedAt !== null &&
                <Text type="secondary">推演到 {simulation.failsClosedAt} 将失败关闭（暂无执行器）。</Text>}
              <Paragraph type="secondary" style={{ marginTop: 8 }}>模拟推进为推演呈现，不产生真实运行。</Paragraph>
            </div>
          </Space>}
    </Drawer>

    {/* --------------------------- template library drawer --------------------------- */}
    <Drawer title="模板库" width={560} open={templateOpen}
      onClose={() => setTemplateOpen(false)} aria-label="模板库抽屉">
      <Card size="small" title="hulane 内置模板" style={{ marginBottom: 12 }}>
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Text type="secondary">复制为独立草稿（r1），不触碰已发布定义。</Text>
          <Space>
            <Input aria-label="模板草稿名" style={{ width: 220 }} value={templateName}
              onChange={event => setTemplateName(event.target.value.toLowerCase())} />
            <Button type="primary" aria-label="复制内置模板为草稿"
              disabled={!/^[a-z0-9][a-z0-9-_]{1,63}$/.test(templateName.trim())}
              onClick={() => void copyAsDraft(templateName.trim() || 'hulane-dev-template', '')}>
              复制为草稿
            </Button>
          </Space>
        </Space>
      </Card>
      <Card size="small" title="已发布工作流" style={{ marginBottom: 12 }}>
        <Table size="small" rowKey="name" pagination={false} aria-label="已发布工作流列表"
          dataSource={published}
          locale={{ emptyText: <Empty description="尚无已发布工作流" /> }}
          columns={[
            { title: '名称', dataIndex: 'name', key: 'name' },
            { title: '当前版本', key: 'version',
              render: (_, row: WorkflowPointerView) => `v${row.definition.version}` },
            { title: '更新时间', dataIndex: 'published_at', key: 'published_at',
              render: (value: string) => new Date(value).toLocaleString() },
            { title: '操作', key: 'actions', render: (_, row: WorkflowPointerView) =>
              <Space size="small">
                <Button size="small" aria-label={`复制 ${row.name} 为草稿`}
                  onClick={() => void copyAsDraft(row.name, row.definition_id)}>复制为草稿</Button>
                <Button size="small" aria-label={`导出 ${row.name} 信封`}
                  onClick={() => void exportEnvelope(row.definition_id, row.name)}>导出信封</Button>
                {/* REQ-51: 已发布行的删除入口；run 引用拒绝的文案由客户端映射给出。 */}
                <ConfirmAction size="small" danger label="删除" okText="确认删除"
                  title={`确认删除已发布定义 ${row.name}？`}
                  description="删除其全部版本定义、发布指针与发布链审计事件，不可恢复；存在引用该定义的运行（含终态）时将被拒绝，请先在执行监控删除对应运行。"
                  ariaLabel={`删除已发布定义 ${row.name}`} loading={deletingPublished === row.name}
                  disabled={deletingPublished !== null}
                  onConfirm={() => void deletePublishedAction(row.name)} />
              </Space> },
          ]} />
      </Card>
      <Card size="small" title="导入信封">
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Text type="secondary">粘贴导出的信封 JSON；format / version / sha 三重校验失败将给出固定原因。</Text>
          <Input.TextArea aria-label="信封 JSON" rows={5} value={importText}
            onChange={event => setImportText(event.target.value)} />
          <Button aria-label="导入为草稿" disabled={importText.trim() === ''}
            onClick={() => void importEnvelope()}>导入为草稿</Button>
        </Space>
      </Card>
    </Drawer>
  </Space>;
}

/* --------------------------- per-kind payload form --------------------------- */

function StepPayloadForm({
  step, onPatch,
}: {
  step: WorkflowStepInput;
  onPatch: (key: string, patch: Record<string, unknown>, removals?: readonly string[]) => void;
}): ReactNode {
  const payload = step.payload ?? {};
  const text = (field: string): string => typeof payload[field] === 'string' ? payload[field] as string : '';
  const kind = step.kind;
  if (kind === 'code' || kind === 'test') {
    const command = text('command');
    return <label className="wf-field">
      <span className="wf-field-label">command（必填，≤500）</span>
      <Input aria-label={`命令 ${step.key}`} value={command} maxLength={500}
        status={command === '' ? 'error' : undefined}
        onChange={event => onPatch(step.key, { command: event.target.value })} />
      {command === '' && <span className="wf-field-error">填写要执行的命令</span>}
    </label>;
  }
  if (kind === 'gate') {
    const gateKind = text('gate_kind');
    return <label className="wf-field">
      <span className="wf-field-label">gate_kind（必填）</span>
      <Select aria-label={`门禁类型 ${step.key}`} style={{ width: '100%' }} value={gateKind || undefined}
        placeholder="选择门禁类型" allowClear
        onChange={value => value === undefined
          ? onPatch(step.key, {}, ['gate_kind'])
          : onPatch(step.key, { gate_kind: value })}
        options={[{ value: 'approval', label: 'approval（人工审批）' },
          { value: 'verification', label: 'verification（人工核验）' }]} />
      {gateKind === '' && <span className="wf-field-error">选择门禁类型</span>}
    </label>;
  }
  if (kind === 'condition') {
    const skipWhen = payload.skip_when !== undefined && payload.skip_when !== null &&
        typeof payload.skip_when === 'object'
      ? payload.skip_when as { step?: unknown; field?: unknown; equals?: unknown } : undefined;
    const expression = text('expression');
    const both = skipWhen !== undefined && expression.trim() !== '';
    const patchSkipWhen = (field: string, value: string): void => {
      const next = { ...(skipWhen ?? {}), [field]: value };
      if (String(next.step ?? '') === '' && String(next.field ?? '') === '' &&
          String(next.equals ?? '') === '') {
        onPatch(step.key, {}, ['skip_when']);
        return;
      }
      onPatch(step.key, { skip_when: next });
    };
    return <Space direction="vertical" size={8} style={{ width: '100%' }}>
      {both && <span className="wf-field-error">两种判定只填一种</span>}
      <label className="wf-field">
        <span className="wf-field-label">skip_when（step + field + equals，与 expression 二选一）</span>
        <Space.Compact style={{ width: '100%' }}>
          <Input aria-label={`跳过观察步骤 ${step.key}`} placeholder="step"
            value={skipWhen === undefined ? '' : String(skipWhen.step ?? '')}
            onChange={event => patchSkipWhen('step', event.target.value)} />
          <Input aria-label={`跳过观察字段 ${step.key}`} placeholder="field" style={{ width: 90 }}
            value={skipWhen === undefined ? '' : String(skipWhen.field ?? '')}
            onChange={event => patchSkipWhen('field', event.target.value)} />
          <Input aria-label={`跳过相等值 ${step.key}`} placeholder="equals" style={{ width: 90 }}
            value={skipWhen === undefined ? '' : String(skipWhen.equals ?? '')}
            onChange={event => patchSkipWhen('equals', event.target.value)} />
        </Space.Compact>
      </label>
      <label className="wf-field">
        <span className="wf-field-label">expression（≤500，与 skip_when 二选一）</span>
        <Input.TextArea aria-label={`条件表达式 ${step.key}`} rows={2} maxLength={500} value={expression}
          onChange={event => {
            const next = event.target.value;
            if (next === '') onPatch(step.key, {}, ['expression']);
            else onPatch(step.key, { expression: next });
          }} />
      </label>
    </Space>;
  }
  if (kind === 'agent') {
    const agent = text('agent');
    const instruction = text('instruction');
    return <Space direction="vertical" size={8} style={{ width: '100%' }}>
      <label className="wf-field">
        <span className="wf-field-label">agent（必填，1–100）</span>
        <Input aria-label={`agent 名 ${step.key}`} value={agent} maxLength={100}
          onChange={event => onPatch(step.key, { agent: event.target.value })} />
        {agent.trim() === '' && <span className="wf-field-error">填写要委托的 agent 名</span>}
      </label>
      <label className="wf-field">
        <span className="wf-field-label">instruction（可选，1–20000）</span>
        <Input.TextArea aria-label={`agent 指令 ${step.key}`} rows={3} value={instruction}
          onChange={event => onPatch(step.key, { instruction: event.target.value })} />
      </label>
    </Space>;
  }
  if (kind === 'mcp') {
    const server = text('server');
    return <label className="wf-field">
      <span className="wf-field-label">server（必填，1–100；发布期须在清单内、非 hulane-control、未 disabled）</span>
      <Input aria-label={`MCP server 名 ${step.key}`} value={server} maxLength={100}
        onChange={event => onPatch(step.key, { server: event.target.value })} />
      {server.trim() === '' && <span className="wf-field-error">填写要调用的 server 名</span>}
    </label>;
  }
  if (kind === 'project_task') {
    const project = text('project');
    const shapeOk = /^[a-z0-9][a-z0-9-]{1,63}$/.test(project) ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(project);
    return <label className="wf-field">
      <span className="wf-field-label">project（必填，slug 或 UUID；存在性核验属后续单）</span>
      <Input aria-label={`目标项目 ${step.key}`} value={project} maxLength={100}
        status={project !== '' && !shapeOk ? 'error' : undefined}
        onChange={event => onPatch(step.key, { project: event.target.value })} />
      {project !== '' && !shapeOk && <span className="wf-field-error">项目需为 slug（小写字母数字连字符）或 UUID 形状</span>}
    </label>;
  }
  if (kind === 'intake' || kind === 'design' || kind === 'review') {
    const instruction = text('instruction');
    return <label className="wf-field">
      <span className="wf-field-label">instruction（可选，1–20000；填写=委托入队 opencode 作业，空=记录态）</span>
      <Input.TextArea aria-label={`指令 ${step.key}`} rows={3} value={instruction}
        onChange={event => onPatch(step.key, { instruction: event.target.value })} />
    </label>;
  }
  return <Text type="secondary">协作步，无额外载荷。</Text>;
}
