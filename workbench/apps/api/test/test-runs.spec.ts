import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';
import { executeTestRun, getSuite } from '../src/integration-tests/runner.js';
import { buildCmdbApp } from '../../../examples/cmdb/src/app.js';
import { fixturePrefix } from './fixture-prefix.js';

/**
 * The integration test run API (WB-023), against the real example services the launcher starts in-process:
 * a green run pins the version quadruple and the twelve passed cases, the report endpoints serve verified
 * bytes, a second start while one is running is a 409, both injection modes fail the run and name the
 * service, a service that never comes up fails its cases instead of skipping them, and a hanging route turns
 * into a failed case with `timeout` in its error while the rest of the suite keeps going.
 */

// The workbench checkout: from this test file (apps/api/test) three levels up. The route reads the workbench
// HEAD and the example contract relative to it.
const WORKBENCH_ROOT = resolve(dirname2(), '..', '..', '..');

function dirname2(): string {
  return fileURLToPath(new URL('.', import.meta.url));
}

interface TestRunRow {
  id: string;
  status: string;
  suite_id: string;
  suite_version: number;
  suite: Record<string, unknown>;
  suite_sha256: string;
  code_commit_sha: string;
  contract_sha256: string | null;
  transport: string;
  services: Record<string, unknown>;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  error: string | null;
  report_dir: string | null;
}

interface TestCaseRow {
  case_id: string;
  service: string;
  status: string;
  error: string | null;
  duration_ms: number | null;
}

/** Waits for a run to reach a terminal state; the runner executes on the next turn of the API process. */
async function waitForTerminal(
  api: FastifyInstance, runId: string, timeoutMs = 120_000,
): Promise<{ run: TestRunRow; cases: TestCaseRow[] }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await api.inject({ method: 'GET', url: `/api/test-runs/${runId}` });
    assert.equal(response.statusCode, 200);
    const body = response.json() as { run: TestRunRow; cases: TestCaseRow[] };
    if (body.run.status !== 'running') return body;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
  }
  assert.fail(`the test run ${runId} did not reach a terminal state within ${timeoutMs}ms`);
}

