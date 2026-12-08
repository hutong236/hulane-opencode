import Fastify, { type FastifyInstance } from 'fastify';
import { JOB_SCHEMA, RUN_REQUEST_SCHEMA, RUN_SCHEMA } from './schema.js';
import { ENVIRONMENTS, seedJobs, type AutomationJob, type AutomationRun, type Environment } from './seed.js';

const SERVICE = 'example-automation';

function isEnvironment(value: string): value is Environment {
  return (ENVIRONMENTS as readonly string[]).includes(value);
}

/**
 * In-process sandbox API. A run is simulated: the command string is echoed, never executed, and the run counter is
 * local to this instance, so a fresh fixture always produces `run-0001` first. REQ-001 v2: a run request names an
 * environment and may only run against a job of the same environment — a mismatch is a 409 and leaves no record.
 */
export function buildAutomationApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  let jobs: AutomationJob[] = seedJobs();
  let runs: AutomationRun[] = [];

  app.get('/health', async () => ({ status: 'ok', service: SERVICE, contract: 'REQ-001' }));

  app.get('/api/schema', async () => ({
    service: SERVICE,
    version: 2,
    job: JOB_SCHEMA,
    runRequest: RUN_REQUEST_SCHEMA,
    run: RUN_SCHEMA,
  }));

  app.get('/api/jobs', async () => ({ jobs }));

  app.get('/api/runs', async () => ({ runs }));

  app.post<{ Body: unknown }>('/api/runs', async (request, reply) => {
    const body = request.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Invalid run request' });
    }
    const row = body as Record<string, unknown>;
    const jobId = row.jobId;
    if (typeof jobId !== 'string' || !jobId.trim()) {
      return reply.code(400).send({ error: 'Invalid run request' });
    }
    // REQ-001 AC2: the environment is part of the request. Missing or unknown is a 400; a mismatch with the
    // job's own environment is a 409 that records nothing.
    const environment = row.environment;
    if (typeof environment !== 'string' || !environment.trim()) {
      return reply.code(400).send({ error: 'Invalid run request' });
    }
    if (!isEnvironment(environment)) {
      return reply.code(400).send({ error: 'Unknown environment' });
    }
    const job = jobs.find(candidate => candidate.id === jobId.trim());
    if (!job) return reply.code(404).send({ error: 'Job not found' });
    if (job.environment !== environment) {
      return reply.code(409).send({ error: 'Environment mismatch', expected: job.environment });
    }
    const run: AutomationRun = {
      runId: `run-${String(runs.length + 1).padStart(4, '0')}`,
      jobId: job.id,
      status: 'succeeded',
      output: `simulated ${job.name}`,
      environment,
    };
    runs.push(run);
    return reply.code(201).send(run);
  });

  // Fixture rebuild: clears simulated runs and hands out fresh job copies.
  app.post('/api/fixtures/reset', async () => {
    jobs = seedJobs();
    runs = [];
    return { reset: true, service: SERVICE };
  });

  return app;
}
