import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';
import {
  SANDBOX_SERVICES, buildComposeDocument, type DockerRunResult, type DockerRunner,
} from '../src/environments.js';
import { fixturePrefix } from './fixture-prefix.js';

const COMMIT = 'a'.repeat(40);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OK: DockerRunResult = { code: 0, stdout: '', stderr: '' };

/** Records every Docker invocation and lets a test program each answer. No real Docker is reached. */
class FakeDocker implements DockerRunner {
  calls: string[][] = [];
  info: DockerRunResult = OK;
  up: DockerRunResult = OK;
  stop: DockerRunResult = OK;
  down: DockerRunResult = OK;
  psJson: DockerRunResult = OK;
  logs: DockerRunResult = OK;
  /** What the compose project lists, and which of those carry this run's label. */
  projectIds: string[] = [];
  ownedIds: string[] = [];

  async run(args: readonly string[]): Promise<DockerRunResult> {
    this.calls.push([...args]);
    if (args[0] === 'info') return this.info;
    if (args.includes('up')) return this.up;
    if (args.includes('stop')) return this.stop;
    if (args.includes('down')) return this.down;
    if (args.includes('logs')) return this.logs;
    if (args.includes('ps') && args.includes('json')) return this.psJson;
    if (args.includes('ps') || args.includes('network') || args.includes('volume')) {
      const owned = args.some(value => value.startsWith('label=io.hulane.workbench.run_id='));
      return { code: 0, stdout: `${(owned ? this.ownedIds : this.projectIds).join('\n')}\n`, stderr: '' };
    }
    return OK;
  }
}

class FakePorts {
  busy = new Set<number>();
  checked: number[] = [];
  isFree = async (port: number): Promise<boolean> => {
    this.checked.push(port);
    return !this.busy.has(port);
  };
}

class FakeComposeFiles {
  files = new Map<string, string>();
  removed: string[] = [];
  write = async (name: string, content: string): Promise<string> => {
    const path = `/tmp/wb-fake/${name}.compose.yaml`;
    this.files.set(path, content);
    return path;
  };
  remove = async (path: string): Promise<void> => {
    this.removed.push(path);
    this.files.delete(path);
  };
}

interface Answer {
  statusCode: number;
  body: string;
  json(): any;
}

interface Harness {
  app: ReturnType<typeof buildApp>;
  database: WorkbenchDatabase;
  docker: FakeDocker;
  ports: FakePorts;
  files: FakeComposeFiles;
  projectId: string;
  call(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: Record<string, unknown>): Promise<Answer>;
}

