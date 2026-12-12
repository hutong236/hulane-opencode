import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type { WorkbenchDatabase, TestRunRecord, TestRunCaseRecord } from '@hulane/workbench-database';
import { TestRunConflictError } from '@hulane/workbench-database';
import {
  INJECTION_MODES, SERVICES_SCHEMA_VERSIONS, contractSha256Of, executeTestRun, getSuite, suiteSha256,
  workbenchHeadSha, type InjectionMode,
} from './integration-tests/runner.js';
import { actorGuard, beforeGuard } from './query-guards.js';

/**
 * The integration test run API (WB-023): start a suite run, list the runs, read one run with its per-case
 * rows, and download the verified reports. Starting is fail-closed (D5): the workbench HEAD SHA and the
 * contract hash must both be readable or the run refuses to start — a result that cannot be traced to a code
 * version must not exist. Execution is asynchronous inside this process (D4, no job queue): the route creates
 * the running row, hands the work to the next turn, and a second start for the same suite is a 409.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface IntegrationTestOptions {
  /**
   * The Git root the runs pin their code version to. Defaults to the workbench checkout above this source
   * file; tests inject a fixed root.
   */
  workbenchRoot?: string;
}

/** Resolves the workbench checkout root once, from this file's location, without touching the environment. */
function defaultWorkbenchRoot(): string {
  return resolve(dirname(fileURLToPath(new URL(import.meta.url))), '../../..');
}

function runView(run: TestRunRecord): Record<string, unknown> {
  return { ...run };
}

function caseView(row: TestRunCaseRecord): Record<string, unknown> {
  return { ...row };
}

/**
 * The report directory's best-effort removal (REQ-47): the row deletion is the authority, so a failing
 * directory removal only warns — it never fails the request. The error is folded for the log: no local path
 * travels with it.
 */
function removeReportDir(app: FastifyInstance, dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    app.log.warn({ reason: error instanceof Error ? error.message : String(error) },
      'test run report directory removal failed; the row deletion stands');
  }
}

/** Serves one report file after re-verifying its sha256 against the stored one; bytes only, never a path. */
function reportReply(
  app: FastifyInstance, database: () => WorkbenchDatabase,
  file: 'junit.xml' | 'report.json',
): void {
  app.get<{ Params: { id: string } }>(`/api/test-runs/:id/report/${file}`, async (request, reply) => {
    const id = request.params.id;
    if (!UUID.test(id)) return reply.code(400).send({ error: 'Invalid test run ID' });
    const run = database().testRuns.find(id);
    if (!run) return reply.code(404).send({ error: 'Test run not found' });
    if (run.report_dir === null) return reply.code(409).send({ error: 'The run has no report yet' });
    const expected = file === 'junit.xml' ? run.report_junit_sha256 : run.report_json_sha256;
    if (expected === null) return reply.code(409).send({ error: 'The run has no report hash' });
    let contents: string;
    try {
      contents = readFileSync(join(run.report_dir, file), 'utf8');
    } catch {
      return reply.code(409).send({ error: 'The report file is unreadable' });
    }
    const actual = createHash('sha256').update(contents).digest('hex');
    if (actual !== expected) return reply.code(409).send({ error: 'The report file does not match its hash' });
    if (file === 'junit.xml') {
      return reply.header('content-type', 'application/xml; charset=utf-8').send(contents);
    }
    return reply.header('content-type', 'application/json; charset=utf-8').send(contents);
  });
}

