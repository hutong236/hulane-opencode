import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  WorkbenchDatabase, WorkItemDependencyError, WorkItemDependencyRepository,
} from '@hulane/workbench-database';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The error words the repository answers with, mapped the way the subtask routes map theirs. */
function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof WorkItemDependencyError) {
    return reply.code(409).send({ error: error.message, reason: 'dependency' });
  }
  const message = error instanceof Error ? error.message : '';
  if (message === 'Execution work item not found') return reply.code(404).send({ error: message });
  if (message === 'That dependency is not recorded') return reply.code(404).send({ error: message });
  return reply.code(400).send({ error: 'Invalid work item request' });
}

/**
 * The cross-project task DAG API of WB-016: read the dependency graph of execution work items with a real
 * topological answer, and add or remove a single edge with its audit. The edges are declarative — no queue or
 * workflow behavior changes because an edge exists; the graph and its cycle checks are the whole contract here.
 * The answer carries node ids, project names, statuses and payload titles only: never a repo_root or any other
 * local path (the tests pin that).
 */
export function registerWorkItemDagRoutes(app: FastifyInstance, database: () => WorkbenchDatabase): void {
  const repo = () => new WorkItemDependencyRepository(database().connection);

  // The whole stored graph (or one project's focus with its cross-project neighbours), validated honestly:
  // `topo_order` when the graph is a DAG, `cycle` when it is not.
  app.get<{ Querystring: { projectId?: string } }>('/api/work-items/dag', async (request, reply) => {
    const projectId = (request.query as { projectId?: string }).projectId;
    if (projectId !== undefined && !UUID.test(projectId)) {
      return reply.code(400).send({ error: 'Invalid project ID' });
    }
    try {
      return repo().graph(projectId);
    } catch (error) { return failure(reply, error); }
  });

  app.post<{ Params: { id: string }; Body: unknown }>('/api/work-items/:id/dependencies', async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid work item ID' });
    const body = bodyOf(request.body);
    if (typeof body.dependsOnId !== 'string' || !UUID.test(body.dependsOnId) ||
        typeof body.actor !== 'string' || !body.actor.trim()) {
      return reply.code(400).send({ error: 'Invalid work item request' });
    }
    try {
      repo().addDependency({ workItemId: request.params.id, dependsOnId: body.dependsOnId, actor: body.actor });
      return reply.code(201).send({ dependencies: repo().dependenciesOf(request.params.id) });
    } catch (error) { return failure(reply, error); }
  });

  app.delete<{ Params: { id: string; dependsOnId: string }; Querystring: { actor?: string } }>(
    '/api/work-items/:id/dependencies/:dependsOnId', async (request, reply) => {
      if (!UUID.test(request.params.id) || !UUID.test(request.params.dependsOnId)) {
        return reply.code(400).send({ error: 'Invalid work item ID' });
      }
      const actor = (request.query as { actor?: string }).actor;
      if (typeof actor !== 'string' || !actor.trim()) {
        return reply.code(400).send({ error: 'Invalid work item request' });
      }
      try {
        repo().removeDependency({
          workItemId: request.params.id, dependsOnId: request.params.dependsOnId, actor,
        });
        return reply.code(204).send();
      } catch (error) { return failure(reply, error); }
    });

  app.get<{ Params: { id: string } }>('/api/work-items/:id/dependencies', async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid work item ID' });
    const repository = repo();
    const stored = database().connection.prepare(
      'SELECT 1 FROM work_items WHERE id = ?').get(request.params.id);
    if (!stored) return reply.code(404).send({ error: 'Execution work item not found' });
    return {
      dependencies: repository.dependenciesOf(request.params.id),
      dependents: repository.dependentsOf(request.params.id),
    };
  });
}
