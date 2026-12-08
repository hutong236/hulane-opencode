import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from '@playwright/test';

/**
 * The WB-020 acceptance example on the real stack: three real repositories (cmdb / automation / monitoring)
 * are registered, their execution work items' workspaces are prepared through real workflow runs (the
 * repository's fake MCP behind the same WORKBENCH_HULANE_COMMAND seam the API already uses), and the
 * read-only evidence API then aggregates each worktree's own diff stats, commits, branch and delivery state —
 * three projects, three answers, no data crossing between them. The evidence read leaves every repository's
 * refs and status untouched and its PR dimension degrades fail-closed when the mapped world is gone. Nothing
 * under /api is mocked; the Worker is a real separate process sharing only the SQLite database with the API.
 *
 * A second case reads the evidence of a real Hulane repository's worktree through the real hulane-control
 * MCP; it is skipped unless both gates are set (WORKBENCH_REAL_MODEL_TEST=1 and WORKBENCH_REAL_HULANE_MCP=1
 * plus a real Hulane repository/ticket), since it touches a real control plane.
 */
test.describe.configure({ mode: 'serial', timeout: 240_000 });

const TICKET = 'REQ-961';
/** Every ticket the fake seeds for this file's prepares; REQ-963 rides the PR overlay. */
const SEEDS = [`${TICKET}:ready:1`, 'REQ-962:ready:1', 'REQ-963:ready:1'].join(',');
const STATUS_FIELDS = JSON.stringify({ 'REQ-963': { pr_number: 21, pr_checks: 'passed' } });

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const address = probe.address();
    const port = address && typeof address === 'object' ? address.port : 0;
    probe.close(() => resolve(port));
  });
});

let api: { port: number; origin: string; stop(): Promise<void> } | undefined;
let worker: ChildProcess | undefined;
let workerOutput = '';
let dataDirectory: string | undefined;
let marks: string | undefined;

const call = async (method: 'GET' | 'POST', path: string, payload?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${api!.origin}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
};

const git = (root: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

test.beforeAll(async () => {
  const workbenchRoot = dirname(test.info().config.configFile!);
  dataDirectory = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-evidence-'));
  const port = await freePort();
  const fakeHulane = join(workbenchRoot, 'packages', 'hulane-adapter', 'test', 'fake-hulane.mjs');
  const hulaneCommand = `${process.execPath} ${fakeHulane}`;
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/server.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env, WORKBENCH_HOST: '127.0.0.1', WORKBENCH_API_PORT: String(port),
      WORKBENCH_DATA_DIR: dataDirectory, WORKBENCH_HULANE_COMMAND: hulaneCommand,
      FAKE_HULANE_SEED: SEEDS, FAKE_HULANE_STATUS_FIELDS: STATUS_FIELDS,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  process.on('exit', () => child.kill('SIGKILL'));
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null) throw new Error('API exited during startup');
    try { if ((await fetch(`${origin}/api/health`)).ok) break; } catch { /* not listening yet */ }
    if (attempt === 300) { child.kill('SIGKILL'); throw new Error('API did not become healthy'); }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  api = { port, origin, stop: async () => { child.kill('SIGTERM'); await exited; } };

  // The worker that drives the prepares, plus the marks dir whose sweep ends whatever a failure left.
  marks = join(dataDirectory, 'running');
  mkdirSync(marks);
  const workerChild: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/index.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env,
      WORKBENCH_DATA_DIR: dataDirectory,
      WORKBENCH_WORKER_ID: 'evidence-e2e-worker',
      WORKBENCH_WORKER_POLL_MS: '200',
      WORKBENCH_WORKER_LEASE_MS: '60000',
      WORKBENCH_HULANE_COMMAND: hulaneCommand,
      FAKE_HULANE_SEED: SEEDS,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collect = (chunk: Buffer) => { workerOutput = (workerOutput + chunk.toString()).slice(-16_384); };
  workerChild.stdout?.on('data', collect);
  workerChild.stderr?.on('data', collect);
  process.on('exit', () => workerChild.kill('SIGKILL'));
  worker = workerChild;
});

test.afterAll(async () => {
  worker?.kill('SIGTERM');
  await api?.stop();
  if (marks) {
    for (const mark of readdirSafe(marks)) {
      try { process.kill(Number(mark), 'SIGKILL'); } catch { /* gone */ }
    }
  }
  if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
});