export function registerTestRunRoutes(
  app: FastifyInstance, database: () => WorkbenchDatabase, options: IntegrationTestOptions = {},
): void {
  const workbenchRoot = options.workbenchRoot ?? defaultWorkbenchRoot();

  app.post<{ Body: { suiteId?: unknown; injection?: unknown } }>('/api/test-runs', async (request, reply) => {
    const body = request.body;
    if (!body || typeof body !== 'object') return reply.code(400).send({ error: 'Invalid test run request' });
    const suiteId = typeof body.suiteId === 'string' ? body.suiteId : 'req-001-e2e';
    const suite = getSuite(suiteId);
    if (!suite) return reply.code(400).send({ error: 'Unknown test suite' });
    const injection: InjectionMode = body.injection === undefined ? 'none'
      : (INJECTION_MODES as readonly string[]).includes(body.injection as string)
        ? body.injection as InjectionMode : null!;
    if (injection === null) return reply.code(400).send({ error: 'Unknown injection mode' });

    // D5, fail-closed: no code version, no contract hash — no run at all.
    const codeCommitSha = await workbenchHeadSha(workbenchRoot);
    if (codeCommitSha === null) {
      return reply.code(400).send({ error: 'The workbench code version cannot be read; refusing to start' });
    }
    const contractSha256 = contractSha256Of(workbenchRoot);
    if (contractSha256 === null) {
      return reply.code(400).send({ error: 'The example contract cannot be read; refusing to start' });
    }

    const dataDirectory = dirname(database().path);
    let run;
    try {
      run = database().testRuns.create({
        suiteId: suite.suiteId, suiteVersion: suite.suiteVersion, suite: suite as unknown as Record<string, unknown>,
        suiteSha256: suiteSha256(suite), codeCommitSha, contractSha256,
        transport: 'in-process', services: SERVICES_SCHEMA_VERSIONS,
      });
    } catch (error) {
      if (error instanceof TestRunConflictError) {
        return reply.code(409).send({ error: 'This suite already has a running test run' });
      }
      throw error;
    }
    // The work happens on the next turn: the caller gets its running row immediately (D4).
    setImmediate(() => {
      void executeTestRun({
        runId: run.id, suite, injection, codeCommitSha, contractSha256,
        dataDirectory, repository: database().testRuns,
      });
    });
    return reply.code(201).send(runView(run));
  });

  app.get('/api/test-runs', async () => ({ runs: database().testRuns.list().map(runView) }));

  app.get<{ Params: { id: string } }>('/api/test-runs/:id', async (request, reply) => {
    const id = request.params.id;
    if (!UUID.test(id)) return reply.code(400).send({ error: 'Invalid test run ID' });
    const run = database().testRuns.find(id);
    if (!run) return reply.code(404).send({ error: 'Test run not found' });
    return { run: runView(run), cases: database().testRuns.listCases(id).map(caseView) };
  });

  reportReply(app, database, 'junit.xml');
  reportReply(app, database, 'report.json');

  // REQ-47: deletes one finished run — its case rows cascade and its report directory is removed
  // best-effort (a failure warns, the row deletion stands). A running run is a 409 with its in-flight
  // execution untouched; a non-UUID id is a 400, an unknown or already-deleted one a 404.
  app.delete<{ Params: { id: string }; Querystring: { actor?: string } }>('/api/test-runs/:id',
    async (request, reply) => {
      const id = request.params.id;
      if (!UUID.test(id)) return reply.code(400).send({ error: 'Invalid test run ID' });
      if (actorGuard((request.query as { actor?: string }).actor) === null) {
        return reply.code(400).send({ error: 'Invalid test run request' });
      }
      try {
        const { reportDir } = database().testRuns.delete(id);
        if (reportDir !== null) removeReportDir(app, reportDir);
        return reply.code(204).send();
      } catch (error) {
        if (error instanceof TestRunConflictError) {
          return reply.code(409).send({ error: error.message, reason: 'test_run_state' });
        }
        const message = error instanceof Error ? error.message : '';
        if (message.startsWith('Test run not found')) return reply.code(404).send({ error: 'Test run not found' });
        return reply.code(400).send({ error: 'Invalid test run request' });
      }
    });

  // REQ-47: the finished runs' batch purge — running rows never enter it whatever their age; `before`
  // required. Each purged run's report directory gets the same best-effort removal.
  app.delete<{ Querystring: { before?: string; actor?: string } }>('/api/test-runs', async (request, reply) => {
    const query = request.query as { before?: string; actor?: string };
    if (actorGuard(query.actor) === null) return reply.code(400).send({ error: 'Invalid test run request' });
    const before = beforeGuard(query.before);
    if (before === null) return reply.code(400).send({ error: 'before is required and must be an ISO date' });
    const { deleted, reportDirs } = database().testRuns.purgeFinished(before);
    for (const dir of reportDirs) removeReportDir(app, dir);
    return { deleted };
  });
}
