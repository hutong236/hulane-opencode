import { randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';

/**
 * The handover layer of the cross-project task DAG (WB-016). An edge records that one execution work item must
 * not finish before another does — across projects, unlike the WB-008 subtask dependencies that stay inside one
 * requirement version. Both endpoints are `work_items` rows. The edges are declarative in this batch: nothing in
 * the queue or the workflow engine reads them yet; the graph endpoint and the write-time cycle check do. Every
 * edge write lands with an audit event naming its actor, in the same immediate transaction.
 */

/** A dependency the stored graph must not have: a self-reference, or one that would close a cycle. */
export class WorkItemDependencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkItemDependencyError';
  }
}

export interface WorkItemDependencyInput {
  workItemId: string;
  dependsOnId: string;
  actor: string;
}

export interface WorkItemDagNode {
  id: string;
  project_id: string;
  project_name: string;
  status: string;
  title: string;
}

export interface WorkItemDagEdge {
  work_item_id: string;
  depends_on_id: string;
  created_at: string;
}

export interface WorkItemDependencyEventRecord {
  id: string;
  work_item_id: string;
  actor: string;
  action: 'dependency_added' | 'dependency_removed';
  detail: Record<string, unknown>;
  created_at: string;
}

/** The stored graph, honestly validated: `topo_order` only when it exists, `cycle` only when it does not. */
export interface WorkItemDagGraph {
  nodes: WorkItemDagNode[];
  edges: WorkItemDagEdge[];
  valid: boolean;
  topo_order: string[];
  cycle: string[];
}

/** The graph answer never carries more than this many nodes or edges (no pagination beyond the cap). */
export const MAX_GRAPH_ROWS = 500;

interface EventRow extends Omit<WorkItemDependencyEventRecord, 'detail'> {
  detail_json: string;
}

function eventOf(row: EventRow): WorkItemDependencyEventRecord {
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.detail_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
  } catch { /* a corrupted list reads as empty; the row itself is still served */ }
  return { ...row, detail };
}

/** The payload title a work item carries, as the /api/workflows/work-items list also reads it. */
function titleOf(payloadJson: unknown): string {
  if (typeof payloadJson !== 'string') return '';
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const title = (parsed as Record<string, unknown>).title;
      if (typeof title === 'string') return title;
    }
  } catch { /* a payload that is not JSON reads as untitled; the row itself is still served */ }
  return '';
}

interface NodeRow {
  id: string;
  project_id: string;
  project_name: string;
  status: string;
  payload_json: string;
}

function nodeOf(row: NodeRow): WorkItemDagNode {
  return {
    id: row.id,
    project_id: row.project_id,
    project_name: row.project_name,
    status: row.status,
    title: titleOf(row.payload_json),
  };
}

const NODE_SELECT = `
  SELECT w.id, w.project_id, p.name AS project_name, w.status, w.payload_json
  FROM work_items w JOIN projects p ON p.id = w.project_id
`;

/**
 * Reads and writes the cross-project dependency edges of execution work items, and answers the graph question:
 * nodes with their project names, the edge set, and a real topological answer — an order when one exists, the
 * cycle path when it does not. A bad graph is reported as bad, never dressed up as an order.
 */
export class WorkItemDependencyRepository {
  constructor(private readonly db: Sqlite.Database) {}

  /**
   * Records that `workItemId` depends on `dependsOnId`. Both endpoints must exist; a self-reference and any edge
   * that would close a cycle are refused. A repeated request for an edge already recorded adds nothing — no row,
   * no audit event. The reachability check, the edge insert and the audit land in one immediate transaction, so
   * two racing adds cannot both slip a cycle past the check.
   */
  addDependency(input: WorkItemDependencyInput): void {
    const { workItemId, dependsOnId } = input;
    const actor = this.actorOf(input.actor);
    if (workItemId === dependsOnId) {
      throw new WorkItemDependencyError('A work item cannot depend on itself');
    }
    this.db.transaction((): void => {
      if (!this.workItemExists(workItemId) || !this.workItemExists(dependsOnId)) {
        throw new Error('Execution work item not found');
      }
      if (this.edgeExists(workItemId, dependsOnId)) return; // already recorded: a repeated request adds nothing
      // Walk downstream from the would-be dependency; reaching the dependent again would close a cycle.
      const reached = new Set<string>([dependsOnId]);
      const frontier = [dependsOnId];
      while (frontier.length > 0) {
        const current = frontier.pop()!;
        for (const next of (this.db.prepare(
          'SELECT depends_on_id FROM work_item_dependencies WHERE work_item_id = ?',
        ).all(current) as Array<{ depends_on_id: string }>).map(row => row.depends_on_id)) {
          if (next === workItemId) throw new WorkItemDependencyError('That dependency would close a cycle');
          if (!reached.has(next)) { reached.add(next); frontier.push(next); }
        }
      }
      const now = new Date().toISOString();
      this.db.prepare(
        'INSERT INTO work_item_dependencies(work_item_id, depends_on_id, created_at) VALUES (?, ?, ?)',
      ).run(workItemId, dependsOnId, now);
      this.db.prepare(`
        INSERT INTO work_item_dependency_events(id, work_item_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, 'dependency_added', ?, ?)
      `).run(randomUUID(), workItemId, actor, JSON.stringify({ depends_on: dependsOnId }), now);
    }).immediate();
  }

