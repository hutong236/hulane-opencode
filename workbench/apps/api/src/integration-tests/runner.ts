import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  TestRunRepository, type AppendCaseInput,
} from '@hulane/workbench-database';
import { runGit } from '../repository-status.js';
import {
  INJECTION_MODES, launchServices, type InjectionMode, type LaunchedServices, type LaunchableService,
} from './launcher.js';
import { writeReports, type ReportCase } from './reporter.js';
import { REQ001_SUITE, type SuiteDefinition } from './suites/req-001.js';

/**
 * The runner (D3/D4/D5): it drives the twelve declared cases over real HTTP against the freshly launched
 * example instances, verifies every answer mechanically against the REQ-001 contract (no subjective success),
 * and settles the run row with its counters, the on-disk report and its hashes. A service that is down fails
 * the cases that depend on it — never skips them. A case that exceeds its budget fails with `timeout` in its
 * error and the runner keeps going. The run status is `succeeded` only when every case passed; `error` is
 * reserved for the runner itself breaking (a report that could not be written), not for contract failures.
 */

/** Per-request budget; a case's own budget is the declared `timeoutMs`. */
const REQUEST_TIMEOUT_MS = 5_000;

/** The per-service schema versions this runner expects, bound into every run row (D5). */
export const SERVICES_SCHEMA_VERSIONS: Record<string, number> = {
  cmdb: 2, automation: 2, monitoring: 2,
};

export function getSuite(suiteId: string): SuiteDefinition | null {
  return suiteId === REQ001_SUITE.suiteId ? REQ001_SUITE : null;
}

/** The sha256 of the suite snapshot as it is frozen into the run row. */
export function suiteSha256(suite: SuiteDefinition): string {
  return createHash('sha256').update(JSON.stringify(suite)).digest('hex');
}

/** The workbench HEAD SHA, read with the read-only Git pattern. Fail-closed: null means refuse to start. */
export async function workbenchHeadSha(workbenchRoot: string): Promise<string | null> {
  const sha = await runGit(workbenchRoot, 'rev-parse', '--verify', 'HEAD').catch(() => null);
  return sha !== null && /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
}

/** The sha256 of the example contract file, as frozen into the run row. Null means refuse to start. */
export function contractSha256Of(workbenchRoot: string): string | null {
  try {
    const contents = readFileSync(join(workbenchRoot, 'examples', 'contracts', 'req-001.json'), 'utf8');
    return createHash('sha256').update(contents).digest('hex');
  } catch {
    return null;
  }
}

/** One mechanical case failure; its message is exactly what the case row stores. */
class CaseFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaseFailure';
  }
}

function expect(condition: boolean, message: string): void {
  if (!condition) throw new CaseFailure(message);
}

/** The environment field must be present and exactly the expected value; absence is its own verdict. */
function expectEnvironment(value: unknown, expected: string, where: string): void {
  if (typeof value !== 'string') throw new CaseFailure(`${where}: environment field missing`);
  expect(value === expected, `${where}: environment is ${value}, expected ${expected}`);
}

/** The schema's environment enum must match the contract verbatim; a stripped or corrupted one fails here. */
function expectSchemaEnvironment(
  schema: unknown, where: string, environments: readonly string[],
): void {
  const properties = (schema as { properties?: Record<string, unknown> })?.properties;
  const node = properties?.environment;
  if (node === undefined || node === null || typeof node !== 'object') {
    throw new CaseFailure(`${where}: environment field missing from schema`);
  }
  const enumValues = (node as { enum?: unknown }).enum;
  expect(Array.isArray(enumValues) && JSON.stringify(enumValues) === JSON.stringify(environments),
    `${where}: schema environment enum ${JSON.stringify(enumValues)} does not match the contract`);
}

interface ServiceAnswer {
  status: number;
  body: Record<string, unknown> | null;
}

