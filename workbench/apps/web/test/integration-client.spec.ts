import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import {
  ApiError, decodeIntegrationRunDetail, decodeIntegrationRunList, getIntegrationTestRun, getIntegrationTestRuns,
  integrationReportUrl, integrationSegments, pickDefaultExpanded, startIntegrationTestRun,
  type IntegrationRunView,
} from '../src/api/client.ts';
import { IntegrationTestsPanel } from '../src/components/IntegrationTestsPanel.tsx';

/**
 * The integration test client and its panel, apart from the page: only real run states, case states and
 * SHA-shaped facts decode, a malformed answer is refused before anything renders, a 409 start maps to the
 * conflict warning, the micro bar and the default-expansion rule derive purely from the run rows, and the
 * panel mounts its three honest states without inventing suite facts.
 */

const RUN_ID = 'c4c4c4c4-0000-4000-8000-000000000004';
const RUN_ID_A = 'd5d5d5d5-0000-4000-8000-00000000000a';
const RUN_ID_B = 'd5d5d5d5-0000-4000-8000-00000000000b';
const SHA64 = 'a'.repeat(64);
const SHA40 = 'b'.repeat(40);

function suitePayload(caseCount = 12): Record<string, unknown> {
  return {
    suiteId: 'req-001-e2e', suiteVersion: 3, title: 'REQ-001 业务链路验证',
    environments: ['dev', 'test', 'prod'],
    cases: Array.from({ length: caseCount }, (_, i) => ({
      id: `it-${String(i + 1).padStart(2, '0')}`, title: `用例 ${i + 1}`, timeoutMs: 10000,
      service: i % 4 === 3 ? 'cross-service' : ['cmdb', 'automation', 'monitoring'][i % 3],
    })),
  };
}

function runPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: RUN_ID, suite_id: 'req-001-e2e', suite_version: 3, suite: suitePayload(),
    suite_sha256: SHA64, code_commit_sha: SHA40, contract_sha256: SHA64, transport: 'in-process',
    environment_id: null, services: { cmdb: 2, automation: 2, monitoring: 2 },
    status: 'succeeded', total: 12, passed: 12, failed: 0, skipped: 0,
    started_at: '2026-12-08T10:00:00.000Z', finished_at: '2026-12-08T10:01:00.000Z',
    report_dir: `/data/test-reports/${RUN_ID}`, report_json_sha256: SHA64, report_junit_sha256: SHA64,
    error: null, created_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:01:00.000Z',
    ...overrides,
  };
}

function casePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    run_id: RUN_ID, case_id: 'it-01', service: 'cmdb', status: 'passed', error: null,
    detail: null, duration_ms: 120, started_at: '2026-12-08T10:00:00.000Z', ...overrides,
  };
}

