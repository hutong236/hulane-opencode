import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  RequirementConflictError, RequirementExecutionDomainError, RequirementNotFoundError,
  RequirementStatusError, RequirementValidationError,
  type WorkbenchDatabase,
} from '@hulane/workbench-database';
import { actorGuard } from './query-guards.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = /^[1-9][0-9]{0,8}$/;

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Map repository failures to stable status codes without forwarding SQLite messages or local data. */
function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof RequirementValidationError) {
    return reply.code(400).send({ error: 'Invalid requirement input' });
  }
  if (error instanceof RequirementConflictError) {
    return reply.code(409).send({ error: 'Requirement changed or transition is not allowed; reload and retry' });
  }
  if (error instanceof RequirementNotFoundError) {
    return reply.code(404).send({ error: 'Requirement not found' });
  }
  // REQ-49 删除通道的两个守卫,各自携带 reason 字段(对齐 REQ-47 各删除路由的 409 形状)。
  if (error instanceof RequirementStatusError) {
    return reply.code(409).send({ error: error.message, reason: 'requirement_status' });
  }
  if (error instanceof RequirementExecutionDomainError) {
    return reply.code(409).send({ error: error.message, reason: 'execution_domain' });
  }
  throw error;
}

function invalidId(reply: FastifyReply) {
  return reply.code(400).send({ error: 'Invalid requirement ID' });
}

export function registerRequirementRoutes(app: FastifyInstance, database: () => WorkbenchDatabase): void {
  app.get('/api/requirements', async () => ({ requirements: database().requirements.list() }));

  app.post<{ Body: unknown }>('/api/requirements', async (request, reply) => {
    const body = bodyOf(request.body);
    try {
      const requirement = database().requirements.create({
        requirementKey: body.requirementKey as string,
        content: body,
        actor: body.actor as string,
        summary: body.summary as string,
      });
      return reply.code(201).send(requirement);
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/requirements/:id', async (request, reply) => {
    if (!UUID.test(request.params.id)) return invalidId(reply);
    const requirement = database().requirements.find(request.params.id);
    if (!requirement) return reply.code(404).send({ error: 'Requirement not found' });
    return requirement;
  });

  // REQ-49: deletes one whole requirement — the archived row with its versions, diffs, impact analyses,
  // subtasks, dispatches, links and acceptance domain, in the repository's one transaction. Only an
  // `archived` requirement deletes (409 `requirement_status` otherwise, the state machine's exit is the
  // transition route) and an execution domain still referencing any version is a 409 `execution_domain`;
  // an unknown — or already deleted — id is a 404, so a repeated delete is 404 too.
  app.delete<{ Params: { id: string }; Querystring: { actor?: string } }>('/api/requirements/:id',
    async (request, reply) => {
      if (!UUID.test(request.params.id)) return invalidId(reply);
      if (actorGuard((request.query as { actor?: string }).actor) === null) {
        return reply.code(400).send({ error: 'Invalid requirement request' });
      }
      try {
        return database().requirements.delete(request.params.id)
          ? reply.code(204).send()
          : reply.code(404).send({ error: 'Requirement not found' });
      } catch (error) { return failure(reply, error); }
    });

  app.put<{ Params: { id: string }; Body: unknown }>('/api/requirements/:id', async (request, reply) => {
    if (!UUID.test(request.params.id)) return invalidId(reply);
    const body = bodyOf(request.body);
    try {
      return database().requirements.update(
        request.params.id, body.expectedRevision as number, body, body.actor as string, body.summary as string,
      );
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post<{ Params: { id: string }; Body: unknown }>('/api/requirements/:id/transitions', async (request, reply) => {
    if (!UUID.test(request.params.id)) return invalidId(reply);
    const body = bodyOf(request.body);
    try {
      return database().requirements.transition(
        request.params.id, body.expectedRevision as number, body.status as string,
        body.actor as string, body.summary as string,
      );
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post<{ Params: { id: string }; Body: unknown }>('/api/requirements/:id/restore', async (request, reply) => {
    if (!UUID.test(request.params.id)) return invalidId(reply);
    const body = bodyOf(request.body);
    try {
      return database().requirements.restore(
        request.params.id, body.version as number, body.expectedRevision as number,
        body.actor as string, body.summary as string,
      );
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/requirements/:id/versions', async (request, reply) => {
    if (!UUID.test(request.params.id)) return invalidId(reply);
    if (!database().requirements.find(request.params.id)) {
      return reply.code(404).send({ error: 'Requirement not found' });
    }
    return { versions: database().requirements.versions(request.params.id) };
  });

  app.get<{ Params: { id: string; version: string } }>('/api/requirements/:id/versions/:version', async (request, reply) => {
    if (!UUID.test(request.params.id)) return invalidId(reply);
    if (!VERSION.test(request.params.version)) {
      return reply.code(400).send({ error: 'Invalid requirement version' });
    }
    const version = database().requirements.version(request.params.id, Number(request.params.version));
    if (!version) return reply.code(404).send({ error: 'Requirement version not found' });
    return version;
  });

  // Compare two versions and keep the result. Versions never change, so the same pair is stored once: the first
  // request answers 201 and a later one 200 with the stored result.
  app.post<{ Params: { id: string }; Body: unknown }>('/api/requirements/:id/diffs', async (request, reply) => {
    if (!UUID.test(request.params.id)) return invalidId(reply);
    const body = bodyOf(request.body);
    try {
      const { record, created } = database().requirementDiffs.create(
        request.params.id, body.baseVersion as number, body.targetVersion as number,
      );
      return reply.code(created ? 201 : 200).send(record);
    } catch (error) {
      return failure(reply, error);
    }
  });

  // Every comparison kept for one requirement, the newest first, without the changes.
  app.get<{ Params: { id: string } }>('/api/requirements/:id/diffs', async (request, reply) => {
    if (!UUID.test(request.params.id)) return invalidId(reply);
    if (!database().requirements.find(request.params.id)) {
      return reply.code(404).send({ error: 'Requirement not found' });
    }
    return { diffs: database().requirementDiffs.list(request.params.id) };
  });

  app.get<{ Params: { id: string; diffId: string } }>(
    '/api/requirements/:id/diffs/:diffId', async (request, reply) => {
      if (!UUID.test(request.params.id)) return invalidId(reply);
      if (!UUID.test(request.params.diffId)) return reply.code(400).send({ error: 'Invalid requirement diff ID' });
      const record = database().requirementDiffs.find(request.params.id, request.params.diffId);
      if (!record) return reply.code(404).send({ error: 'Requirement diff not found' });
      return record;
    },
  );
}