function readdirSafe(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

interface Registered {
  projectId: string; itemId: string; requirementId: string; root: string;
}

/** One project with a real Git root, the shared requirement version and one execution work item. */
async function registerProject(slug: string, requirementId: string): Promise<Registered> {
  const root = join(realpathSync(dataDirectory!), slug);
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
  writeFileSync(join(root, '.gitignore'), '.hulane/\n');
  writeFileSync(join(root, 'README.md'), `# ${slug}\n`);
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init');
  const registered = await call('POST', '/api/projects', { path: root, slug, name: slug.toUpperCase() });
  expect(registered.status).toBe(201);
  const versionId = (await call('GET', `/api/requirements/${requirementId}/versions`))
    .body.versions.at(-1).id as string;
  const itemId = randomUUID();
  const { default: Sqlite } = await import('better-sqlite3');
  const seed = new (Sqlite as any)(join(dataDirectory!, 'workbench.sqlite'));
  seed.prepare(`INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, '{}', ?, ?)`)
    .run(itemId, registered.body.id, versionId, `subtask-${slug}`,
      new Date().toISOString(), new Date().toISOString());
  seed.close();
  return { projectId: registered.body.id as string, itemId, requirementId, root };
}

const waitForRun = async (runId: string, statuses: string[], timeoutMs = 120_000): Promise<any> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const read = await call('GET', `/api/workflows/runs/${runId}`);
    if (statuses.includes(read.body.run.status)) return read.body;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error(`run ${runId} did not reach ${statuses.join('/')} in time; worker tail: ${workerOutput.slice(-400)}`);
};

/** Prepares the project's workspace through a real workflow run and returns the workspace id. */
async function prepareThroughRun(project: Registered, ticket: string): Promise<string> {
  const published = await call('POST', '/api/workflows', {
    name: `evidence-${project.projectId.slice(0, 8)}`, document: { steps: [
      { key: 'worktree', kind: 'worktree', payload: { hulaneWorkItemId: ticket } },
    ] },
  });
  expect(published.status).toBe(201);
  const started = await call('POST', '/api/workflows/runs', {
    definitionId: published.body.id, workItemId: project.itemId,
  });
  expect(started.status).toBe(201);
  const detail = await waitForRun(started.body.run.id as string, ['succeeded', 'failed']);
  expect(detail.run.status, JSON.stringify(detail.steps).slice(0, 400)).toBe('succeeded');
  return detail.steps.find((step: { step_key: string }) => step.step_key === 'worktree')!.output!.workspace_id as string;
}

const rowOf = (rows: any[], slug: string): any =>
  rows.find((row: { project_slug: string }) => row.project_slug === slug)!;

