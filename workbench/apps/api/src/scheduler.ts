import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  SCHEDULER_TASK_STATES, SchedulerStateError, WorkbenchDatabase,
  type SchedulerTaskState,
} from '@hulane/workbench-database';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The repository's error words, mapped the way the DAG routes map theirs: 400 validation, 404 unknown, 409 state. */
function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof SchedulerStateError) {
    return reply.code(409).send({ error: error.message, reason: 'scheduler_state' });
  }
  const message = error instanceof Error ? error.message : '';
  if (message === 'Scheduler task not found') return reply.code(404).send({ error: message });
  if (message === 'Execution work item not found') return reply.code(404).send({ error: message });
  return reply.code(400).send({ error: 'Invalid scheduler request' });
}

/** The action routes share one shape: a UUID task id, a required actor, the repository move, the mapped errors. */
function actionRoute(
  app: FastifyInstance, database: () => WorkbenchDatabase, path: string,
  move: (repository: WorkbenchDatabase['scheduler'], taskId: string, actor: string) => unknown,
): void {
  app.post<{ Params: { id: string }; Body: unknown }>(path, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid scheduler task ID' });
    const body = bodyOf(request.body);
    if (typeof body.actor !== 'string' || !body.actor.trim() || body.actor.length > 100) {
      return reply.code(400).send({ error: 'Invalid scheduler request' });
    }
    try {
      return reply.code(200).send(move(database().scheduler, request.params.id, body.actor));
    } catch (error) { return failure(reply, error); }
  });
}

/**
 * The scheduling API of WB-018: submit an execution work item into the schedule, read the tasks with their
 * states and blocking reasons, and cancel / pause / resume / retry. Validation is name-list based (states)
 * and shape based (UUIDs, actor); an idempotent submission answers 201 for a new row and 200 for the replay.
 * The answers carry ids, names, states, reasons and snapshots — never a repo_root or any other local path
 * (the tests pin that).
 */
export function registerSchedulerRoutes(app: FastifyInstance, database: () => WorkbenchDatabase): void {
  const scheduler = () => database().scheduler;

  app.post<{ Body: unknown }>('/api/scheduler/tasks', async (request, reply) => {
    const body = bodyOf(request.body);
    if (typeof body.workItemId !== 'string' || !UUID.test(body.workItemId) ||
        typeof body.actor !== 'string' || !body.actor.trim() || body.actor.length > 100) {
      return reply.code(400).send({ error: 'Invalid scheduler request' });
    }
    if (body.priority !== undefined &&
        (!Number.isSafeInteger(body.priority) || (body.priority as number) < -100 ||
          (body.priority as number) > 100)) {
      return reply.code(400).send({ error: 'Invalid scheduler request' });
    }
    try {
      const { task, created } = scheduler().submit({
        workItemId: body.workItemId, actor: body.actor,
        ...(body.priority === undefined ? {} : { priority: body.priority as number }),
      });
      return reply.code(created ? 201 : 200).send(task);
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Querystring: { state?: string; projectId?: string } }>('/api/scheduler/tasks',
    async (request, reply) => {
      const query = request.query as { state?: string; projectId?: string };
      if (query.state !== undefined && !SCHEDULER_TASK_STATES.includes(query.state as SchedulerTaskState)) {
        return reply.code(400).send({ error: 'Unknown scheduler task state' });
      }
      if (query.projectId !== undefined && !UUID.test(query.projectId)) {
        return reply.code(400).send({ error: 'Invalid project ID' });
      }
      try {
        return {
          tasks: scheduler().list({
            ...(query.state === undefined ? {} : { state: query.state as SchedulerTaskState }),
            ...(query.projectId === undefined ? {} : { projectId: query.projectId }),
          }),
        };
      } catch (error) { return failure(reply, error); }
    });

  app.get<{ Params: { id: string } }>('/api/scheduler/tasks/:id', async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid scheduler task ID' });
    const task = scheduler().find(request.params.id);
    if (task === null) return reply.code(404).send({ error: 'Scheduler task not found' });
    return { task, events: scheduler().eventsOf(task.id) };
  });

  actionRoute(app, database, '/api/scheduler/tasks/:id/cancel',
    (repository, taskId, actor) => repository.cancel(taskId, actor));
  actionRoute(app, database, '/api/scheduler/tasks/:id/pause',
    (repository, taskId, actor) => repository.pause(taskId, actor));
  actionRoute(app, database, '/api/scheduler/tasks/:id/resume',
    (repository, taskId, actor) => repository.resume(taskId, actor));
  actionRoute(app, database, '/api/scheduler/tasks/:id/retry',
    (repository, taskId, actor) => repository.retry(taskId, actor));
}
