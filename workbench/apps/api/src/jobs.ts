import type { FastifyInstance, FastifyReply } from 'fastify';
import { JobConflictError, WorkbenchDatabase, type JobState } from '@hulane/workbench-database';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID = /^ses_[A-Za-z0-9]+$/;
const STATES = new Set(['pending', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'needs_attention']);

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof JobConflictError) {
    return reply.code(409).send({ error: error.message, reason: 'conflict' });
  }
  const message = error instanceof Error ? error.message : '';
  if (message === 'Job not found' || message === 'Project not found') {
    return reply.code(404).send({ error: message });
  }
  return reply.code(400).send({ error: 'Invalid job request' });
}

/**
 * The job API of WB-012: enqueue (idempotent by key), read the queue and one job with its attempts, cancel,
 * and approve what waited at a gate. Nothing here runs anything — the standalone Worker claims from the same
 * database — so a job enqueued from a page keeps running with the page closed and the API restarted.
 */
export function registerJobRoutes(app: FastifyInstance, database: () => WorkbenchDatabase): void {
  const BASE = '/api/jobs';

  app.post<{ Body: unknown }>(BASE, async (request, reply) => {
    const body = bodyOf(request.body);
    try {
      if (typeof body.kind !== 'string' || typeof body.projectId !== 'string' ||
          typeof body.idempotencyKey !== 'string') {
        throw new Error('kind, projectId and idempotencyKey are required');
      }
      const result = database().jobs.enqueue({
        kind: body.kind,
        projectId: body.projectId,
        idempotencyKey: body.idempotencyKey,
        ...(body.payload === undefined || (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload))
          ? { payload: body.payload as Record<string, unknown> }
          : {}),
        ...(body.maxAttempts === undefined ? {} : { maxAttempts: body.maxAttempts as number }),
        ...(body.opencodeSessionId === undefined ? {} : { opencodeSessionId: body.opencodeSessionId as string }),
        ...(body.workflowRunId === undefined ? {} : { workflowRunId: body.workflowRunId as string }),
      });
      return reply.code(result.created ? 201 : 200).send(result.job);
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Querystring: { projectId?: string; state?: string } }>(BASE, async (request, reply) => {
    const query = request.query as { projectId?: string; state?: string };
    try {
      if (query.projectId !== undefined && !UUID.test(query.projectId)) {
        throw new Error('Invalid job request');
      }
      let states: JobState[] | undefined;
      if (query.state !== undefined) {
        states = query.state.split(',').map(part => part.trim()).filter(Boolean) as JobState[];
        if (states.some(state => !STATES.has(state))) throw new Error('Invalid job request');
      }
      return { jobs: database().jobs.list({
        ...(query.projectId === undefined ? {} : { projectId: query.projectId }),
        ...(states === undefined || states.length === 0 ? {} : { states }),
      }) };
    } catch (error) { return failure(reply, error); }
  });

  const jobOf = (jobId: string) => (UUID.test(jobId) ? database().jobs.find(jobId) : null);

  app.get<{ Params: { jobId: string } }>(`${BASE}/:jobId`, async (request, reply) => {
    const job = jobOf(request.params.jobId);
    if (job === null) return reply.code(404).send({ error: 'Job not found' });
    return { job, attempts: database().jobs.attemptsOf(job.id) };
  });

  app.post<{ Params: { jobId: string }; Body: unknown }>(`${BASE}/:jobId/cancel`, async (request, reply) => {
    try {
      const job = jobOf(request.params.jobId);
      if (job === null) return reply.code(404).send({ error: 'Job not found' });
      return database().jobs.requestCancel(request.params.jobId, 1);
    } catch (error) { return failure(reply, error); }
  });

  app.post<{ Params: { jobId: string }; Body: unknown }>(`${BASE}/:jobId/approve`, async (request, reply) => {
    try {
      const job = jobOf(request.params.jobId);
      if (job === null) return reply.code(404).send({ error: 'Job not found' });
      return database().jobs.approve(request.params.jobId);
    } catch (error) { return failure(reply, error); }
  });

  // The demo echo job the built-in worker handler serves; real kinds arrive with the execution stages.
  app.post<{ Body: unknown }>(`${BASE}/echo`, async (request, reply) => {
    const body = bodyOf(request.body);
    try {
      if (typeof body.projectId !== 'string' || !UUID.test(body.projectId)) {
        throw new Error('Invalid job request');
      }
      const result = database().jobs.enqueue({
        kind: 'workbench.echo',
        projectId: body.projectId,
        idempotencyKey: typeof body.idempotencyKey === 'string' && body.idempotencyKey.length >= 8
          ? body.idempotencyKey : `echo-${crypto.randomUUID()}`,
        payload: typeof body.payload === 'object' && body.payload !== null && !Array.isArray(body.payload)
          ? body.payload as Record<string, unknown> : {},
      });
      return reply.code(result.created ? 201 : 200).send(result.job);
    } catch (error) { return failure(reply, error); }
  });
}