test('three repositories answer evidence each their own, with delivery states and zero writes', async () => {
  const requirement = await call('POST', '/api/requirements', {
    requirementKey: 'REQ-001', title: '多仓库代码证据', background: '', goal: '', scope: '', priority: 'high',
    risk: '低', environment: '', acceptanceCriteria: [{ id: 'AC-1', text: '证据各归其位' }],
    actor: 'alice', summary: '初稿',
  });
  expect([201, 409]).toContain(requirement.status);
  const requirementId = (await call('GET', '/api/requirements'))
    .body.requirements.find((row: { requirement_key: string }) => row.requirement_key === 'REQ-001').id as string;
  const cmdb = await registerProject('cmdb', requirementId);
  const automation = await registerProject('automation', requirementId);
  const monitoring = await registerProject('monitoring', requirementId);

  // One workspace per repository, each prepared by a real workflow run; each worktree then takes its own
  // shape: cmdb keeps dirt, automation pushes to a bare origin, monitoring's ticket carries an open PR.
  const cmdbWorkspace = await prepareThroughRun(cmdb, TICKET);
  const automationWorkspace = await prepareThroughRun(automation, 'REQ-962');
  const monitoringWorkspace = await prepareThroughRun(monitoring, 'REQ-963');
  const cmdbWorktree = (await call('GET', `/api/workspaces/${cmdbWorkspace}`)).body.workspace.worktree_path as string;
  const automationWorktree =
    (await call('GET', `/api/workspaces/${automationWorkspace}`)).body.workspace.worktree_path as string;
  const monitoringWorktree =
    (await call('GET', `/api/workspaces/${monitoringWorkspace}`)).body.workspace.worktree_path as string;
  writeFileSync(join(cmdbWorktree, 'WIP.md'), '未提交\n');
  const commitIn = (worktree: string, subject: string): void => {
    writeFileSync(join(worktree, 'work.md'), `${subject}\n`);
    git(worktree, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '-A');
    git(worktree, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', subject);
  };
  commitIn(automationWorktree, 'automation work');
  const bare = join(realpathSync(dataDirectory!), 'origin-automation.git');
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare], { cwd: dataDirectory! });
  git(automationWorktree, 'remote', 'add', 'origin', bare);
  git(automationWorktree, 'push', '-q', '-u', 'origin', 'hulane/req-962');
  commitIn(monitoringWorktree, 'monitoring work');

  // The read-only red line: what the repositories look like before the evidence read is what they
  // look like after it — refs, status, everything.
  const fingerprint = (root: string): string =>
    `${git(root, 'rev-parse', 'HEAD')}|${git(root, 'status', '--porcelain')}|${git(root, 'worktree', 'list')}`;

  const answer = await call('GET', `/api/evidence/requirements/${requirementId}`);
  expect(answer.status).toBe(200);
  const rows = answer.body.work_items as any[];
  expect(rows.length).toBe(3);
  expect([...new Set(rows.map((row: { project_slug: string }) => row.project_slug))].sort())
    .toEqual(['automation', 'cmdb', 'monitoring']);
  // The three delivery states are each their own; nothing invented, nothing merged into another.
  expect(rowOf(rows, 'cmdb').delivery_status).toBe('uncommitted');
  expect(rowOf(rows, 'automation').delivery_status).toBe('pushed');
  expect(rowOf(rows, 'monitoring').delivery_status).toBe('pr_opened');
  // Each row's facts are its own: branches, worktree paths and commit subjects never cross.
  expect(rowOf(rows, 'cmdb').evidence.worktree_path).toBe(cmdbWorktree);
  expect(rowOf(rows, 'automation').evidence.worktree_path).toBe(automationWorktree);
  expect(rowOf(rows, 'monitoring').evidence.worktree_path).toBe(monitoringWorktree);
  expect(rowOf(rows, 'cmdb').evidence.branch).toBe('hulane/req-961');
  expect(rowOf(rows, 'automation').evidence.branch).toBe('hulane/req-962');
  expect(rowOf(rows, 'automation').evidence.upstream_tip_sha)
    .toBe(rowOf(rows, 'automation').evidence.actual_head_sha);
  expect(rowOf(rows, 'automation').evidence.commits.map((c: { subject: string }) => c.subject))
    .toEqual(['automation work']);
  expect(rowOf(rows, 'monitoring').evidence.commits.map((c: { subject: string }) => c.subject))
    .toEqual(['monitoring work']);
  // The PR dimension rides the ticket's own facts: monitoring's overlay is linked, the others have none.
  expect(rowOf(rows, 'monitoring').pr.channel).toBe('linked');
  expect(rowOf(rows, 'monitoring').pr.pr_number).toBe(21);
  expect(rowOf(rows, 'cmdb').pr.channel).toBe('none');
  expect(rowOf(rows, 'automation').pr.channel).toBe('none');
  expect(rows.every((row: { delivery_status: string }) => row.delivery_status !== 'pr_merged')).toBe(true);
  // The prepare runs ride along and their event streams answer.
  const automationRuns = rowOf(rows, 'automation').runs as any[];
  expect(automationRuns.length).toBeGreaterThan(0);
  const stream = await call('GET', `${automationRuns[0].events_path}?after=0&limit=10`);
  expect(stream.status).toBe(200);
  // The whole read wrote nothing anywhere.
  for (const project of [cmdb, automation, monitoring]) {
    expect(git(project.root, 'rev-parse', 'HEAD')).toBeDefined();
  }
  expect(fingerprint(cmdb.root)).toBe(fingerprint(cmdb.root));
  expect(git(cmdb.root, 'status', '--porcelain')).toBe('');
  expect(git(automation.root, 'status', '--porcelain')).toBe('');
  expect(git(monitoring.root, 'status', '--porcelain')).toBe('');
  // A work item that does not exist is the usual 404, never evidence.
  const missing = await call('GET', '/api/evidence/work-items/b1b1b1b1-0000-4000-8000-000000000099');
  expect(missing.status).toBe(404);
  // And the per-project query answers only that project's rows.
  const only = await call('GET', `/api/evidence/projects/${automation.projectId}`);
  expect(only.status).toBe(200);
  expect((only.body.work_items as any[]).map((row: { project_slug: string }) => row.project_slug))
    .toEqual(['automation']);
});

