import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  RequirementNotFoundError, SubtaskConflictError, SubtaskDependencyError,
  WorkbenchDatabase, type SubtaskDraftInput,
} from '@hulane/workbench-database';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = /^[1-9][0-9]{0,8}$/;

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof RequirementNotFoundError) return reply.code(404).send({ error: 'Requirement not found' });
  if (error instanceof SubtaskDependencyError) return reply.code(409).send({ error: error.message, reason: 'dependency' });
  if (error instanceof SubtaskConflictError) return reply.code(409).send({ error: error.message, reason: 'conflict' });
  const message = error instanceof Error ? error.message : '';
  if (message === 'Subtask not found') return reply.code(404).send({ error: 'Subtask not found' });
  return reply.code(400).send({ error: 'Invalid subtask request' });
}

/** The version a request names, or the requirement's current one; a bad answer is a 400/404 reply. */
function versionOf(
  reply: FastifyReply, database: () => WorkbenchDatabase, requirementId: string, body: Record<string, unknown>,
): string | null {
  if (body.version === undefined) {
    const current = database().requirements.versions(requirementId).at(-1);
    if (current === undefined) {
      reply.code(404).send({ error: 'Requirement not found' });
      return null;
    }
    return current.id;
  }
  if (typeof body.version !== 'number' || !VERSION.test(String(body.version))) {
    reply.code(400).send({ error: 'Invalid subtask request' });
    return null;
  }
  const version = database().requirements.version(requirementId, body.version);
  if (version === null) {
    reply.code(404).send({ error: 'Requirement version not found' });
    return null;
  }
  return version.id;
}

/** The subtask, only under the requirement the route names. */
function taskOf(database: () => WorkbenchDatabase, requirementId: string, subtaskId: string) {
  if (!UUID.test(subtaskId)) return undefined;
  const task = database().subtasks.find(subtaskId);
  return task !== null && task.requirement_id === requirementId ? task : undefined;
}

/**
 * The subtask API of WB-008: draft a requirement version into per-project tasks, edit and order them, confirm them
 * with one idempotent dispatch, and queue what a later execution stage takes over. Every mutation names its actor;
 * history and the dependencies stay readable, and only confirmed or queued tasks are ever dispatchable.
 */