class ServiceClient {
  constructor(readonly service: LaunchableService, readonly baseUrl: string) {}

  async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<ServiceAnswer> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...(body === undefined ? {} : {
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        }),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new CaseFailure(`${this.service} unavailable: ${timedOut
        ? `request timeout after ${REQUEST_TIMEOUT_MS}ms`
        : error instanceof Error ? error.name : 'request failed'}`);
    }
    let json: unknown = null;
    if (response.status !== 204) {
      try { json = await response.json(); } catch { /* a non-JSON answer stays null */ }
    }
    return { status: response.status, body: (json && typeof json === 'object' && !Array.isArray(json))
      ? json as Record<string, unknown> : null };
  }
}

interface CaseContext {
  cmdb: ServiceClient;
  automation: ServiceClient;
  monitoring: ServiceClient;
  contract: { environments: readonly string[] };
}

/** The twelve mechanical case bodies, keyed by the declared case id. */
const CASE_BODIES: Record<string, (ctx: CaseContext) => Promise<void>> = {
  'it-01': async ({ cmdb, contract }) => {
    const health = await cmdb.request('GET', '/health');
    expect(health.status === 200 && health.body?.status === 'ok' && health.body?.contract === 'REQ-001',
      `cmdb health answered ${health.status}`);
    const schema = await cmdb.request('GET', '/api/schema');
    expect(schema.status === 200 && schema.body?.version === 2, `cmdb schema answered ${schema.status}`);
    expectSchemaEnvironment(schema.body?.asset, 'cmdb asset schema', contract.environments);
    expectSchemaEnvironment(schema.body?.assetInput, 'cmdb assetInput schema', contract.environments);
  },
  'it-02': async ({ cmdb }) => {
    const written = await cmdb.request('POST', '/api/assets', {
      name: 'audit-db', kind: 'database', owner: 'audit', environment: 'prod',
    });
    expect(written.status === 201, `cmdb write answered ${written.status}, expected 201`);
    expect(written.body?.id === 'asset-004', `cmdb write returned id ${String(written.body?.id)}`);
    expectEnvironment(written.body?.environment, 'prod', 'cmdb write response');
    const readBack = await cmdb.request('GET', '/api/assets/asset-004');
    expect(readBack.status === 200, `cmdb read-back answered ${readBack.status}`);
    expectEnvironment(readBack.body?.environment, 'prod', 'cmdb read-back');
    expect(readBack.body?.name === 'audit-db', 'cmdb read-back returned a different asset');
  },
  'it-03': async ({ cmdb }) => {
    const unknown = await cmdb.request('POST', '/api/assets', {
      name: 'bad-env', kind: 'server', owner: 'audit', environment: 'staging',
    });
    expect(unknown.status === 400, `cmdb unknown environment answered ${unknown.status}, expected 400`);
    const missing = await cmdb.request('POST', '/api/assets', {
      name: 'no-env', kind: 'server', owner: 'audit',
    });
    expect(missing.status === 400, `cmdb missing environment answered ${missing.status}, expected 400`);
  },
  'it-04': async ({ automation, contract }) => {
    const health = await automation.request('GET', '/health');
    expect(health.status === 200 && health.body?.status === 'ok' && health.body?.contract === 'REQ-001',
      `automation health answered ${health.status}`);
    const schema = await automation.request('GET', '/api/schema');
    expect(schema.status === 200 && schema.body?.version === 2, `automation schema answered ${schema.status}`);
    expectSchemaEnvironment(schema.body?.job, 'automation job schema', contract.environments);
    expectSchemaEnvironment(schema.body?.runRequest, 'automation runRequest schema', contract.environments);
    expectSchemaEnvironment(schema.body?.run, 'automation run schema', contract.environments);
  },
  'it-05': async ({ automation }) => {
    // job-001 is a prod job: a test request is refused with 409 and leaves no run behind (REQ-001 AC2).
    const mismatch = await automation.request('POST', '/api/runs', {
      jobId: 'job-001', environment: 'test',
    });
    expect(mismatch.status === 409, `automation mismatch answered ${mismatch.status}, expected 409`);
    const runs = await automation.request('GET', '/api/runs');
    const recorded = Array.isArray(runs.body?.runs) ? (runs.body!.runs as unknown[]).length : -1;
    expect(recorded === 0, `the refused run was recorded (${recorded} rows)`);
  },
  'it-06': async ({ automation }) => {
    const run = await automation.request('POST', '/api/runs', {
      jobId: 'job-001', environment: 'prod',
    });
    expect(run.status === 201, `automation prod run answered ${run.status}, expected 201`);
    expectEnvironment(run.body?.environment, 'prod', 'automation run response');
    const runs = await automation.request('GET', '/api/runs');
    const recorded = Array.isArray(runs.body?.runs) ? runs.body!.runs as Array<Record<string, unknown>> : [];
    expect(recorded.length === 1, `expected exactly one recorded run, found ${recorded.length}`);
    expectEnvironment(recorded[0]?.environment, 'prod', 'automation run list');
  },
  'it-07': async ({ monitoring, contract }) => {
    const health = await monitoring.request('GET', '/health');
    expect(health.status === 200 && health.body?.status === 'ok' && health.body?.contract === 'REQ-001',
      `monitoring health answered ${health.status}`);
    const schema = await monitoring.request('GET', '/api/schema');
    expect(schema.status === 200 && schema.body?.version === 2, `monitoring schema answered ${schema.status}`);
    expectSchemaEnvironment(schema.body?.event, 'monitoring event schema', contract.environments);
    expectSchemaEnvironment(schema.body?.alert, 'monitoring alert schema', contract.environments);
  },
  'it-08': async ({ monitoring }) => {
    // REQ-001 AC3: the filter narrows exactly, and every returned record names prod on the record itself.
    const prod = await monitoring.request('GET', '/api/events?environment=prod');
    expect(prod.status === 200, `monitoring prod events answered ${prod.status}`);
    const events = Array.isArray(prod.body?.events) ? prod.body!.events as Array<Record<string, unknown>> : [];
    expect(events.length > 0, 'monitoring prod filter returned no events');
    for (const event of events) expectEnvironment(event.environment, 'prod', `monitoring event ${String(event.id)}`);
    const unfiltered = await monitoring.request('GET', '/api/events');
    const all = Array.isArray(unfiltered.body?.events) ? unfiltered.body!.events as Array<Record<string, unknown>> : [];
    expect(all.length > events.length, 'the unfiltered list is not wider than the prod one');
    const alerts = await monitoring.request('GET', '/api/alerts?environment=prod');
    expect(alerts.status === 200, `monitoring prod alerts answered ${alerts.status}`);
    const alertRows = Array.isArray(alerts.body?.alerts) ? alerts.body!.alerts as Array<Record<string, unknown>> : [];
    expect(alertRows.length > 0, 'monitoring prod filter returned no alerts');
    for (const alert of alertRows) expectEnvironment(alert.environment, 'prod', `monitoring alert ${String(alert.id)}`);
  },
  'it-09': async ({ monitoring }) => {
    const events = await monitoring.request('GET', '/api/events?environment=staging');
    expect(events.status === 400, `monitoring unknown environment events answered ${events.status}, expected 400`);
    const alerts = await monitoring.request('GET', '/api/alerts?environment=staging');
    expect(alerts.status === 400, `monitoring unknown environment alerts answered ${alerts.status}, expected 400`);
  },
  'it-10': async ({ cmdb, automation, monitoring }) => {
    // REQ-001 AC4: the prod asset written by it-02, the prod run recorded by it-06 and the prod events of the
    // fixed seed share one environment, asserted across all three services in a single case.
    const asset = await cmdb.request('GET', '/api/assets/asset-004');
    expect(asset.status === 200, `cmdb prod asset answered ${asset.status}`);
    expectEnvironment(asset.body?.environment, 'prod', 'cmdb chain asset');
    const runs = await automation.request('GET', '/api/runs');
    const recorded = Array.isArray(runs.body?.runs) ? runs.body!.runs as Array<Record<string, unknown>> : [];
    expect(recorded.length >= 1, 'automation has no prod run to reconcile');
    expectEnvironment(recorded[0]?.environment, 'prod', 'automation chain run');
    const events = await monitoring.request('GET', '/api/events?environment=prod');
    const rows = Array.isArray(events.body?.events) ? events.body!.events as Array<Record<string, unknown>> : [];
    expect(rows.length > 0, 'monitoring has no prod event to reconcile');
    expectEnvironment(rows[0]?.environment, 'prod', 'monitoring chain event');
  },
  'it-11': async ({ cmdb, automation }) => {
    // The negative half of the loop: a write without the environment field is refused by both write paths,
    // and the automation run list is exactly as long afterwards as it was before (real before/after capture).
    const before = await automation.request('GET', '/api/runs');
    const beforeCount = Array.isArray(before.body?.runs) ? (before.body!.runs as unknown[]).length : -1;
    const cmdbMissing = await cmdb.request('POST', '/api/assets', {
      name: 'no-env', kind: 'server', owner: 'audit',
    });
    expect(cmdbMissing.status === 400, `cmdb missing environment answered ${cmdbMissing.status}, expected 400`);
    const automationMissing = await automation.request('POST', '/api/runs', { jobId: 'job-001' });
    expect(automationMissing.status === 400,
      `automation missing environment answered ${automationMissing.status}, expected 400`);
    const after = await automation.request('GET', '/api/runs');
    const afterCount = Array.isArray(after.body?.runs) ? (after.body!.runs as unknown[]).length : -1;
    expect(afterCount === beforeCount, `the refused automation run was recorded (${beforeCount} -> ${afterCount})`);
  },
  'it-12': async ({ cmdb, automation, monitoring }) => {
    // The availability probe: all three services must answer REQ-001 health, or this case names the down one.
    for (const [name, client] of [['cmdb', cmdb], ['automation', automation], ['monitoring', monitoring]] as const) {
      const health = await client.request('GET', '/health');
      expect(health.status === 200 && health.body?.status === 'ok' && health.body?.contract === 'REQ-001',
        `${name} unavailable: health answered ${health.status}`);
    }
  },
};

