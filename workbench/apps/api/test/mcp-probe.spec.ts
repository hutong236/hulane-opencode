import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { managedConfigContent } from '@hulane/workbench-opencode-adapter';
import { startMockOpenCode, type MockOpenCode } from '../../../packages/opencode-adapter/test/mock-server.mjs';
import { buildApp } from '../src/app.js';
import { fixturePrefix } from './fixture-prefix.js';

/**
 * The WB-026 CP3 MCP liveness probe routes (REQ-35): two honest states — the host's own per-entry
 * statuses when this process holds the project's OpenCode server, and a fixed not-held state (200,
 * never a 4xx) when it does not — plus the boundary every answer declares. The zero-side-effect
 * contract is asserted three ways: the held server records every request it received (reads only, no
 * connect/disconnect, nothing posted), the process never spawns a child during a probe (its own child
 * process set is snapshotted around the call), and a project without a server never gets one started
 * for the probe.
 */

interface Answer { statusCode: number; body: string; json(): any }

interface Harness {
  app: ReturnType<typeof buildApp>;
  temp: string;
  register(slug: string): Promise<{ id: string; root: string }>;
  call(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: Record<string, unknown>): Promise<Answer>;
  dispose(): Promise<void>;
}

async function harness(t: TestContext): Promise<Harness> {
  const temp = mkdtempSync(fixturePrefix('wb-api-mcpprobe-'));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database });
  t.after(async () => {
    await app.close();
    database.close();
    rmSync(temp, { recursive: true, force: true });
  });
  return {
    app, temp,
    register: async (slug: string) => {
      const root = join(temp, slug);
      mkdirSync(root);
      execFileSync('git', ['init', '-q', '-b', 'main', root]);
      execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
        'commit', '-q', '--allow-empty', '-m', 'init']);
      const response = await app.inject({
        method: 'POST', url: '/api/projects', payload: { path: root, slug, name: slug },
      });
      assert.equal(response.statusCode, 201, response.body);
      return { id: (response.json() as { id: string }).id, root };
    },
    call: async (method, url, payload) => {
      const response = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) });
      return { statusCode: response.statusCode, body: response.body, json: () => response.json() };
    },
    dispose: async () => { /* the t.after hook owns the teardown */ },
  };
}

/** The pids of every process this test process has spawned right now: the probe must not change it. */
function childProcesses(): number[] {
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' });
  assert.equal(ps.status, 0, ps.stderr);
  const own = ps.pid ?? -1;
  return (ps.stdout ?? '').split('\n')
    .map(line => line.trim().split(/\s+/))
    .filter(([pid, ppid]) => pid !== undefined && ppid !== undefined && Number(ppid) === process.pid)
    .map(([pid]) => Number(pid))
    .filter(pid => pid !== own)
    .sort((left, right) => left - right);
}

/** Attaches the app to a mock OpenCode server with the proven read-only agent, the way a user would. */
async function attach(h: Harness, id: string, mock: MockOpenCode, password?: string): Promise<void> {
  const started = await h.call('POST', `/api/projects/${id}/opencode/server`, {
    mode: 'attached', baseUrl: mock.origin, ...(password === undefined ? {} : { password }),
  });
  assert.equal(started.statusCode, 201, started.body);
}

test('a project without a held server is answered a fixed not-held state, and nothing is started', async (t) => {
  const h = await harness(t);
  const { id } = await h.register('lonely');

  const children = childProcesses();
  const probe = await h.call('GET', `/api/projects/${id}/configuration/mcp-probe`);
  assert.equal(probe.statusCode, 200, probe.body);
  const body = probe.json().probe;
  assert.deepEqual([body.held, body.reason, body.servers], [false, 'no_server', null]);
  // The boundary is part of the answer, not page decoration.
  assert.equal(body.declarations.mode, 'read_only');
  assert.equal(body.declarations.hostLayer, 'opencode_mcp_list');
  assert.equal(body.declarations.configDerivedState, 'separate_surface');
  assert.equal(body.declarations.processEffects, 'none');
  assert.equal(body.declarations.commandExecution, 'none');
  assert.equal(body.declarations.credentials, 'none');
  assert.ok(body.declarations.notice.includes('未持有'));
  // Nothing was started for the probe: no child process appeared, and the OpenCode surface of the
  // project still reports nothing held.
  assert.deepEqual(childProcesses(), children);
  const status = await h.call('GET', `/api/projects/${id}/opencode/server`);
  assert.deepEqual([status.json().held, status.json().server], [false, null]);
  assert.equal(probe.body.includes('/tmp/'), false, 'no local path is echoed');
  assert.equal(body.declarations.commandExecution, 'none', 'no entry command is executed or echoed');
});