  /**
   * Removes the edge `workItemId` → `dependsOnId` and leaves the removal audit in the same immediate
   * transaction. An edge that is not recorded (or an endpoint that does not exist) answers the not-found error.
   */
  removeDependency(input: WorkItemDependencyInput): void {
    const { workItemId, dependsOnId } = input;
    const actor = this.actorOf(input.actor);
    const removed = this.db.transaction((): boolean => {
      if (!this.workItemExists(workItemId)) throw new Error('Execution work item not found');
      const result = this.db.prepare(
        'DELETE FROM work_item_dependencies WHERE work_item_id = ? AND depends_on_id = ?',
      ).run(workItemId, dependsOnId);
      if (result.changes !== 1) return false;
      this.db.prepare(`
        INSERT INTO work_item_dependency_events(id, work_item_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, 'dependency_removed', ?, ?)
      `).run(randomUUID(), workItemId, actor, JSON.stringify({ depends_on: dependsOnId }),
        new Date().toISOString());
      return true;
    }).immediate();
    if (!removed) throw new Error('That dependency is not recorded');
  }

  /** What `workItemId` waits on, each with its project name. */
  dependenciesOf(workItemId: string): WorkItemDagNode[] {
    return (this.db.prepare(`
      ${NODE_SELECT}
      JOIN work_item_dependencies d ON d.depends_on_id = w.id
      WHERE d.work_item_id = ?
      ORDER BY w.created_at ASC, w.rowid ASC
    `).all(workItemId) as NodeRow[]).map(nodeOf);
  }

  /** What cannot be removed while `workItemId` exists: the items depending on it. */
  dependentsOf(workItemId: string): WorkItemDagNode[] {
    return (this.db.prepare(`
      ${NODE_SELECT}
      JOIN work_item_dependencies d ON d.work_item_id = w.id
      WHERE d.depends_on_id = ?
      ORDER BY w.created_at ASC, w.rowid ASC
    `).all(workItemId) as NodeRow[]).map(nodeOf);
  }

  /** The audit history of one work item's edges, oldest first. */
  eventsOf(workItemId: string): WorkItemDependencyEventRecord[] {
    return (this.db.prepare(
      'SELECT * FROM work_item_dependency_events WHERE work_item_id = ? ORDER BY created_at ASC, rowid ASC',
    ).all(workItemId) as EventRow[]).map(eventOf);
  }

  /**
   * The stored graph, optionally focused on one project: that project's work items plus the cross-project
   * neighbours one edge away, and every edge between the retained nodes. The answer is validated for real — a
   * Kahn walk over the stored edges; its order when the graph is a DAG, the cycle path when it is not.
   */
  graph(projectId?: string): WorkItemDagGraph {
    let nodes: WorkItemDagNode[];
    let edges: WorkItemDagEdge[];
    if (projectId === undefined) {
      nodes = (this.db.prepare(`${NODE_SELECT} ORDER BY w.created_at ASC, w.rowid ASC LIMIT ?`)
        .all(MAX_GRAPH_ROWS) as NodeRow[]).map(nodeOf);
      edges = this.edgesBetween(nodes.map(node => node.id));
    } else {
      // The project's own items first; then whatever those rows are connected to, one edge out.
      const seedIds = (this.db.prepare(
        'SELECT id FROM work_items WHERE project_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?',
      ).all(projectId, MAX_GRAPH_ROWS) as Array<{ id: string }>).map(row => row.id);
      if (seedIds.length === 0) return { nodes: [], edges: [], valid: true, topo_order: [], cycle: [] };
      const places = seedIds.map(() => '?').join(', ');
      // The cross-project neighbours: the far ends of the seeds' own dependency edges, either direction.
      const neighbours = (this.db.prepare(`
        SELECT d.depends_on_id AS id FROM work_item_dependencies d WHERE d.work_item_id IN (${places})
        UNION
        SELECT d.work_item_id AS id FROM work_item_dependencies d WHERE d.depends_on_id IN (${places})
        LIMIT ?
      `).all(...seedIds, ...seedIds, MAX_GRAPH_ROWS) as Array<{ id: string }>).map(row => row.id);
      const retained = [...new Set([...seedIds, ...neighbours])];
      const retainedPlaces = retained.map(() => '?').join(', ');
      nodes = (this.db.prepare(`${NODE_SELECT} WHERE w.id IN (${retainedPlaces})
        ORDER BY w.created_at ASC, w.rowid ASC LIMIT ?`)
        .all(...retained, MAX_GRAPH_ROWS) as NodeRow[]).map(nodeOf);
      // Every edge between the retained nodes joins the answer — a cycle among neighbours stays visible whole.
      edges = this.edgesBetween(nodes.map(node => node.id));
    }
    return this.validate(nodes, edges);
  }