function fixture(): { api: FastifyInstance; database: WorkbenchDatabase; dataDir: string; cleanup(): void } {
  const dataDir = mkdtempSync(fixturePrefix('wb-test-runs-'));
  const database = new WorkbenchDatabase({ dataDirectory: dataDir, busyTimeoutMs: 100 });
  const api = buildApp({ database, integrationTests: { workbenchRoot: WORKBENCH_ROOT } });
  return {
    api, database, dataDir,
    cleanup: () => {
      api.close();
      database.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('a green run pins the version quadruple, passes all twelve cases and serves verified reports', async () => {
  const fx = fixture();
  try {
    const started = await fx.api.inject({ method: 'POST', url: '/api/test-runs', payload: {} });
    assert.equal(started.statusCode, 201);
    const row = started.json() as TestRunRow;
    assert.equal(row.status, 'running');
    assert.equal(row.suite_id, 'req-001-e2e');
    assert.equal(row.suite_version, 3);
    assert.equal(row.transport, 'in-process');
    // D5: the four versions are frozen into the row, the code SHA is a real 40-hex commit.
    assert.match(row.code_commit_sha, /^[0-9a-f]{40}$/);
    assert.match(row.suite_sha256, /^[0-9a-f]{64}$/);
    assert.match(row.contract_sha256 ?? '', /^[0-9a-f]{64}$/);
    assert.deepEqual(row.services, { cmdb: 2, automation: 2, monitoring: 2 });
    assert.deepEqual((row.suite.cases as unknown[] | undefined)?.length, 12);

    const { run, cases } = await waitForTerminal(fx.api, row.id);
    assert.equal(run.status, 'succeeded');
    assert.deepEqual([run.total, run.passed, run.failed, run.skipped], [12, 12, 0, 0]);
    assert.deepEqual(cases.map(entry => entry.case_id),
      ['it-01', 'it-02', 'it-03', 'it-04', 'it-05', 'it-06', 'it-07', 'it-08', 'it-09', 'it-10', 'it-11', 'it-12']);
    assert.deepEqual(cases.map(entry => entry.status), new Array(12).fill('passed'));
    assert.ok(run.report_dir !== null && run.report_dir.includes('test-reports'));

    // The JUnit report: the generic testsuites shape with twelve testcases and no failure.
    const junit = await fx.api.inject({ method: 'GET', url: `/api/test-runs/${row.id}/report/junit.xml` });
    assert.equal(junit.statusCode, 200);
    assert.match(junit.headers['content-type'] ?? '', /application\/xml/);
    assert.match(junit.body, /<testsuites name="req-001-e2e" tests="12" failures="0"/);
    assert.equal((junit.body.match(/<testcase /g) ?? []).length, 12);
    assert.ok(!junit.body.includes('<failure'));
    const report = await fx.api.inject({ method: 'GET', url: `/api/test-runs/${row.id}/report/report.json` });
    assert.equal(report.statusCode, 200);
    const parsed = JSON.parse(report.body) as { totals: { total: number; passed: number }; status: string };
    assert.deepEqual(parsed.totals, { total: 12, passed: 12, failed: 0, skipped: 0 });
    assert.equal(parsed.status, 'succeeded');

    // The hashes stored on the row are the hashes of the bytes the endpoints just served.
    const { createHash } = await import('node:crypto');
    const stored = fx.database.connection.prepare(
      'SELECT report_json_sha256, report_junit_sha256 FROM test_runs WHERE id = ?',
    ).get(row.id) as { report_json_sha256: string; report_junit_sha256: string };
    assert.equal(createHash('sha256').update(junit.body).digest('hex'), stored.report_junit_sha256);
    assert.equal(createHash('sha256').update(report.body).digest('hex'), stored.report_json_sha256);

    // The list carries the finished run with its counters.
    const list = await fx.api.inject({ method: 'GET', url: '/api/test-runs' });
    assert.equal(list.statusCode, 200);
    const runs = (list.json() as { runs: TestRunRow[] }).runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.status, 'succeeded');
  } finally {
    fx.cleanup();
  }
});

test('a second start while one is running is a 409; finished runs never block a fresh one and stay untouched', async () => {
  const fx = fixture();
  try {
    const first = await fx.api.inject({ method: 'POST', url: '/api/test-runs', payload: {} });
    assert.equal(first.statusCode, 201);
    const firstRow = first.json() as TestRunRow;
    // The race window: the first run is still on the next turn, so this second start must be refused.
    const second = await fx.api.inject({ method: 'POST', url: '/api/test-runs', payload: {} });
    assert.deepEqual({ status: second.statusCode, body: second.json() },
      { status: 409, body: { error: 'This suite already has a running test run' } });
    const duringList = await fx.api.inject({ method: 'GET', url: '/api/test-runs' });
    assert.equal((duringList.json() as { runs: TestRunRow[] }).runs.length, 1);

    const { run: finished } = await waitForTerminal(fx.api, firstRow.id);
    assert.equal(finished.status, 'succeeded');
    // A finished run never blocks the next one, and the two rows are independent (the spec's isolation case).
    const third = await fx.api.inject({ method: 'POST', url: '/api/test-runs', payload: {} });
    assert.equal(third.statusCode, 201);
    const thirdRow = third.json() as TestRunRow;
    assert.notEqual(thirdRow.id, firstRow.id);
    await waitForTerminal(fx.api, thirdRow.id);
    const list = await fx.api.inject({ method: 'GET', url: '/api/test-runs' });
    const runs = (list.json() as { runs: TestRunRow[] }).runs;
    assert.equal(runs.length, 2);
    const firstAfter = runs.find(entry => entry.id === firstRow.id)!;
    assert.equal(firstAfter.status, 'succeeded');
    assert.equal(firstAfter.total, 12);
    assert.deepEqual([firstAfter.passed, firstAfter.failed], [12, 0]);
  } finally {
    fx.cleanup();
  }
});

test('the strip-environment injection fails the run and every failed case names its service and the field', async () => {
  const fx = fixture();
  try {
    const started = await fx.api.inject({
      method: 'POST', url: '/api/test-runs', payload: { injection: 'strip-environment' },
    });
    assert.equal(started.statusCode, 201);
    const runId = (started.json() as TestRunRow).id;
    const { run, cases } = await waitForTerminal(fx.api, runId);
    assert.equal(run.status, 'failed');
    assert.deepEqual([run.total, run.skipped], [12, 0]);
    const failedCases = cases.filter(entry => entry.status === 'failed');
    assert.ok(failedCases.length > 0, 'the injection must fail at least one case');
    // Every failure says which service failed and what field is gone; nothing is skipped.
    for (const entry of failedCases) {
      assert.match(entry.error ?? '', /environment field missing/);
      assert.ok(['cmdb', 'automation', 'monitoring', 'cross-service'].includes(entry.service));
    }
    assert.ok(failedCases.some(entry => entry.service === 'cmdb'), 'the cmdb cases must fail');
    // The schema read is the first strip victim: the schema cases fail for all three services.
    for (const service of ['cmdb', 'automation', 'monitoring']) {
      assert.ok(cases.some(entry =>
        entry.service === service && entry.status === 'failed' &&
        /schema.*environment field missing/.test(entry.error ?? '')),
        `the ${service} schema case must fail on the stripped field`);
    }
    assert.ok(cases.some(entry => entry.status === 'passed'), 'unrelated cases still run to honest ends');
  } finally {
    fx.cleanup();
  }
});

test('the corrupt-schema injection fails the three schema cases and names all three services; the suite recovers', async () => {
  const fx = fixture();
  try {
    const started = await fx.api.inject({
      method: 'POST', url: '/api/test-runs', payload: { injection: 'corrupt-schema' },
    });
    assert.equal(started.statusCode, 201);
    const runId = (started.json() as TestRunRow).id;
    const { run, cases } = await waitForTerminal(fx.api, runId);
    assert.equal(run.status, 'failed');
    // The contract check inside each schema case refuses the widened enum, one case per service.
    for (const [caseId, service] of [['it-01', 'cmdb'], ['it-04', 'automation'], ['it-07', 'monitoring']] as const) {
      const entry = cases.find(row => row.case_id === caseId)!;
      assert.equal(entry.status, 'failed', `${caseId} must fail under the corrupted schema`);
      assert.equal(entry.service, service);
      assert.match(entry.error ?? '', /does not match the contract/);
    }
    // The behavior cases still pass: the corruption touched the schema constants, not the routes.
    assert.ok(cases.filter(entry => entry.status === 'passed').length >= 6);

    // After the run the constants are restored: the very next plain run is green again.
    const recovery = await fx.api.inject({ method: 'POST', url: '/api/test-runs', payload: {} });
    assert.equal(recovery.statusCode, 201);
    const { run: greenRun } = await waitForTerminal(fx.api, (recovery.json() as TestRunRow).id);
    assert.equal(greenRun.status, 'succeeded');
  } finally {
    fx.cleanup();
  }
});

test('a service that never starts fails its dependent cases with its name — never a skip', async () => {
  const fx = fixture();
  try {
    // The launcher's own test seam: the cmdb builder throws, so the run must go on without it.
    const suite = getSuite('req-001-e2e')!;
    const opened = fx.database.testRuns.create({
      suiteId: suite.suiteId, suiteVersion: suite.suiteVersion, suite: suite as unknown as Record<string, unknown>,
      suiteSha256: 'c'.repeat(64), codeCommitSha: 'a'.repeat(40), contractSha256: 'b'.repeat(64),
      transport: 'in-process', services: { cmdb: 2, automation: 2, monitoring: 2 },
    });
    await executeTestRun({
      runId: opened.id, suite, injection: 'none', codeCommitSha: 'a'.repeat(40), contractSha256: 'b'.repeat(64),
      dataDirectory: fx.dataDir, repository: fx.database.testRuns,
      builders: {
        cmdb: () => { throw new Error('simulated start failure'); },
      },
    });
    const detail = await fx.api.inject({ method: 'GET', url: `/api/test-runs/${opened.id}` });
    assert.equal(detail.statusCode, 200);
    const body = detail.json() as { run: TestRunRow; cases: TestCaseRow[] };
    // The run failed, and it failed honestly: six cases failed (cmdb's own three plus the three cross-service
    // ones that need all services), six passed, none skipped.
    assert.equal(body.run.status, 'failed');
    assert.deepEqual([body.run.total, body.run.failed, body.run.skipped], [12, 6, 0]);
    for (const entry of body.cases) {
      if (entry.service === 'cmdb' || entry.service === 'cross-service') {
        assert.equal(entry.status, 'failed', `${entry.case_id} must fail, never skip`);
        assert.match(entry.error ?? '', /cmdb unavailable/);
      } else {
        assert.equal(entry.status, 'passed', `${entry.case_id} must still run to an honest pass`);
      }
    }
    // The failing run still wrote its report, and the row recorded it.
    assert.ok(body.run.report_dir !== null);
  } finally {
    fx.cleanup();
  }
});

test('a hanging route becomes a failed case with timeout in its error while the rest of the suite keeps going', async () => {
  const fx = fixture();
  try {
    const suite = getSuite('req-001-e2e')!;
    const opened = fx.database.testRuns.create({
      suiteId: suite.suiteId, suiteVersion: suite.suiteVersion, suite: suite as unknown as Record<string, unknown>,
      suiteSha256: 'c'.repeat(64), codeCommitSha: 'a'.repeat(40), contractSha256: 'b'.repeat(64),
      transport: 'in-process', services: { cmdb: 2, automation: 2, monitoring: 2 },
    });
    // The cmdb service answers health and its lists, but every asset write hangs past the request budget.
    await executeTestRun({
      runId: opened.id, suite, injection: 'none', codeCommitSha: 'a'.repeat(40), contractSha256: 'b'.repeat(64),
      dataDirectory: fx.dataDir, repository: fx.database.testRuns,
      builders: {
        cmdb: () => {
          const app = buildCmdbApp();
          app.addHook('preHandler', async (request, reply) => {
            if (request.method === 'POST' && request.url === '/api/assets') {
              // Hang until the runner's abort terminates the response: outlasting the 5s request budget
              // without leaving an in-flight request behind for the launcher's close to trip over.
              await new Promise<void>(resolveDone => { reply.raw.on('close', () => resolveDone()); });
            }
          });
          return app;
        },
      },
    });
    const detail = await fx.api.inject({ method: 'GET', url: `/api/test-runs/${opened.id}` });
    const body = detail.json() as { run: TestRunRow; cases: TestCaseRow[] };
    assert.equal(body.run.status, 'failed');
    // The write cases hit the request budget; the error says timeout and names the service.
    const timedOut = body.cases.filter(entry => entry.status === 'failed' && /timeout/.test(entry.error ?? ''));
    assert.ok(timedOut.length >= 2, 'the hanging write cases must fail with timeout');
    assert.ok(timedOut.some(entry => entry.service === 'cmdb'));
    // The runner moved on: automation and monitoring cases are honest passes, nothing skipped.
    assert.equal(body.run.skipped, 0);
    assert.ok(body.cases.filter(entry => entry.status === 'passed').length >= 6);
  } finally {
    fx.cleanup();
  }
});

test('fail-closed start: an unreadable code version or contract refuses the run, bad requests are 400', async () => {
  const fx = fixture();
  try {
    // An unknown suite and an unknown injection mode are refused before anything starts.
    const badSuite = await fx.api.inject({
      method: 'POST', url: '/api/test-runs', payload: { suiteId: 'no-such-suite' },
    });
    assert.equal(badSuite.statusCode, 400);
    const badInjection = await fx.api.inject({
      method: 'POST', url: '/api/test-runs', payload: { injection: 'fork-bomb' },
    });
    assert.equal(badInjection.statusCode, 400);

    // A root whose contract cannot be read (here: the checkout root, whose examples live one level deeper)
    // refuses to start — a run without its pinned contract must not exist.
    const checkoutRoot = resolve(WORKBENCH_ROOT, '..');
    const temp = mkdtempSync(fixturePrefix('wb-test-runs-nogit-'));
    try {
      const noGit = buildApp({ database: fx.database, integrationTests: { workbenchRoot: temp } });
      const refused = await noGit.inject({ method: 'POST', url: '/api/test-runs', payload: {} });
      assert.deepEqual({ status: refused.statusCode, body: refused.json() },
        { status: 400, body: { error: 'The workbench code version cannot be read; refusing to start' } });
      await noGit.close();

      // A git-readable root without the contract file at the expected spot fails one step later.
      const noContract = buildApp({ database: fx.database, integrationTests: { workbenchRoot: checkoutRoot } });
      const contractRefused = await noContract.inject({ method: 'POST', url: '/api/test-runs', payload: {} });
      assert.deepEqual({ status: contractRefused.statusCode, body: contractRefused.json() },
        { status: 400, body: { error: 'The example contract cannot be read; refusing to start' } });
      await noContract.close();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    const list = await fx.api.inject({ method: 'GET', url: '/api/test-runs' });
    assert.deepEqual(list.json(), { runs: [] });
  } finally {
    fx.cleanup();
  }
});

test('run reads and reports map their errors: unknown id is 404, malformed id is 400, missing report is 409', async () => {
  const fx = fixture();
  try {
    const badId = await fx.api.inject({ method: 'GET', url: '/api/test-runs/not-a-uuid' });
    assert.equal(badId.statusCode, 400);
    const missing = await fx.api.inject({
      method: 'GET', url: '/api/test-runs/00000000-0000-4000-8000-000000000000',
    });
    assert.equal(missing.statusCode, 404);
    const missingReport = await fx.api.inject({
      method: 'GET', url: '/api/test-runs/00000000-0000-4000-8000-000000000000/report/junit.xml',
    });
    assert.equal(missingReport.statusCode, 404);

    // A finished run without a report (an error run whose report write broke) answers 409, not a fake file.
    const opened = fx.database.testRuns.create({
      suiteId: 'req-001-e2e', suiteVersion: 3, suite: {}, suiteSha256: 'c'.repeat(64),
      codeCommitSha: 'a'.repeat(40), contractSha256: 'b'.repeat(64),
      transport: 'in-process', services: {},
    });
    fx.database.testRuns.finish(opened.id, {
      status: 'error', total: 0, passed: 0, failed: 0, skipped: 0, reportDir: null, error: 'report failed',
    });
    const noReport = await fx.api.inject({ method: 'GET', url: `/api/test-runs/${opened.id}/report/junit.xml` });
    assert.deepEqual({ status: noReport.statusCode, body: noReport.json() },
      { status: 409, body: { error: 'The run has no report yet' } });
    const noReportJson = await fx.api.inject({ method: 'GET', url: `/api/test-runs/${opened.id}/report/report.json` });
    assert.equal(noReportJson.statusCode, 409);
  } finally {
    fx.cleanup();
  }
});

// REQ-47:删除终态运行是权威事实——行与 case 行清零,磁盘报告目录尽力删除,报告下载端点随后 404。
test('deleting a finished run removes the row, the case rows and the report directory; downloads turn 404', async () => {
  const fx = fixture();
  try {
    const started = await fx.api.inject({ method: 'POST', url: '/api/test-runs', payload: {} });
    assert.equal(started.statusCode, 201);
    const runId = (started.json() as { id: string }).id;
    const done = await waitForTerminal(fx.api, runId);
    assert.ok(done.run.report_dir !== null);
    assert.ok(existsSync(done.run.report_dir!), '落盘的报告目录先在');
    const junitBefore = await fx.api.inject({ method: 'GET', url: `/api/test-runs/${runId}/report/junit.xml` });
    assert.equal(junitBefore.statusCode, 200);

    // 一个 running 行(仓储直建,无在途执行)拒绝删除,行与状态不变。
    const blocked = fx.database.testRuns.create({
      suiteId: 'req-047-running-guard', suiteVersion: 3, suite: {}, suiteSha256: 'c'.repeat(64),
      codeCommitSha: 'a'.repeat(40), contractSha256: 'b'.repeat(64),
      transport: 'in-process', services: {},
    });
    const runningRefused = await fx.api.inject({ method: 'DELETE', url: `/api/test-runs/${blocked.id}?actor=alice` });
    assert.equal(runningRefused.statusCode, 409);
    assert.equal((runningRefused.json() as { reason: string }).reason, 'test_run_state');
    assert.equal(fx.database.testRuns.find(blocked.id)!.status, 'running');

    // 单删:204,行清零,目录消失,下载端点与详情端点随后 404,重复删 404,非 UUID 400。
    const deleted = await fx.api.inject({ method: 'DELETE', url: `/api/test-runs/${runId}?actor=alice` });
    assert.equal(deleted.statusCode, 204);
    assert.equal(fx.database.testRuns.find(runId), null);
    assert.deepEqual(fx.database.testRuns.listCases(runId), []);
    assert.equal(existsSync(done.run.report_dir!), false, '磁盘报告目录已删除');
    assert.equal((await fx.api.inject({ method: 'GET', url: `/api/test-runs/${runId}` })).statusCode, 404);
    const junitAfter = await fx.api.inject({ method: 'GET', url: `/api/test-runs/${runId}/report/junit.xml` });
    assert.equal(junitAfter.statusCode, 404);
    const reportJsonAfter = await fx.api.inject({ method: 'GET', url: `/api/test-runs/${runId}/report/report.json` });
    assert.equal(reportJsonAfter.statusCode, 404);
    const repeat = await fx.api.inject({ method: 'DELETE', url: `/api/test-runs/${runId}?actor=alice` });
    assert.equal(repeat.statusCode, 404);
    const malformed = await fx.api.inject({ method: 'DELETE', url: '/api/test-runs/not-a-uuid?actor=alice' });
    assert.equal(malformed.statusCode, 400);
    const noActor = await fx.api.inject({ method: 'DELETE', url: `/api/test-runs/${blocked.id}` });
    assert.equal(noActor.statusCode, 400);
  } finally {
    fx.cleanup();
  }
});