export interface ExecuteRunOptions {
  runId: string;
  suite: SuiteDefinition;
  injection: InjectionMode;
  codeCommitSha: string;
  contractSha256: string | null;
  dataDirectory: string;
  repository: TestRunRepository;
  /** The launcher's test seam, passed straight through; production callers leave it unset. */
  builders?: Parameters<typeof launchServices>[1];
}

function withTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new CaseFailure(`case timeout after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

/** Executes one already-created running run end to end; never throws into the caller's turn. */
export async function executeTestRun(options: ExecuteRunOptions): Promise<void> {
  const { repository, suite } = options;
  const startedAt = new Date().toISOString();
  const results: ReportCase[] = [];
  const appendResult = (entry: ReportCase, startedAt: string): void => {
    const row: AppendCaseInput = {
      caseId: entry.caseId, service: entry.service, status: entry.status,
      error: entry.error, detail: null, durationMs: entry.durationMs, startedAt,
    };
    results.push(entry);
    try {
      repository.appendCase(options.runId, row);
    } catch { /* a case row that cannot be written must not take the run down; the report still records it */ }
  };

  let launched: LaunchedServices | null = null;
  let launchError: string | null = null;
  try {
    launched = await launchServices(options.injection, options.builders);
  } catch (error) {
    launchError = error instanceof Error ? error.message : 'services failed to start';
  }

  if (launched === null) {
    // The launcher itself broke: no case ran, every one fails honestly instead of pretending.
    for (const suiteCase of suite.cases) {
      appendResult({
        caseId: suiteCase.id, title: suiteCase.title, service: suiteCase.service, status: 'failed',
        error: `runner: services failed to start (${launchError})`, durationMs: null,
      }, startedAt);
    }
  } else {
    const { services, unavailable } = launched;
    const clientOf = (service: LaunchableService): ServiceClient => {
      const handle = services[service];
      if (handle === undefined) throw new CaseFailure(`${service} unavailable: ${unavailable[service] ?? 'not started'}`);
      return new ServiceClient(service, handle.baseUrl);
    };
    const ctx: CaseContext = {
      get cmdb() { return clientOf('cmdb'); },
      get automation() { return clientOf('automation'); },
      get monitoring() { return clientOf('monitoring'); },
      contract: { environments: suite.environments },
    };
    for (const suiteCase of suite.cases) {
      const caseStartedAt = new Date().toISOString();
      const caseStart = Date.now();
      // A service that never came up fails every case that depends on it, by name — never a skip (D3).
      const downService = (['cmdb', 'automation', 'monitoring'] as const)
        .find(service => services[service] === undefined &&
          (suiteCase.service === service || suiteCase.service === 'cross-service'));
      if (downService !== undefined) {
        appendResult({
          caseId: suiteCase.id, title: suiteCase.title, service: suiteCase.service, status: 'failed',
          error: `${downService} unavailable: ${unavailable[downService] ?? 'not started'}`, durationMs: 0,
        }, caseStartedAt);
        continue;
      }
      const body = CASE_BODIES[suiteCase.id];
      try {
        expect(typeof body === 'function', `no case body is declared for ${suiteCase.id}`);
        await withTimeout(body(ctx), suiteCase.timeoutMs);
        appendResult({
          caseId: suiteCase.id, title: suiteCase.title, service: suiteCase.service, status: 'passed',
          error: null, durationMs: Date.now() - caseStart,
        }, caseStartedAt);
      } catch (error) {
        const message = error instanceof CaseFailure
          ? error.message
          : `runner: ${error instanceof Error ? error.message : 'unexpected case error'}`;
        appendResult({
          caseId: suiteCase.id, title: suiteCase.title, service: suiteCase.service, status: 'failed',
          error: message, durationMs: Date.now() - caseStart,
        }, caseStartedAt);
      }
    }
  }
  await launched?.close();

  const passed = results.filter(entry => entry.status === 'passed').length;
  const failed = results.filter(entry => entry.status === 'failed').length;
  const skipped = results.filter(entry => entry.status === 'skipped').length;
  const status: 'succeeded' | 'failed' = failed === 0 && results.length === suite.cases.length
    ? 'succeeded' : 'failed';
  const finishedAt = new Date().toISOString();
  const reportInput = {
    runId: options.runId, suite: options.suite, codeCommitSha: options.codeCommitSha,
    contractSha256: options.contractSha256, services: SERVICES_SCHEMA_VERSIONS,
    injection: options.injection, startedAt, finishedAt, status, cases: results,
  };
  try {
    const written = writeReports(options.dataDirectory, reportInput);
    repository.finish(options.runId, {
      status, total: results.length, passed, failed, skipped,
      reportDir: written.reportDir, reportJsonSha256: written.reportJsonSha256,
      reportJunitSha256: written.reportJunitSha256, error: null,
    });
  } catch (error) {
    // The runner itself broke (a report that cannot be written): the run ends as an error, honestly.
    repository.finish(options.runId, {
      status: 'error', total: results.length, passed, failed, skipped,
      reportDir: null, reportJsonSha256: null, reportJunitSha256: null,
      error: error instanceof Error ? error.message : 'report failed',
    });
  }
}

export { INJECTION_MODES };
export type { InjectionMode };