async function harness(t: TestContext): Promise<Harness> {
  const temp = mkdtempSync(fixturePrefix('wb-env-'));
  const repo = join(temp, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const docker = new FakeDocker();
  const ports = new FakePorts();
  const files = new FakeComposeFiles();
  const app = buildApp({
    database,
    environments: {
      docker, isPortFree: ports.isFree, writeComposeFile: files.write, removeComposeFile: files.remove,
      sandboxRoot: join(temp, 'sandbox'),
    },
  });
  t.after(async () => {
    await app.close();
    database.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const registered = await app.inject({
    method: 'POST', url: '/api/projects', payload: { path: repo, slug: 'sandbox', name: 'Sandbox' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  return {
    app, database, docker, ports, files,
    projectId: (registered.json() as { id: string }).id,
    call: async (method, url, payload) => {
      const response = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) });
      return { statusCode: response.statusCode, body: response.body, json: () => response.json() };
    },
  };
}

test('the generated compose document publishes loopback ports and labels every service', () => {
  const document = buildComposeDocument({
    composeProject: 'wbh-0123456789ab',
    runId: '11111111-1111-4111-8111-111111111111',
    codeVersion: COMMIT,
    services: SANDBOX_SERVICES,
    sandboxRoot: '/tmp/sandbox',
  });
  assert.match(document, /name: "wbh-0123456789ab"/);
  assert.match(document, /services:\n {2}cmdb:/);
  assert.match(document, /127\.0\.0\.1:4101:4101/);
  assert.match(document, /127\.0\.0\.1:4102:4102/);
  assert.match(document, /127\.0\.0\.1:4103:4103/);
  assert.match(document, /io\.hulane\.workbench\.run_id: "11111111-1111-4111-8111-111111111111"/);
  assert.match(document, /WB_CODE_VERSION: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/);
  assert.ok(!document.includes('0.0.0.0'), 'no port is published beyond loopback');
  assert.ok(!document.includes('${'), 'the document has no shell substitution');
});

test('start brings up three services, reports health and logs, and start/stop/destroy are idempotent', async (t) => {
  const h = await harness(t);
  h.docker.psJson = {
    code: 0, stderr: '', stdout: [
      JSON.stringify({ Service: 'cmdb', State: 'running', Health: 'healthy' }),
      JSON.stringify({ Service: 'automation', State: 'running', Health: 'healthy' }),
      JSON.stringify({ Service: 'monitoring', State: 'running', Health: 'healthy' }),
    ].join('\n'),
  };
  h.docker.logs = { code: 0, stderr: '', stdout: 'cmdb listening on 4101\n' };

  const started = await h.call('POST', `/api/projects/${h.projectId}/environments`, { commitSha: COMMIT });
  assert.equal(started.statusCode, 201, started.body);
  const environment = started.json().environment;
  assert.equal(started.json().reused, false);
  assert.equal(environment.status, 'running');
  assert.equal(environment.codeVersion, COMMIT);
  assert.match(environment.runId, UUID);
  assert.match(environment.composeProject, /^wbh-[0-9a-f]{12}$/);
  assert.deepEqual(environment.services.map((service: { name: string; hostPort: number }) =>
    [service.name, service.hostPort]), [['cmdb', 4101], ['automation', 4102], ['monitoring', 4103]]);

  const document = [...h.files.files.values()][0];
  assert.match(document, /io\.hulane\.workbench\.managed: "true"/);
  assert.match(document, /127\.0\.0\.1:4103:4103/);

  const listed = await h.call('GET', `/api/projects/${h.projectId}/environments`);
  assert.equal(listed.statusCode, 200, listed.body);
  assert.deepEqual(listed.json().environments.map((item: { runId: string }) => item.runId), [environment.runId]);

  const health = await h.call('GET', `/api/environments/${environment.runId}/health`);
  assert.equal(health.statusCode, 200, health.body);
  assert.equal(health.json().status, 'healthy');
  assert.equal(health.json().services.length, 3);

  const logs = await h.call('GET', `/api/environments/${environment.runId}/logs?service=cmdb`);
  assert.equal(logs.statusCode, 200, logs.body);
  assert.equal(logs.json().log, 'cmdb listening on 4101\n');

  const upsBefore = h.docker.calls.filter(call => call.includes('up')).length;
  const again = await h.call('POST', `/api/projects/${h.projectId}/environments`, { commitSha: COMMIT });
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().reused, true);
  assert.equal(again.json().environment.runId, environment.runId);
  assert.equal(h.docker.calls.filter(call => call.includes('up')).length, upsBefore);

  const stopped = await h.call('POST', `/api/environments/${environment.runId}/stop`, { actor: 'tester' });
  assert.equal(stopped.statusCode, 200, stopped.body);
  assert.equal(stopped.json().environment.status, 'stopped');
  const stopAgain = await h.call('POST', `/api/environments/${environment.runId}/stop`);
  assert.equal(stopAgain.statusCode, 200, stopAgain.body);
  assert.equal(stopAgain.json().reused, true);

  h.docker.projectIds = ['own-container'];
  h.docker.ownedIds = ['own-container'];
  const downsBefore = h.docker.calls.filter(call => call.includes('down')).length;
  const destroyed = await h.call('DELETE', `/api/environments/${environment.runId}`);
  assert.equal(destroyed.statusCode, 200, destroyed.body);
  assert.equal(destroyed.json().environment.status, 'destroyed');
  assert.equal(h.docker.calls.filter(call => call.includes('down')).length, downsBefore + 1);
  assert.ok(h.files.removed.length > 0);

  const destroyAgain = await h.call('DELETE', `/api/environments/${environment.runId}`);
  assert.equal(destroyAgain.statusCode, 200, destroyAgain.body);
  assert.equal(destroyAgain.json().reused, true);
  assert.equal(h.docker.calls.filter(call => call.includes('down')).length, downsBefore + 1);
});

test('a stopped environment starts again on its own run id and ports', async (t) => {
  const h = await harness(t);
  const started = await h.call('POST', `/api/projects/${h.projectId}/environments`, { commitSha: COMMIT });
  const runId = started.json().environment.runId;
  assert.equal((await h.call('POST', `/api/environments/${runId}/stop`)).statusCode, 200);
  const restarted = await h.call('POST', `/api/projects/${h.projectId}/environments`, { commitSha: COMMIT });
  assert.equal(restarted.statusCode, 201, restarted.body);
  assert.equal(restarted.json().environment.runId, runId);
  assert.equal(restarted.json().environment.status, 'running');
});

test('a missing Docker daemon is a clear 503 and starts nothing', async (t) => {
  const h = await harness(t);
  h.docker.info = { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock' };
  const response = await h.call('POST', `/api/projects/${h.projectId}/environments`, { commitSha: COMMIT });
  assert.equal(response.statusCode, 503, response.body);
  assert.equal(response.json().reason, 'docker_unavailable');
  assert.equal(h.docker.calls.filter(call => call.includes('up')).length, 0);
  assert.equal(h.files.files.size, 0);
});

test('an occupied port is reported by service and port without starting compose', async (t) => {
  const h = await harness(t);
  h.ports.busy.add(4102);
  const response = await h.call('POST', `/api/projects/${h.projectId}/environments`, { commitSha: COMMIT });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().reason, 'port_conflict');
  assert.equal(response.json().service, 'automation');
  assert.equal(response.json().port, 4102);
  assert.equal(h.docker.calls.filter(call => call.includes('up')).length, 0);
  assert.equal(h.files.files.size, 0);
});

test('a compose timeout is a start failure and is rolled back', async (t) => {
  const h = await harness(t);
  h.docker.up = { code: 127, stdout: '', stderr: 'docker command timed out' };
  const failed = await h.call('POST', `/api/projects/${h.projectId}/environments`, { commitSha: COMMIT });
  assert.equal(failed.statusCode, 502, failed.body);
  assert.equal(failed.json().reason, 'start_failed');
  assert.equal(failed.json().failureReason, 'compose_timeout');
  assert.ok(h.docker.calls.some(call => call.includes('down')));
});

test('a failed compose up names the service, rolls back and can be retried on the same run id', async (t) => {
  const h = await harness(t);
  h.docker.up = {
    code: 1, stdout: '',
    stderr: 'Error response from daemon: Bind for 0.0.0.0:4101 failed: port is already allocated on sandbox-cmdb-1',
  };
  const failed = await h.call('POST', `/api/projects/${h.projectId}/environments`, { commitSha: COMMIT });
  assert.equal(failed.statusCode, 502, failed.body);
  assert.equal(failed.json().reason, 'start_failed');
  assert.equal(failed.json().service, 'cmdb');
  assert.equal(failed.json().failureReason, 'port_conflict');
  assert.match(failed.json().runId, UUID);
  assert.ok(h.docker.calls.some(call => call.includes('down')), 'the failed start was rolled back');

  const record = await h.call('GET', `/api/environments/${failed.json().runId}`);
  assert.equal(record.statusCode, 200, record.body);
  assert.equal(record.json().status, 'failed');
  assert.equal(record.json().failure.service, 'cmdb');

  h.docker.up = OK;
  const retried = await h.call('POST', `/api/projects/${h.projectId}/environments`, { commitSha: COMMIT });
  assert.equal(retried.statusCode, 201, retried.body);
  assert.equal(retried.json().environment.status, 'running');
  assert.equal(retried.json().environment.runId, failed.json().runId);
});

test('health locates a service that is not running', async (t) => {
  const h = await harness(t);
  h.docker.psJson = {
    code: 0, stderr: '', stdout: [
      JSON.stringify({ Service: 'cmdb', State: 'running', Health: 'healthy' }),
      JSON.stringify({ Service: 'automation', State: 'exited', Health: '' }),
      JSON.stringify({ Service: 'monitoring', State: 'running', Health: 'starting' }),
    ].join('\n'),
  };
  const started = await h.call('POST', `/api/projects/${h.projectId}/environments`, { commitSha: COMMIT });
  const health = await h.call('GET', `/api/environments/${started.json().environment.runId}/health`);
  assert.equal(health.statusCode, 200, health.body);
  assert.equal(health.json().status, 'degraded');
  const states = Object.fromEntries(health.json().services.map(
    (service: { name: string; state: string }) => [service.name, service.state]));
  assert.equal(states.automation, 'exited');
  assert.equal(states.monitoring, 'running');
});

test('a failed compose down reports destroy_failed and keeps the environment record', async (t) => {
  const h = await harness(t);
  const started = await h.call('POST', `/api/projects/${h.projectId}/environments`, { commitSha: COMMIT });
  const runId = started.json().environment.runId;
  h.docker.down = { code: 1, stdout: '', stderr: 'remove failed' };
  const failed = await h.call('DELETE', `/api/environments/${runId}`);
  assert.equal(failed.statusCode, 502, failed.body);
  assert.equal(failed.json().reason, 'destroy_failed');
  const record = await h.call('GET', `/api/environments/${runId}`);
  assert.equal(record.json().status, 'running');
});

test('destroy refuses a compose project that holds a resource this Workbench did not create', async (t) => {
  const h = await harness(t);
  const started = await h.call('POST', `/api/projects/${h.projectId}/environments`, { commitSha: COMMIT });
  const runId = started.json().environment.runId;
  h.docker.projectIds = ['foreign-container'];
  h.docker.ownedIds = [];
  const downsBefore = h.docker.calls.filter(call => call.includes('down')).length;
  const refused = await h.call('DELETE', `/api/environments/${runId}`);
  assert.equal(refused.statusCode, 409, refused.body);
  assert.equal(refused.json().reason, 'ownership_refused');
  assert.equal(h.docker.calls.filter(call => call.includes('down')).length, downsBefore);
  assert.equal((await h.call('GET', `/api/environments/${runId}`)).json().status, 'running');
});

test('start and log boundaries are refused before any Docker work', async (t) => {
  const h = await harness(t);
  const base = `/api/projects/${h.projectId}/environments`;
  const rejected: Record<string, unknown>[] = [
    { commitSha: 'abc' },
    { commitSha: COMMIT, services: [] },
    { commitSha: COMMIT, services: ['unknown'] },
    { commitSha: COMMIT, services: ['cmdb', 'cmdb'] },
    { commitSha: COMMIT, actor: '' },
  ];
  for (const payload of rejected) {
    const response = await h.call('POST', base, payload);
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().reason, 'invalid');
  }
  assert.equal((await h.call('POST', '/api/projects/not-an-id/environments', { commitSha: COMMIT })).statusCode, 400);
  assert.equal((await h.call('POST',
    '/api/projects/99999999-9999-4999-8999-999999999999/environments', { commitSha: COMMIT })).statusCode, 404);
  assert.equal((await h.call('GET', '/api/environments/not-an-id')).statusCode, 400);
  assert.equal((await h.call('GET',
    '/api/environments/99999999-9999-4999-8999-999999999999')).statusCode, 404);
  assert.equal((await h.call('DELETE', '/api/environments/not-an-id')).statusCode, 400);
  assert.equal((await h.call('DELETE',
    '/api/environments/99999999-9999-4999-8999-999999999999')).statusCode, 404);
  assert.equal((await h.call('POST',
    '/api/environments/99999999-9999-4999-8999-999999999999/stop')).statusCode, 404);
  assert.equal((await h.call('GET',
    `/api/projects/${h.projectId}/environments`)).json().environments.length, 0);
  assert.equal(h.docker.calls.length, 0, 'a rejected request reaches no Docker command');

  const started = await h.call('POST', base, { commitSha: COMMIT });
  const runId = started.json().environment.runId;
  assert.equal((await h.call('GET', `/api/environments/${runId}/logs`)).statusCode, 400);
  assert.equal((await h.call('GET', `/api/environments/${runId}/logs?service=cmdb&tail=0`)).statusCode, 400);
  assert.equal((await h.call('GET', `/api/environments/${runId}/logs?service=unknown`)).statusCode, 400);
});