  /** The stored edges whose two endpoints are both in `ids`, stored order, capped. */
  private edgesBetween(ids: string[]): WorkItemDagEdge[] {
    if (ids.length === 0) return [];
    const places = ids.map(() => '?').join(', ');
    return this.db.prepare(`
      SELECT d.work_item_id, d.depends_on_id, d.created_at
      FROM work_item_dependencies d
      WHERE d.work_item_id IN (${places}) AND d.depends_on_id IN (${places})
      ORDER BY d.created_at ASC, d.rowid ASC
      LIMIT ?
    `).all(...ids, ...ids, MAX_GRAPH_ROWS) as WorkItemDagEdge[];
  }

  /** The real Kahn walk over the given edge set, plus the cycle path DFS digs out when the walk comes up short. */
  private validate(nodes: WorkItemDagNode[], edges: WorkItemDagEdge[]): WorkItemDagGraph {
    const orderOf = new Map(nodes.map((node, index) => [node.id, index]));
    const inDegree = new Map<string, number>(nodes.map(node => [node.id, 0]));
    const outgoing = new Map<string, string[]>(nodes.map(node => [node.id, []]));
    for (const edge of edges) {
      if (!orderOf.has(edge.work_item_id) || !orderOf.has(edge.depends_on_id)) continue;
      inDegree.set(edge.work_item_id, (inDegree.get(edge.work_item_id) ?? 0) + 1);
      outgoing.get(edge.depends_on_id)!.push(edge.work_item_id);
    }
    // The ready set is drained lowest-stored-order first, so equal-rank nodes come out in a stable order.
    const ready = nodes.filter(node => inDegree.get(node.id) === 0).map(node => node.id);
    const topo: string[] = [];
    while (ready.length > 0) {
      let pick = 0;
      for (let index = 1; index < ready.length; index++) {
        if (orderOf.get(ready[index]!)! < orderOf.get(ready[pick]!)!) pick = index;
      }
      const current = ready.splice(pick, 1)[0]!;
      topo.push(current);
      for (const next of outgoing.get(current)!) {
        const left = (inDegree.get(next) ?? 0) - 1;
        inDegree.set(next, left);
        if (left === 0) ready.push(next);
      }
    }
    if (topo.length === nodes.length) {
      return { nodes, edges, valid: true, topo_order: topo, cycle: [] };
    }
    const placed = new Set(topo);
    const remaining = nodes.map(node => node.id).filter(id => !placed.has(id));
    const cycle = this.findCycle(remaining, outgoing);
    return { nodes, edges, valid: false, topo_order: [], cycle };
  }

  /** One concrete cycle among `remaining`, nodes in walk order; the first found in stored order. */
  private findCycle(remaining: string[], outgoing: Map<string, string[]>): string[] {
    const set = new Set(remaining);
    const color = new Map<string, 'white' | 'gray' | 'black'>(remaining.map(id => [id, 'white']));
    for (const start of remaining) {
      if (color.get(start) !== 'white') continue;
      const path: string[] = [start];
      const cursors = new Map<string, number>([[start, 0]]);
      color.set(start, 'gray');
      let current = start;
      walk: while (true) {
        const neighbors = (outgoing.get(current) ?? []).filter(id => set.has(id));
        const cursor = cursors.get(current) ?? 0;
        if (cursor < neighbors.length) {
          cursors.set(current, cursor + 1);
          const next = neighbors[cursor]!;
          const state = color.get(next);
          if (state === 'gray') return path.slice(path.indexOf(next));
          if (state === 'white') {
            color.set(next, 'gray');
            cursors.set(next, 0);
            path.push(next);
            current = next;
          }
          continue walk;
        }
        color.set(current, 'black');
        path.pop();
        const parent = path.at(-1);
        if (parent === undefined) break walk;
        current = parent;
      }
    }
    // Kahn said cyclic, so a cycle exists; this line is a belt-and-braces answer, not a report of one.
    return remaining.slice(0, 1);
  }

  private workItemExists(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM work_items WHERE id = ?').get(id) !== undefined;
  }

  private edgeExists(workItemId: string, dependsOnId: string): boolean {
    return this.db.prepare(
      'SELECT 1 FROM work_item_dependencies WHERE work_item_id = ? AND depends_on_id = ?',
    ).get(workItemId, dependsOnId) !== undefined;
  }

  private actorOf(actor: string): string {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    return actor;
  }
}