test('a held server answers the host per-entry statuses, by reads only, with the process set unchanged', async (t) => {
  const h = await harness(t);
  const { id } = await h.register('held');
  const password = 'a-mock-password';
  const mock = await startMockOpenCode({ password, configContent: managedConfigContent(undefined) });
  t.after(async () => { await mock.close(); });
  mock.mcpServers = [
    { name: 'hulane-control', status: { status: 'connected' } },
    { name: 'weather', status: { status: 'connected' } },
    { name: 'half-built', status: { status: 'pending' } },
    { name: 'switched-off', status: { status: 'disabled' } },
    { name: 'crashed', status: { status: 'failed', error: 'spawn somewhere ENOENT' } },
    { name: 'locked', status: { status: 'needs_auth', error: 'OAuth required' } },
  ];
  await attach(h, id, mock, password);

  const children = childProcesses();
  const requestsBefore = mock.requests.length;
  const probe = await h.call('GET', `/api/projects/${id}/configuration/mcp-probe`);
  assert.equal(probe.statusCode, 200, probe.body);
  const body = probe.json().probe;
  assert.equal(body.held, true);
  assert.equal(body.reason, 'held');
  // The host's own statuses, per entry — and none of the host error text: this answer never carries a
  // credential value or a local path, whatever the host wrote into its error strings.
  assert.deepEqual(body.servers, [
    { name: 'hulane-control', status: 'connected' },
    { name: 'weather', status: 'connected' },
    { name: 'half-built', status: 'pending' },
    { name: 'switched-off', status: 'disabled' },
    { name: 'crashed', status: 'failed' },
    { name: 'locked', status: 'needs_auth' },
  ]);
  assert.equal(probe.body.includes('ENOENT'), false, 'no host error text is passed through');
  assert.equal(probe.body.includes('OAuth required'), false);
  assert.equal(body.declarations.processEffects, 'none');
  assert.equal(body.declarations.commandExecution, 'none');
  assert.deepEqual(childProcesses(), children, 'the probe spawned no process and stopped none');
  // What the held server received: reads only. No connect, no disconnect, nothing posted, no
  // experimental route — and nothing an entry declares was executed anywhere.
  const received = mock.requests.slice(requestsBefore).map(request => `${request.method} ${request.path}`);
  assert.deepEqual(received, [['GET', '/api/mcp']].map(([method, path]) => `${method} ${path}`));
  assert.equal(mock.requests.some(request => request.method !== 'GET'), false, 'only reads were made');
  assert.equal(mock.requests.some(request => request.path.startsWith('/api/experimental/')), false);
});

test('a held server whose list route fails is answered honestly, and the not-held and 400/404 maps hold', async (t) => {
  const h = await harness(t);
  const { id: held } = await h.register('broken-list');
  const mock = await startMockOpenCode({ configContent: managedConfigContent(undefined) });
  t.after(async () => { await mock.close(); });
  mock.missing.add('/api/mcp');
  await attach(h, held, mock);
  const failed = await h.call('GET', `/api/projects/${held}/configuration/mcp-probe`);
  assert.equal(failed.statusCode, 200, failed.body);
  assert.deepEqual([failed.json().probe.held, failed.json().probe.reason, failed.json().probe.servers],
    [true, 'host_query_failed', null], 'held but unreadable is said, not dressed up as a state');

  // The registered-project precedent: a malformed id is 400, an unknown project is 404.
  const bad = await h.call('GET', '/api/projects/not-an-id/configuration/mcp-probe');
  assert.equal(bad.statusCode, 400);
  const missing = await h.call('GET', '/api/projects/99999999-9999-4999-8999-999999999999/configuration/mcp-probe');
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error, 'Project not found');
});

test('the origin guard covers the probe route with the same semantics: GET exempt, writes refused', async (t) => {
  const h = await harness(t);
  const { id } = await h.register('guarded');
  // A read is let through whatever its Origin says: the guard's GET exemption is the semantics, and the
  // probe is a read.
  const probe = await h.app.inject({
    method: 'GET', url: `/api/projects/${id}/configuration/mcp-probe`,
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(probe.statusCode, 200, probe.body);
  assert.equal(probe.json().probe.reason, 'no_server');
  // The control: a write with the same Origin is refused with 403 and zero effects.
  const write = await h.app.inject({
    method: 'POST', url: `/api/projects/${id}/configuration/draft`,
    headers: { origin: 'https://evil.example' }, payload: { content: { model: 'x' } },
  });
  assert.equal(write.statusCode, 403);
  const draft = await h.app.inject({ method: 'GET', url: `/api/projects/${id}/configuration/draft` });
  assert.equal(draft.statusCode, 404, 'the refused write created nothing');
});
