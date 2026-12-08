import type { FastifyInstance } from 'fastify';
import { WorkbenchDatabase, MAX_SCHEDULER_RUNNING } from '@hulane/workbench-database';

/**
 * WB-018: the cross-project ready queue, read-only. The plan answers which queued execution work items may run
 * now, in dispatch order, with the project write lock and the global running quota applied, plus one auditable
 * decision and blocking reason per queued item. Nothing is dispatched here and no decision row is written; the
 * existing per-project job mutex stays the enforced write path until the dispatcher slice lands.
 *
 * The answer carries work item ids, project names, statuses and payload titles only — never a repository root,
 * worktree path or any other local filesystem path.
 */
export function registerSchedulerRoutes(app: FastifyInstance, database: () => WorkbenchDatabase): void {
  app.get<{ Querystring: { maxRunning?: string } }>('/api/scheduler/queue', async (request, reply) => {
    const raw = (request.query as { maxRunning?: string }).maxRunning;
    let maxRunning: number | undefined;
    if (raw !== undefined) {
      if (!/^[0-9]{1,3}$/.test(raw)) {
        return reply.code(400).send({ error: `maxRunning is between 1 and ${MAX_SCHEDULER_RUNNING}` });
      }
      maxRunning = Number(raw);
      if (maxRunning < 1 || maxRunning > MAX_SCHEDULER_RUNNING) {
        return reply.code(400).send({ error: `maxRunning is between 1 and ${MAX_SCHEDULER_RUNNING}` });
      }
    }
    return database().scheduler.plan(maxRunning === undefined ? {} : { maxRunning });
  });
}