/** Installs a fetch stub that answers every call with the given status and body, and records the asks. */
function stubFetch(answer: () => { status: number; body: unknown }): { asked: Array<{ path: string; method: string }>; restore(): void } {
  const asked: Array<{ path: string; method: string }> = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    asked.push({ path: String(input), method: init?.method ?? 'GET' });
    const { status, body } = answer();
    return new Response(body === undefined ? undefined : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { asked, restore: () => { globalThis.fetch = oldFetch; } };
}

test('the run list decodes only well-formed rows; a bad id, state, SHA or counter refuses to render', () => {
  const good = decodeIntegrationRunList({ runs: [runPayload()] });
  assert.equal(good.length, 1);
  assert.equal(good[0]!.suite.cases.length, 12);
  assert.equal(good[0]!.status, 'succeeded');

  const refusals: Array<[string, Record<string, unknown>]> = [
    ['unknown run status', runPayload({ status: 'passed_everything' })],
    ['bad run id', runPayload({ id: 'not-a-uuid' })],
    ['bad suite sha', runPayload({ suite_sha256: 'zz' })],
    ['bad code sha', runPayload({ code_commit_sha: 'short' })],
    ['bad contract sha', runPayload({ contract_sha256: 'none' })],
    ['unknown transport', runPayload({ transport: 'ssh' })],
    ['negative counter', runPayload({ failed: -1 })],
    ['relative report dir', runPayload({ report_dir: 'test-reports/x' })],
    ['suite without cases', runPayload({ suite: { suiteId: 'req-001-e2e' } })],
    ['case entry missing title', runPayload({ suite: { cases: [{ id: 'it-01', service: 'cmdb', timeoutMs: 10 }] } })],
  ];
  for (const [note, payload] of refusals) {
    assert.throws(() => decodeIntegrationRunList({ runs: [payload] }), ApiError, `expected a refusal: ${note}`);
  }
  // A duplicated run id is refused as a whole, like every other list in this client.
  assert.throws(() => decodeIntegrationRunList({ runs: [runPayload(), runPayload()] }), ApiError);
});

test('the run detail decodes only case rows that belong to the run, once each, with honest statuses', () => {
  const detail = decodeIntegrationRunDetail({
    run: runPayload(), cases: [casePayload(), casePayload({
      case_id: 'it-02', service: 'automation', status: 'failed',
      error: 'contract validation failed: missing environment', duration_ms: 300,
    }), casePayload({ case_id: 'it-03', status: 'skipped', duration_ms: null })],
  });
  assert.equal(detail.cases.length, 3);
  assert.equal(detail.cases[1]!.status, 'failed');

  const refusals: Array<[string, Record<string, unknown>]> = [
    ['case of another run', casePayload({ run_id: RUN_ID_A })],
    ['unknown case status', casePayload({ status: 'aborted' })],
    ['negative duration', casePayload({ duration_ms: -5 })],
    ['case without error text', casePayload({ status: 'failed' })],
    ['bad started stamp', casePayload({ started_at: 42 })],
  ];
  for (const [note, payload] of refusals) {
    assert.throws(() => decodeIntegrationRunDetail({ run: runPayload(), cases: [payload] }), ApiError,
      `expected a refusal: ${note}`);
  }
  // A duplicated case id is refused.
  assert.throws(() => decodeIntegrationRunDetail({
    run: runPayload(), cases: [casePayload(), casePayload()],
  }), ApiError);
});

test('starting maps its errors: a 409 becomes the conflict warning and a bad request stays a 400', async () => {
  const conflict = stubFetch(() => ({ status: 409, body: { error: 'This suite already has a running test run' } }));
  try {
    const error = await startIntegrationTestRun().then(
      () => null, (caught: unknown) => caught);
    assert.ok(error instanceof ApiError && error.status === 409);
    assert.equal(error.message, '已有执行中的套件运行');
    assert.deepEqual(conflict.asked, [{ path: '/api/test-runs', method: 'POST' }]);
  } finally { conflict.restore(); }

  // An unknown injection mode is refused locally, without touching the network at all.
  await assert.rejects(startIntegrationTestRun({ injection: 'fork-bomb' }),
    (error: unknown) => error instanceof ApiError && error.status === 400);
  const bad = stubFetch(() => ({ status: 400, body: { error: 'Unknown test suite' } }));
  try {
    const error = await startIntegrationTestRun({ suiteId: 'no-such-suite' }).then(
      () => null, (caught: unknown) => caught);
    assert.ok(error instanceof ApiError && error.status === 400);
    assert.equal(bad.asked.length, 1);
  } finally { bad.restore(); }
});

test('reads validate identifiers locally and map a 404 to its own message', async () => {
  await assert.rejects(getIntegrationTestRun('nope'),
    (error: unknown) => error instanceof ApiError && error.status === 400);
  assert.throws(() => integrationReportUrl('also-bad', 'junit.xml'), ApiError);
  assert.equal(integrationReportUrl(RUN_ID, 'junit.xml'), `/api/test-runs/${RUN_ID}/report/junit.xml`);
  assert.equal(integrationReportUrl(RUN_ID, 'report.json'), `/api/test-runs/${RUN_ID}/report/report.json`);

  const missing = stubFetch(() => ({ status: 404, body: { error: 'Test run not found' } }));
  try {
    const error = await getIntegrationTestRun(RUN_ID).then(() => null, (caught: unknown) => caught);
    assert.ok(error instanceof ApiError && error.status === 404);
    assert.equal(error.message, '这个运行不存在');
  } finally { missing.restore(); }

  const list = stubFetch(() => ({ status: 200, body: { runs: [runPayload()] } }));
  try {
    const runs = await getIntegrationTestRuns();
    assert.equal(runs.length, 1);
    assert.deepEqual(list.asked, [{ path: '/api/test-runs', method: 'GET' }]);
  } finally { list.restore(); }
});

test('the micro bar and the default expansion derive purely from the run rows', () => {
  const suite = suitePayload();
  const base = decodeIntegrationRunList({ runs: [runPayload()] })[0]!;
  // All twelve passed: twelve green cells, nothing pending.
  assert.deepEqual(integrationSegments(base),
    Array.from({ length: 12 }, () => 'passed'));
  // A failed run with skips: the cells follow the counters, the rest stays pending.
  const partial = decodeIntegrationRunList({ runs: [runPayload({
    status: 'running', passed: 7, failed: 0, skipped: 0, total: 7, finished_at: null,
    report_dir: null, report_json_sha256: null, report_junit_sha256: null,
  })] })[0]!;
  const segments = integrationSegments(partial);
  assert.equal(segments.filter(cell => cell === 'passed').length, 7);
  assert.equal(segments.filter(cell => cell === 'pending').length, 5);
  assert.equal(segments.length, 12);
  // A wider suite snapshot than the counters never shrinks the bar below the declared cases.
  const wider = { ...base, suite, passed: 2, total: 2 } as IntegrationRunView;
  assert.equal(integrationSegments(wider).length, 12);

  // The newest failed or errored run is the one the panel opens first; a green history opens nothing.
  const failed = decodeIntegrationRunList({ runs: [
    runPayload({ id: RUN_ID_A, status: 'failed', failed: 1, passed: 10 }),
    runPayload({ id: RUN_ID_B, status: 'succeeded' }),
  ] });
  assert.equal(pickDefaultExpanded(failed), RUN_ID_A);
  const errored = decodeIntegrationRunList({ runs: [
    runPayload({ id: RUN_ID_B, status: 'succeeded' }),
    runPayload({ id: RUN_ID_A, status: 'error', error: 'report failed' }),
  ] });
  assert.equal(pickDefaultExpanded(errored), RUN_ID_A);
  const green = decodeIntegrationRunList({ runs: [runPayload()] });
  assert.equal(pickDefaultExpanded(green), null);
});

test('the panel mounts its three honest states without inventing suite facts', () => {
  // Loading: the suite strip keeps its name and chain, the version stays an honest dash.
  const loading = renderToStaticMarkup(createElement(IntegrationTestsPanel));
  assert.match(loading, /集成测试中心/);
  assert.match(loading, /WB-023 · REQ-001 业务链路验证/);
  assert.match(loading, /req-001-e2e/);
  assert.match(loading, /运行完整套件/);

  // The empty state guides the reader to the start button and invents no run data.
  const empty = renderToStaticMarkup(createElement(IntegrationTestsPanel, { initialRuns: [] }));
  assert.match(empty, /尚无运行记录/);
  assert.match(empty, /还没有运行记录/);

  // A load failure shows the retry state and disables the start button until the list is readable again.
  const failed = renderToStaticMarkup(createElement(IntegrationTestsPanel,
    { initialError: 'API 请求失败：HTTP 502' }));
  assert.match(failed, /测试运行列表读取失败/);
  assert.match(failed, /重试/);
  assert.match(failed, /disabled/);

  // With real rows the list renders the status words, the short SHA and the report links.
  const runs = decodeIntegrationRunList({ runs: [
    runPayload({ id: RUN_ID_A, status: 'failed', failed: 1, passed: 10, total: 12 }),
    runPayload({ id: RUN_ID_B, status: 'succeeded' }),
  ] });
  const withRows = renderToStaticMarkup(createElement(IntegrationTestsPanel, { initialRuns: runs }));
  assert.match(withRows, /未通过/);
  assert.match(withRows, /全部通过/);
  assert.match(withRows, new RegExp(SHA40.slice(0, 8)));
  assert.match(withRows, new RegExp(RUN_ID_A.slice(0, 8)));
  assert.match(withRows, /report\/junit\.xml/);
  assert.match(withRows, /report\/report\.json/);
  // The micro bar counts are on the page for screen readers, per the design's a11y notes.
  assert.match(withRows, /12 用例：10 通过，1 失败/);
  // The failed run is the one opened by default: its case detail table is on the page.
  assert.match(withRows, new RegExp(`用例明细 ${RUN_ID_A.slice(0, 8)}`));
});
