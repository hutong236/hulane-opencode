import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Collapse, Select, Space, Table, Tag, Typography } from 'antd';
import {
  ApiError, addWorkItemDependency, deleteWorkItem, listWorkItemDag, removeWorkItemDependency,
  type WorkItemDagView,
} from '../api/client';
import { ConfirmAction } from './UiPrimitives';

const { Text } = Typography;

type LoadState = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready' };

/** The execution work item statuses a node can carry today, as the start face and the run list also name them. */
export const WORK_ITEM_STATUS_TAG: Record<string, { text: string; color: string }> = {
  draft: { text: '草稿', color: 'default' },
  confirmed: { text: '已确认', color: 'blue' },
  queued: { text: '已排队', color: 'orange' },
  running: { text: '执行中', color: 'processing' },
  completed: { text: '已完成', color: 'green' },
  failed: { text: '已失败', color: 'red' },
  cancelled: { text: '已取消', color: 'default' },
  needs_attention: { text: '需人工处理', color: 'volcano' },
};

/** The node's display name: the payload title when it has one, the bare id when it has not. */
export function nodeLabel(node: { id: string; title: string }): string {
  return node.title.trim() !== '' ? node.title : node.id.slice(0, 8);
}

/** `A（项目）→ B（项目）→ …`, in stored order — what the topo line and the cycle warning both render. */
export function chainLabel(graph: WorkItemDagView, ids: readonly string[]): string {
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  return ids.map(id => {
    const node = byId.get(id);
    return node === undefined ? id.slice(0, 8) : `${nodeLabel(node)}（${node.project_name}）`;
  }).join(' → ');
}

/**
 * The cross-project task DAG of WB-016, on the /workflows page: the nodes with their projects and statuses,
 * the edges, a real topological order — or the explicit warning when the stored graph carries a cycle — and
 * the controls to add or remove one edge at a time. A list presentation, no graphics library; the edges are
 * declarative, so the panel never claims a queue or workflow behavior follows from them.
 */