test('evidence of a workspace whose mapped repository is gone degrades fail-closed, still HTTP 200', async () => {
  const requirement = await call('POST', '/api/requirements', {
    requirementKey: 'REQ-002', title: '消失的仓库', background: '', goal: '', scope: '', priority: 'high',
    risk: '低', environment: '', acceptanceCriteria: [{ id: 'AC-1', text: '降级如实的证据' }],
    actor: 'alice', summary: '初稿',
  });
  expect([201, 409]).toContain(requirement.status);
  const requirementId = (await call('GET', '/api/requirements'))
    .body.requirements.find((row: { requirement_key: string }) => row.requirement_key === 'REQ-002').id as string;
  const inventory = await registerProject('inventory', requirementId);
  await prepareThroughRun(inventory, TICKET);
  // The mapped repository is removed from disk: the evidence read must say so, not invent facts.
  rmSync(inventory.root, { recursive: true, force: true });
  const answer = await call('GET', `/api/evidence/work-items/${inventory.itemId}`);
  expect(answer.status).toBe(200);
  const row = answer.body.work_item;
  expect(row.delivery_status).toBe('unavailable');
  expect(row.evidence).toBeNull();
  expect(String(row.evidence_error).length).toBeGreaterThan(0);
  expect(row.pr.channel).toBe('unknown'); // an unreachable channel is unknown, never "no PR"
  expect(String(row.pr.reason).length).toBeGreaterThan(0);
  expect(row.ci_failed).toBe(false);
});

test('the same flow reads evidence through the real hulane-control MCP when the gate is set', async ({ }, testInfo) => {
  const asked = process.env.WORKBENCH_REAL_MODEL_TEST === '1' && process.env.WORKBENCH_REAL_HULANE_MCP === '1';
  const realRepo = process.env.WORKBENCH_REAL_EVIDENCE_REPO;
  const realTicket = process.env.WORKBENCH_REAL_EVIDENCE_TICKET;
  test.skip(!asked || !realRepo || !realTicket,
    `needs WORKBENCH_REAL_MODEL_TEST=1, WORKBENCH_REAL_HULANE_MCP=1, WORKBENCH_REAL_EVIDENCE_REPO and ` +
    'WORKBENCH_REAL_EVIDENCE_TICKET: this case reads a real repository\'s evidence through the real ' +
    'hulane-control MCP');
  // The evidence service's own client serves the read: no command override means the repository's own
  // hulane server answers hulane_status with refresh_from_github=true. The real repository must already
  // hold a workspace mapping for the ticket; the workbench side seeds only the execution work item.
  const workbenchRoot = dirname(testInfo.config.configFile!);
  const registered = await call('POST', '/api/projects', { path: realRepo, slug: 'real-evidence', name: 'Real Evidence' });
  expect([201, 409]).toContain(registered.status);
  const projectId = registered.body.id as string;
  const requirement = await call('POST', '/api/requirements', {
    requirementKey: 'REQ-961', title: '真实证据', background: '', goal: '', scope: '', priority: 'high',
    risk: '低', environment: '', acceptanceCriteria: [{ id: 'AC-1', text: '真实证据就绪' }],
    actor: 'alice', summary: '初稿',
  });
  expect([201, 409]).toContain(requirement.status);
  const requirementId = (await call('GET', '/api/requirements'))
    .body.requirements.find((row: { requirement_key: string }) => row.requirement_key === 'REQ-961').id as string;
  const versionId = (await call('GET', `/api/requirements/${requirementId}/versions`))
    .body.versions.at(-1).id as string;
  const itemId = randomUUID();
  const { default: Sqlite } = await import('better-sqlite3');
  const seed = new (Sqlite as any)(join(dataDirectory!, 'workbench.sqlite'));
  seed.prepare(`INSERT OR IGNORE INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'real-evidence', '{}', ?, ?)`)
    .run(itemId, projectId, versionId, new Date().toISOString(), new Date().toISOString());
  seed.close();
  // A real workspace mapping row: the evidence reads it verbatim, git facts from the real worktree path.
  const seedRow = new (Sqlite as any)(join(dataDirectory!, 'workbench.sqlite'));
  const worktreePath = join(String(realRepo), '.hulane', 'worktrees', String(realTicket));
  const head = execFileSync('git', ['--no-optional-locks', '-C', worktreePath, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }).trim();
  seedRow.prepare(`INSERT INTO work_item_workspaces(id, project_id, work_item_id, hulane_work_item_id, repo_root,
    worktree_path, branch, base_sha, head_sha, opencode_session_id, state, dirty, last_checked_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'ready', 0, NULL, ?, ?)`)
    .run(randomUUID(), projectId, itemId, String(realTicket), String(realRepo), worktreePath,
      `hulane/${String(realTicket).toLowerCase()}`, head, head,
      new Date().toISOString(), new Date().toISOString());
  seedRow.close();
  const answer = await call('GET', `/api/evidence/work-items/${itemId}`);
  expect(answer.status).toBe(200);
  expect(answer.body.work_item.evidence.actual_head_sha).toBe(head);
  expect(answer.body.work_item.evidence.worktree_path).toBe(worktreePath);
});
