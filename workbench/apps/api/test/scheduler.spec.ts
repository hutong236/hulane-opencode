import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';

const NOW = '2026-12-05T00:00:00.000Z';

/**
 * Two registered projects with queued execution work items — the rows the scheduler route reads. Seeded directly,
 * exactly as the DAG and workspace API tests do.
 */
function fixture(prefix: string) {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database });
  const projects: Record<string, string> = {};
  for (const [slug, name] of [['cmdb', 'CMDB'], ['monitoring', 'Monitoring']] as const) {
    projects[slug] = database.projects.create({ slug, name, repoRoot: `/tmp/${prefix}${slug}` }).id;
  }
  const requirement = database.requirements.create({
    requirementKey: 'REQ-919',
    content: {
      title: '并发调度', background: '背景', goal: '目标', scope: '范围',
      acceptanceCriteria: [{ id: 'AC-1', text: '并发可控' }], priority: 'high', risk: '低',
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;

  const seedItem = (key: string, projectId: string, priority = 50): string => {
    const id = randomUUID();
    database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, payload_json,
        revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, 1, ?, ?)
    `).run(id, projectId, versionId, `subtask-${key}`, JSON.stringify({ title: `工作项 ${key}`, priority }),
      NOW, NOW);
    return id;
  };
  const seedEdge = (workItemId: string, dependsOnId: string): void => {
    database.connection.prepare(
      'INSERT INTO work_item_dependencies(work_item_id, depends_on_id, created_at) VALUES (?, ?, ?)',
    ).run(workItemId, dependsOnId, NOW);
  };
  const seedRunningJob = (projectId: string, workItemId: string): string => {
    const definitionId = randomUUID();
    database.connection.prepare(`
      INSERT INTO workflow_definitions(id, name, version, schema_json, schema_sha256, created_at)
      VALUES (?, 'scheduler-api-test', 1, '{"steps":[]}', ?, ?)
    `).run(definitionId, 'a'.repeat(64), NOW);
    const runId = randomUUID();
    database.connection.prepare(`
      INSERT INTO workflow_runs(id, definition_id, work_item_id, status, created_at)
      VALUES (?, ?, ?, 'running', ?)
    `).run(runId, definitionId, workItemId, NOW);
    const jobId = randomUUID();
    database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, workflow_run_id, idempotency_key, state, payload_json,
        created_at, updated_at, lease_owner, lease_expires_at)
      VALUES (?, 'opencode.run', ?, ?, ?, 'running', '{}', ?, ?, 'worker-1', ?)
    `).run(jobId, projectId, runId, `scheduler-api-${jobId}`.slice(0, 60), NOW, NOW,
      '2026-12-05T01:00:00.000Z');
    return jobId;
  };
  return {
    app, database, projects, seedItem, seedEdge, seedRunningJob,
    call: async (url: string) => {
      const response = await app.inject({ method: 'GET', url });
      return {
        status: response.statusCode,
        body: response.body,
        json: <T = any>() => response.json() as T,
      };
    },
    dispose: async () => { await app.close(); database.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

interface PlanBody {
  generated_at: string;
  quota: { max_running: number; running: number; available: number };
  ready: string[];
  items: Array<{ id: string; state: string; blocked_reasons: string[] }>;
  project_locks: Array<{ project_id: string; currently_held: boolean; running_job_ids: string[] }>;
  decisions: Array<{ work_item_id: string; decision: string; reason: string }>;
}

test('an empty workbench serves an empty plan with the default quota', async () => {
  const f = fixture('wb-sched-api-empty-');
  try {
    const response = await f.call('/api/scheduler/queue');
    assert.equal(response.status, 200);
    const body = response.json<PlanBody>();
    assert.deepEqual([body.ready, body.items, body.decisions], [[], [], []]);
    assert.deepEqual(body.quota, { max_running: 4, running: 0, available: 4 });
    assert.match(body.generated_at, /^\d{4}-\d{2}-\d{2}T/);
  } finally { await f.dispose(); }
});

test('the route serves dependency-gated ready work in dispatch order and leaks no local path', async () => {
  const f = fixture('wb-sched-api-plan-');
  try {
    const first = f.seedItem('a', f.projects.cmdb);
    const second = f.seedItem('b', f.projects.monitoring);
    f.seedEdge(first, second);
    const response = await f.call('/api/scheduler/queue');
    assert.equal(response.status, 200);
    const body = response.json<PlanBody>();
    assert.deepEqual(body.ready, [second]);
    assert.deepEqual(body.items.map(item => [item.id, item.state, item.blocked_reasons]),
      [[first, 'blocked', ['dependency_pending']], [second, 'runnable', []]]);
    assert.deepEqual(body.decisions.map(decision => [decision.work_item_id, decision.decision, decision.reason]),
      [[first, 'defer', 'dependency_pending'], [second, 'dispatch', 'dispatch']]);
    assert.equal(response.body.includes('repoRoot'), false);
    assert.equal(response.body.includes('worktree'), false);
    assert.equal(response.body.includes('/tmp/'), false);
  } finally { await f.dispose(); }
});

test('the route accepts a bounded quota and refuses invalid values', async () => {
  const f = fixture('wb-sched-api-quota-');
  try {
    const first = f.seedItem('a', f.projects.cmdb);
    const second = f.seedItem('b', f.projects.monitoring);
    const tightened = await f.call('/api/scheduler/queue?maxRunning=1');
    assert.equal(tightened.status, 200);
    const body = tightened.json<PlanBody>();
    assert.deepEqual(body.quota, { max_running: 1, running: 0, available: 1 });
    assert.deepEqual(body.ready, [first]);
    const byId = new Map(body.items.map(item => [item.id, item]));
    assert.deepEqual(byId.get(second)!.blocked_reasons, ['global_quota']);

    for (const value of ['0', '33', '1.5', 'abc', '']) {
      const refused = await f.call(`/api/scheduler/queue?maxRunning=${value}`);
      assert.equal(refused.status, 400, value);
      assert.match(refused.json<{ error: string }>().error, /maxRunning is between 1 and 32/);
    }
  } finally { await f.dispose(); }
});

test('a running job holds its project and its slot in the served plan', async () => {
  const f = fixture('wb-sched-api-running-');
  try {
    const runningItem = f.seedItem('running', f.projects.cmdb);
    const waitingItem = f.seedItem('waiting', f.projects.cmdb);
    const otherItem = f.seedItem('other', f.projects.monitoring);
    const jobId = f.seedRunningJob(f.projects.cmdb, runningItem);
    const response = await f.call('/api/scheduler/queue?maxRunning=2');
    assert.equal(response.status, 200);
    const body = response.json<PlanBody>();
    assert.deepEqual(body.quota, { max_running: 2, running: 1, available: 1 });
    assert.deepEqual(body.ready, [otherItem]);
    const byId = new Map(body.items.map(item => [item.id, item]));
    assert.equal(byId.get(runningItem)!.state, 'running');
    assert.deepEqual(byId.get(waitingItem)!.blocked_reasons, ['project_write_lock']);
    const hold = body.project_locks.find(lock => lock.project_id === f.projects.cmdb)!;
    assert.deepEqual([hold.currently_held, hold.running_job_ids], [true, [jobId]]);
  } finally { await f.dispose(); }
});
