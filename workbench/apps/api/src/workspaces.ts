import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  WorkbenchDatabase, WorkspaceConflictError, WorkspaceStateError,
} from '@hulane/workbench-database';
import { actorGuard, beforeGuard } from './query-guards.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The error words the manager answers with, mapped the way the DAG routes map theirs. */
function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof WorkspaceConflictError || error instanceof WorkspaceStateError) {
    return reply.code(409).send({ error: error.message, reason: 'workspace_state' });
  }
  if (error instanceof Error && error.message === 'Workspace not found') {
    return reply.code(404).send({ error: error.message });
  }
  if (error instanceof Error && error.message === 'Invalid actor') return reply.code(400).send({ error: error.message });
  return reply.code(400).send({ error: 'Invalid workspace request' });
}

/**
 * The workspace status API of WB-017: read a workspace's honest state (the same fail-closed check a bind runs
 * runs here, so a status read is a real observation, never a stored opinion), and ask for a controlled
 * cleanup. This is the operator surface: it echoes the full worktree path (the D3 ruling, the projects
 * precedent), and it never carries a credential — the workspace rows have none, and the manager keeps it that
 * way. A cleanup that would destroy uncommitted work is refused with 409 even when confirmed; only a clean,
 * idle workspace with an explicit confirm leaves the active set.
 */
export function registerWorkspaceRoutes(app: FastifyInstance, database: () => WorkbenchDatabase): void {
  const managerOf = async () => {
    const { WorkspaceManager } = await import('@hulane/workbench-worker');
    return new WorkspaceManager(database());
  };

  app.get<{ Querystring: { projectId?: string } }>('/api/workspaces', async (request, reply) => {
    const projectId = (request.query as { projectId?: string }).projectId;
    if (projectId !== undefined && !UUID.test(projectId)) {
      return reply.code(400).send({ error: 'Invalid project ID' });
    }
    if (projectId !== undefined && database().projects.find(projectId) === null) {
      return reply.code(404).send({ error: 'Project not found' });
    }
    return { workspaces: database().workspaces.list(projectId) };
  });

  app.get<{ Params: { id: string } }>('/api/workspaces/:id', async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid workspace ID' });
    const row = database().workspaces.find(request.params.id);
    if (row === null) return reply.code(404).send({ error: 'Workspace not found' });
    if (row.state === 'removed') {
      return { workspace: row, check: { ok: false, dirty: row.dirty, problems: ['工作区已移除，不再检查'] } };
    }
    try {
      const check = await (await managerOf()).check(request.params.id, 'operator-api');
      return { workspace: check.row, check: { ok: check.ok, dirty: check.dirty, problems: check.problems } };
    } catch (error) { return failure(reply, error); }
  });

  app.post<{ Params: { id: string }; Body: unknown }>('/api/workspaces/:id/cleanup', async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid workspace ID' });
    const body = bodyOf(request.body);
    if (typeof body.actor !== 'string' || !body.actor.trim()) {
      return reply.code(400).send({ error: 'Invalid workspace request' });
    }
    const confirm = body.confirm === true;
    try {
      const answer = await (await managerOf()).cleanup(request.params.id, { confirm, actor: body.actor });
      if (answer.blockers.includes('workspace_already_removed')) {
        return reply.code(409).send({ error: 'Workspace already removed', reason: 'cleanup_refused', blockers: answer.blockers });
      }
      if (!answer.removable) {
        return reply.code(409).send({
          error: `Workspace cleanup refused: ${answer.blockers.join(', ')}`,
          reason: 'cleanup_refused', blockers: answer.blockers, workspace: answer.row,
        });
      }
      return { workspace: answer.row, removed: confirm, removable: true, blockers: answer.blockers };
    } catch (error) { return failure(reply, error); }
  });

  // REQ-47: hard-deletes one removed mapping row — the history a finished cleanup left behind. An active row
  // is a 409 pointing at the controlled cleanup flow; the disk worktree is never touched (the BUG-46 trade).
  // A non-UUID id is a 400, an unknown or already-deleted one a 404.
  app.delete<{ Params: { id: string }; Querystring: { actor?: string } }>('/api/workspaces/:id',
    async (request, reply) => {
      if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid workspace ID' });
      if (actorGuard((request.query as { actor?: string }).actor) === null) {
        return reply.code(400).send({ error: 'Invalid workspace request' });
      }
      try {
        return database().workspaces.deleteRemoved(request.params.id)
          ? reply.code(204).send()
          : reply.code(404).send({ error: 'Workspace not found' });
      } catch (error) { return failure(reply, error); }
    });

  // REQ-47: the removed rows' batch purge — `state=removed` only, `before` required; active rows and the
  // disk are never touched.
  app.delete<{ Querystring: { state?: string; before?: string; actor?: string } }>('/api/workspaces',
    async (request, reply) => {
      const query = request.query as { state?: string; before?: string; actor?: string };
      if (actorGuard(query.actor) === null) return reply.code(400).send({ error: 'Invalid workspace request' });
      if (query.state !== 'removed') {
        return reply.code(400).send({ error: 'state must be removed — active rows leave only through the controlled cleanup flow' });
      }
      const before = beforeGuard(query.before);
      if (before === null) return reply.code(400).send({ error: 'before is required and must be an ISO date' });
      try {
        return { deleted: database().workspaces.purgeRemoved(before) };
      } catch (error) { return failure(reply, error); }
    });
}