export function WorkItemDagPanel() {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [graph, setGraph] = useState<WorkItemDagView | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');
  const [pickWorkItem, setPickWorkItem] = useState<string | undefined>();
  const [pickDependsOn, setPickDependsOn] = useState<string | undefined>();
  const mounted = useRef(true);

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const answer = await listWorkItemDag({}, signal);
      if (mounted.current && !signal?.aborted) {
        setGraph(answer);
        setLoad({ status: 'ready' });
        setMessage('');
      }
    } catch (error) {
      if (signal?.aborted) return;
      if (mounted.current) {
        setLoad({ status: 'error', message: error instanceof ApiError ? error.message : '依赖图读取失败' });
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => { mounted.current = false; controller.abort(); };
  }, [refresh]);

  const add = async (): Promise<void> => {
    if (busy !== '' || pickWorkItem === undefined || pickDependsOn === undefined) return;
    if (pickWorkItem === pickDependsOn) {
      setMessage('工作项不能依赖自身');
      return;
    }
    setBusy('add');
    setMessage('');
    try {
      await addWorkItemDependency(pickWorkItem, { dependsOnId: pickDependsOn, actor: '本机操作者' });
      if (!mounted.current) return;
      setMessage('依赖已添加');
      setPickWorkItem(undefined);
      setPickDependsOn(undefined);
      await refresh();
    } catch (error) {
      if (mounted.current) {
        setMessage(error instanceof ApiError ? `添加依赖被拒绝：${error.message}` : '添加依赖失败，请重试');
      }
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  const remove = async (workItemId: string, dependsOnId: string): Promise<void> => {
    if (busy !== '') return;
    const key = `${workItemId}->${dependsOnId}`;
    setBusy(key);
    setMessage('');
    try {
      await removeWorkItemDependency(workItemId, dependsOnId, '本机操作者');
      if (!mounted.current) return;
      setMessage('依赖已移除');
      await refresh();
    } catch (error) {
      if (mounted.current) {
        setMessage(error instanceof ApiError ? `移除依赖失败：${error.message}` : '移除依赖失败，请重试');
      }
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  // REQ-50: deletes one whole execution work item — the scheduler overlay, workspace mappings, terminal runs
  // and both directions of its dependency edges go in one transaction, the disk worktree is never touched.
  // A live pointer (an active workspace/scheduler row or run) is the API's 409 refusal; the graph refreshes.
  const removeItem = async (node: WorkItemDagView['nodes'][number]): Promise<void> => {
    if (busy !== '') return;
    setBusy(node.id);
    setMessage('');
    try {
      await deleteWorkItem(node.id);
      if (!mounted.current) return;
      if (pickWorkItem === node.id) setPickWorkItem(undefined);
      if (pickDependsOn === node.id) setPickDependsOn(undefined);
      setMessage('工作项已删除');
      await refresh();
    } catch (error) {
      if (mounted.current) {
        setMessage(error instanceof ApiError ? `删除工作项失败：${error.message}` : '删除工作项失败，请重试');
      }
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  const nodeOptions = (graph?.nodes ?? []).map(node => ({
    value: node.id, label: `${nodeLabel(node)}（${node.project_name}）`,
  }));

  return <Collapse size="small" aria-label="跨项目任务依赖图"
    items={[{
      key: 'dag',
      label: <Space size="small"><Text strong>跨项目任务依赖</Text>
        {graph && !graph.valid && <Tag color="error">图中存在环</Tag>}</Space>,
      extra: <Button size="small" aria-label="刷新依赖图" onClick={() => void refresh()}>刷新</Button>,
      children: <Space direction="vertical" size="small" style={{ width: '100%' }}>
        <Text type="secondary">
          执行工作项之间的交接依赖（谁须等谁），可跨项目。依赖为声明性：排队与工作流推进不受影响。
        </Text>
        {load.status === 'error' && <Alert type="error" showIcon message={load.message} />}
        {message && <Alert type="warning" showIcon message={message} />}
        {graph !== null && !graph.valid &&
          <Alert type="error" showIcon message="依赖图中存在环，拓扑序不可用"
            description={`环路径：${chainLabel(graph, graph.cycle)}`} />}
        {graph !== null && graph.valid && graph.nodes.length > 0 &&
          <Text aria-label="依赖拓扑序">拓扑序：{chainLabel(graph, graph.topo_order)}</Text>}
        {graph !== null && graph.valid && graph.nodes.length === 0 &&
          <Text type="secondary">尚无执行工作项，依赖图暂为空。</Text>}
        <Space size="small" wrap aria-label="添加依赖">
          <Select style={{ width: 260 }} placeholder="工作项…" aria-label="选择工作项" allowClear showSearch
            optionFilterProp="label" value={pickWorkItem} onChange={setPickWorkItem} options={nodeOptions} />
          <Select style={{ width: 260 }} placeholder="依赖的工作项…" aria-label="选择依赖的工作项" allowClear
            showSearch optionFilterProp="label" value={pickDependsOn} onChange={setPickDependsOn}
            options={nodeOptions} />
          <Button type="primary" aria-label="添加依赖"
            disabled={pickWorkItem === undefined || pickDependsOn === undefined} loading={busy === 'add'}
            onClick={() => void add()}>添加依赖</Button>
        </Space>
        {graph !== null && graph.nodes.length > 0 && <Table
          aria-label="跨项目任务依赖节点表" rowKey="id" size="small"
          dataSource={graph.nodes} pagination={{ pageSize: 8 }}
          columns={[
            { title: '项目', dataIndex: 'project_name', key: 'project' },
            { title: '状态', dataIndex: 'status', key: 'status', render: (_: unknown, node) =>
              <Tag color={WORK_ITEM_STATUS_TAG[node.status]?.color ?? 'default'}>
                {WORK_ITEM_STATUS_TAG[node.status]?.text ?? node.status}</Tag> },
            { title: '标题', key: 'title', render: (_: unknown, node) =>
              <Text style={{ fontSize: 12 }}>{nodeLabel(node)}</Text> },
            { title: '操作', key: 'actions', width: 90, render: (_: unknown, node) =>
              /* REQ-50:整删一个工作项——清空终态残留（运行/调度/工作区映射/依赖边）在确认文案里说清。 */
              <ConfirmAction size="small" danger label="删除" okText="确认删除"
                title={`确认删除工作项 ${nodeLabel(node)}？`}
                description="删除该工作项及其调度任务、工作区映射、终态运行（步骤/事件/审批/作业）与双向依赖边，清空执行域终态残留，不可恢复。"
                ariaLabel={`删除工作项 ${nodeLabel(node)}`} loading={busy === node.id}
                disabled={busy !== ''} onConfirm={() => void removeItem(node)} /> },
          ]} />}
        {graph !== null && graph.edges.length > 0 &&
          <Space direction="vertical" size={0} aria-label="跨项目依赖边列表" style={{ width: '100%' }}>
            {graph.edges.map(edge => {
              const from = graph.nodes.find(node => node.id === edge.work_item_id);
              const to = graph.nodes.find(node => node.id === edge.depends_on_id);
              const fromLabel = from === undefined ? edge.work_item_id.slice(0, 8) : nodeLabel(from);
              const toLabel = to === undefined ? edge.depends_on_id.slice(0, 8) : nodeLabel(to);
              return <Space key={`${edge.work_item_id}->${edge.depends_on_id}`} size="small" wrap>
                <Text style={{ fontSize: 12 }}>
                  {fromLabel}（{from?.project_name ?? '?'}）依赖 → {toLabel}（{to?.project_name ?? '?'}）
                </Text>
                <Button size="small" danger aria-label={`移除依赖 ${fromLabel} → ${toLabel}`}
                  loading={busy === `${edge.work_item_id}->${edge.depends_on_id}`}
                  onClick={() => void remove(edge.work_item_id, edge.depends_on_id)}>移除</Button>
              </Space>;
            })}
          </Space>}
      </Space>,
    }]} />;
}