export function registerSubtaskRoutes(app: FastifyInstance, database: () => WorkbenchDatabase): void {
  const BASE = '/api/requirements/:id/subtasks';

  const draftInputsOf = (body: Record<string, unknown>): SubtaskDraftInput[] => {
    const raw = body.drafts;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50) {
      throw new Error('A draft names one to fifty projects');
    }
    return raw.map(entry => {
      const draft = bodyOf(entry);
      if (typeof draft.projectId !== 'string' || !UUID.test(draft.projectId)) throw new Error('Invalid project ID');
      const input: SubtaskDraftInput = {
        projectId: draft.projectId,
        title: String(draft.title ?? ''),
        objective: String(draft.objective ?? ''),
        ...(draft.boundary === undefined ? {} : { boundary: String(draft.boundary) }),
        ...(draft.inputContract === undefined ? {} : { inputContract: String(draft.inputContract) }),
        ...(draft.outputContract === undefined ? {} : { outputContract: String(draft.outputContract) }),
        ...(draft.acceptance === undefined ? {} : { acceptance: draft.acceptance as readonly string[] }),
        ...(draft.executionOrder === undefined ? {} : { executionOrder: draft.executionOrder as number }),
        ...(draft.risk === undefined ? {} : { risk: String(draft.risk) }),
      };
      return input;
    });
  };

  app.post<{ Params: { id: string }; Body: unknown }>(`${BASE}/draft`, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid requirement ID' });
    const body = bodyOf(request.body);
    if (typeof body.actor !== 'string' || !body.actor.trim()) {
      return reply.code(400).send({ error: 'Invalid subtask request' });
    }
    const versionId = versionOf(reply, database, request.params.id, body);
    if (versionId === null) return reply;
    try {
      const result = database().subtasks.draft(request.params.id, versionId, draftInputsOf(body), body.actor);
      return reply.code(result.created > 0 ? 201 : 200).send(result);
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { id: string }; Querystring: { version?: string } }>(BASE, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid requirement ID' });
    const query = request.query as { version?: string };
    try {
      if (query.version === undefined) return database().subtasks.list(request.params.id);
      const version = Number(query.version);
      if (!Number.isSafeInteger(version) || !VERSION.test(String(version))) {
        return reply.code(400).send({ error: 'Invalid subtask request' });
      }
      const record = database().requirements.version(request.params.id, version);
      if (record === null) return reply.code(404).send({ error: 'Requirement version not found' });
      return database().subtasks.ofVersion(record.id);
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { id: string; subtaskId: string } }>(`${BASE}/dispatchable`, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid requirement ID' });
    const query = request.query as { version?: string };
    if (query.version === undefined) return reply.code(400).send({ error: 'Invalid subtask request' });
    const version = Number(query.version);
    if (!Number.isSafeInteger(version) || !VERSION.test(String(version))) {
      return reply.code(400).send({ error: 'Invalid subtask request' });
    }
    const record = database().requirements.version(request.params.id, version);
    if (record === null) return reply.code(404).send({ error: 'Requirement version not found' });
    // The only runner-visible answer: confirmed and queued tasks, drafts are not served here at all.
    return { subtasks: database().subtasks.dispatchableOfVersion(record.id) };
  });

  app.get<{ Params: { id: string; subtaskId: string } }>(`${BASE}/:subtaskId`, async (request, reply) => {
    if (!UUID.test(request.params.id) || !UUID.test(request.params.subtaskId)) {
      return reply.code(400).send({ error: 'Invalid requirement ID' });
    }
    const task = taskOf(database, request.params.id, request.params.subtaskId);
    if (task === undefined) return reply.code(404).send({ error: 'Subtask not found' });
    return {
      subtask: task,
      dependencies: database().subtasks.dependenciesOf(task.id),
      dependents: database().subtasks.dependentsOf(task.id),
      events: database().subtasks.eventsOf(task.id),
    };
  });

  app.patch<{ Params: { id: string; subtaskId: string }; Body: unknown }>(`${BASE}/:subtaskId`, async (request, reply) => {
    if (!UUID.test(request.params.id) || !UUID.test(request.params.subtaskId)) {
      return reply.code(400).send({ error: 'Invalid requirement ID' });
    }
    const body = bodyOf(request.body);
    if (taskOf(database, request.params.id, request.params.subtaskId) === undefined) {
      return reply.code(404).send({ error: 'Subtask not found' });
    }
    try {
      if (typeof body.expectedRevision !== 'number' || typeof body.actor !== 'string' || !body.actor.trim()) {
        throw new Error('expectedRevision and actor are required');
      }
      const patch = bodyOf(body.patch);
      const result = database().subtasks.update(request.params.subtaskId, body.expectedRevision, {
        ...(patch.title === undefined ? {} : { title: String(patch.title) }),
        ...(patch.objective === undefined ? {} : { objective: String(patch.objective) }),
        ...(patch.boundary === undefined ? {} : { boundary: String(patch.boundary) }),
        ...(patch.inputContract === undefined ? {} : { inputContract: String(patch.inputContract) }),
        ...(patch.outputContract === undefined ? {} : { outputContract: String(patch.outputContract) }),
        ...(patch.acceptance === undefined ? {} : { acceptance: patch.acceptance as readonly string[] }),
        ...(patch.executionOrder === undefined ? {} : { executionOrder: patch.executionOrder as number }),
        ...(patch.risk === undefined ? {} : { risk: String(patch.risk) }),
      }, body.actor);
      return result;
    } catch (error) { return failure(reply, error); }
  });

  app.post<{ Params: { id: string }; Body: unknown }>(`${BASE}/dispatch`, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid requirement ID' });
    const body = bodyOf(request.body);
    if (typeof body.dispatchKey !== 'string' || typeof body.actor !== 'string' || !body.actor.trim() ||
        !Array.isArray(body.tasks) || body.tasks.length === 0) {
      return reply.code(400).send({ error: 'Invalid subtask request' });
    }
    const versionId = versionOf(reply, database, request.params.id, body);
    if (versionId === null) return reply;
    const tasks = body.tasks.map(entry => {
      const task = bodyOf(entry);
      return {
        subtaskId: String(task.subtaskId ?? ''),
        expectedRevision: task.expectedRevision as number,
      };
    });
    try {
      return database().subtasks.dispatch(request.params.id, versionId, body.dispatchKey, tasks, body.actor);
    } catch (error) { return failure(reply, error); }
  });

  app.post<{ Params: { id: string; subtaskId: string }; Body: unknown }>(
    `${BASE}/:subtaskId/queue`, async (request, reply) => {
      if (!UUID.test(request.params.id) || !UUID.test(request.params.subtaskId)) {
        return reply.code(400).send({ error: 'Invalid requirement ID' });
      }
      const body = bodyOf(request.body);
      if (taskOf(database, request.params.id, request.params.subtaskId) === undefined) {
        return reply.code(404).send({ error: 'Subtask not found' });
      }
      try {
        if (typeof body.expectedRevision !== 'number' || typeof body.actor !== 'string' || !body.actor.trim()) {
          throw new Error('expectedRevision and actor are required');
        }
        return database().subtasks.queue(request.params.subtaskId, body.expectedRevision, body.actor);
      } catch (error) { return failure(reply, error); }
    });

  app.post<{ Params: { id: string; subtaskId: string }; Body: unknown }>(
    `${BASE}/:subtaskId/dependencies`, async (request, reply) => {
      if (!UUID.test(request.params.id) || !UUID.test(request.params.subtaskId)) {
        return reply.code(400).send({ error: 'Invalid requirement ID' });
      }
      const body = bodyOf(request.body);
      if (typeof body.dependsOnId !== 'string' || !UUID.test(body.dependsOnId) ||
          typeof body.actor !== 'string' || !body.actor.trim()) {
        return reply.code(400).send({ error: 'Invalid subtask request' });
      }
      if (taskOf(database, request.params.id, request.params.subtaskId) === undefined ||
          taskOf(database, request.params.id, body.dependsOnId) === undefined) {
        return reply.code(404).send({ error: 'Subtask not found' });
      }
      try {
        database().subtasks.depend(request.params.subtaskId, body.dependsOnId, body.actor);
        return reply.code(201).send({
          dependencies: database().subtasks.dependenciesOf(request.params.subtaskId),
        });
      } catch (error) { return failure(reply, error); }
    });

  app.delete<{ Params: { id: string; subtaskId: string; dependsOnId: string }; Querystring: { actor?: string } }>(
    `${BASE}/:subtaskId/dependencies/:dependsOnId`, async (request, reply) => {
      if (!UUID.test(request.params.id) || !UUID.test(request.params.subtaskId) ||
          !UUID.test(request.params.dependsOnId)) {
        return reply.code(400).send({ error: 'Invalid requirement ID' });
      }
      const actor = (request.query as { actor?: string }).actor;
      if (typeof actor !== 'string' || !actor.trim()) {
        return reply.code(400).send({ error: 'Invalid subtask request' });
      }
      if (taskOf(database, request.params.id, request.params.subtaskId) === undefined ||
          taskOf(database, request.params.id, request.params.dependsOnId) === undefined) {
        return reply.code(404).send({ error: 'Subtask not found' });
      }
      try {
        database().subtasks.undepend(request.params.subtaskId, request.params.dependsOnId, actor);
        return reply.code(204).send();
      } catch (error) { return failure(reply, error); }
    });

  app.delete<{ Params: { id: string; subtaskId: string } }>(`${BASE}/:subtaskId`, async (request, reply) => {
    if (!UUID.test(request.params.id) || !UUID.test(request.params.subtaskId)) {
      return reply.code(400).send({ error: 'Invalid requirement ID' });
    }
    if (taskOf(database, request.params.id, request.params.subtaskId) === undefined) {
      return reply.code(404).send({ error: 'Subtask not found' });
    }
    try {
      const removed = database().subtasks.remove(request.params.subtaskId);
      return removed ? reply.code(204).send() : reply.code(404).send({ error: 'Subtask not found' });
    } catch (error) { return failure(reply, error); }
  });
}
