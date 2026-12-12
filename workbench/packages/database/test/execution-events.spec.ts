import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import {
  BASE_MIGRATIONS, ExecutionEventRepository, WorkbenchDatabase, applyMigrations,
} from '../src/index.ts';

const NOW = '2026-12-03T00:00:00.000Z';
const CONTENT = {
  title: '资产扩容', background: '', goal: '', scope: '', priority: 'high', risk: '低',
  environment: '扩容依赖 MySQL', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
};

/**
 * One isolated database per case, with the real parents a stream needs: a project, one enqueued job (a job
 * stream belongs to it) and one started run of one definition (a run stream belongs to that).
 */
function fresh(prefix: string): {
  database: WorkbenchDatabase;
  jobId: string;
  runId: string;
  dispose: () => void;
} {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  const job = database.jobs.enqueue({
    kind: 'workbench.echo', projectId: cmdb.id, idempotencyKey: 'exec-events-job-01',
  });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-911', content: CONTENT, actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'exec-events-item', '{}', ?, ?)
  `).run(crypto.randomUUID(), cmdb.id, versionId, NOW, NOW);
  const itemId = (database.connection.prepare(
    'SELECT id FROM work_items ORDER BY rowid DESC LIMIT 1').get() as { id: string }).id;
  const definition = database.workflows.createDefinition('hulane-dev', { steps: [{ key: 'intake', kind: 'intake' }] });
  const run = database.workflows.createRun(definition.definition.id, itemId);
  return {
    database, jobId: job.job.id, runId: run.run.id,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('a job stream numbers its events strictly, and a run stream numbers its own', () => {
  const f = fresh('wb-exec-events-');
  try {
    const events = f.database.executionEvents;
    const first = events.appendJobEvent({ jobId: f.jobId, projectId: f.database.projects.list()[0]!.id, source: 'worker', type: 'job_claimed', payload: { attempt: 1 } });
    assert.deepEqual(
      [first.seq, first.source, first.event_type, first.job_id, first.run_id, first.payload.attempt],
      [1, 'worker', 'job_claimed', f.jobId, null, 1],
    );
    assert.equal(events.lastSeqOfJob(f.jobId), 1);
    const seqs = [first.seq];
    for (let index = 0; index < 9; index++) {
      seqs.push(events.appendJobEvent({
        jobId: f.jobId, source: 'opencode', type: 'tool_call',
        payload: { name: 'Read', status: 'completed' },
      }).seq);
    }
    assert.deepEqual(seqs, Array.from({ length: 10 }, (_, index) => index + 1), 'the job stream is gapless');
    // Another job's stream starts at 1; a run's stream is independent of both.
    const other = f.database.jobs.enqueue({
      kind: 'workbench.echo', projectId: f.database.projects.list()[0]!.id, idempotencyKey: 'exec-events-job-02',
    });
    assert.equal(events.appendJobEvent({ jobId: other.job.id, source: 'worker', type: 'job_claimed', payload: {} }).seq, 1);
    assert.equal(events.lastSeqOfRun(f.runId), 1, 'createRun opened the run stream with run_created');
    // The run stream continues where createRun left it; pages read ascending, after the cursor.
    assert.equal(events.appendRunEvent({ runId: f.runId, source: 'engine', type: 'step_started', payload: { key: 'intake' } }).seq, 2);
    assert.equal(events.appendRunEvent({ runId: f.runId, stepId: null, source: 'engine', type: 'step_succeeded', payload: {} }).seq, 3);
    assert.deepEqual(events.eventsOfRun(f.runId, 1).map(row => row.seq), [2, 3]);
    assert.deepEqual(events.eventsOfJob(f.jobId, 8, 2).map(row => row.seq), [9, 10]);
    assert.equal(events.countOfJob(f.jobId), 10);
    assert.equal(events.countOfRun(f.runId), 3);
    // Invalid input is refused before anything is written.
    assert.throws(() => events.appendJobEvent({ jobId: f.jobId, source: '', type: 't', payload: {} }), /1–100/);
    assert.throws(() => events.appendJobEvent({ jobId: f.jobId, source: 'x'.repeat(101), type: 't', payload: {} }), /1–100/);
    assert.throws(() => events.appendRunEvent({ runId: f.runId, source: 'worker', type: '', payload: {} }), /1–100/);
    assert.throws(() => events.appendJobEvent({
      jobId: f.jobId, source: 'worker', type: 't', payload: [1] as unknown as Record<string, unknown>,
    }), /JSON object/);
  } finally { f.dispose(); }
});

test('two independent connections appending to one stream never share a seq', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-events-concurrent-'));
  // Two WorkbenchDatabase instances stand for the API process and the Worker process: separate SQLite
  // connections on the same file, as in production.
  const one = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const two = new WorkbenchDatabase({ dataDirectory: join(dir, 'data'), busyTimeoutMs: 5_000 });
  try {
    const cmdb = one.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
    const job = one.jobs.enqueue({ kind: 'workbench.echo', projectId: cmdb.id, idempotencyKey: 'concurrent-job-01' });
    const write = (database: WorkbenchDatabase, source: string): number => database.executionEvents.appendJobEvent({
      jobId: job.job.id, source, type: 'tick', payload: { from: source },
    }).seq;
    // The appends alternate between the connections; the immediate transactions serialize them.
    const seqs: number[] = [];
    for (let index = 0; index < 20; index++) {
      seqs.push(write(index % 2 === 0 ? one : two, index % 2 === 0 ? 'api' : 'worker'));
    }
    assert.deepEqual(seqs, Array.from({ length: 20 }, (_, index) => index + 1),
      'the two connections share one gapless sequence');
    assert.equal(one.executionEvents.lastSeqOfJob(job.job.id), 20);
    assert.deepEqual(one.executionEvents.eventsOfJob(job.job.id, 18).map(row => row.seq), [19, 20]);
  } finally { one.close(); two.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the table refuses an event without a stream, a duplicate stream seq, and a non-JSON payload', () => {
  const f = fresh('wb-events-checks-');
  try {
    const db = f.database.connection;
    const id = () => crypto.randomUUID();
    // Nothing here has a stream: the CHECK is what refuses the row.
    assert.throws(() => db.prepare(`
      INSERT INTO execution_events(id, run_id, step_id, project_id, seq, source, event_type, payload_json, occurred_at)
      VALUES (?, NULL, NULL, NULL, 1, 'engine', 't', '{}', ?)
    `).run(id(), NOW), /CHECK constraint failed/, 'no run and no job is no event');
    assert.throws(() => db.prepare(`
      INSERT INTO execution_events(id, job_id, step_id, project_id, seq, source, event_type, payload_json, occurred_at)
      VALUES (?, ?, NULL, NULL, 1, 'worker', 't', 'not json', ?)
    `).run(id(), f.jobId, NOW), /CHECK constraint failed/, 'a payload is JSON or nothing');
    assert.throws(() => db.prepare(`
      INSERT INTO execution_events(id, run_id, step_id, project_id, seq, source, event_type, payload_json, occurred_at)
      VALUES (?, ?, ?, NULL, 99, 'engine', 't', '{}', ?)
    `).run(id(), f.runId, 'e0e0e0e0-0000-4000-8000-000000000099', NOW), /FOREIGN KEY constraint failed/,
      'a step that does not exist is refused');
    // The partial unique index: two head events of one job stream cannot share a seq.
    const jobEvent = (seq: number): unknown => db.prepare(`
      INSERT INTO execution_events(id, job_id, step_id, project_id, seq, source, event_type, payload_json, occurred_at)
      VALUES (?, ?, NULL, NULL, ?, 'worker', 't', '{}', ?)
    `).run(id(), f.jobId, seq, NOW);
    jobEvent(1);
    assert.throws(() => jobEvent(1), /UNIQUE constraint failed.*job_id/);
  } finally { f.dispose(); }
});

test('the repository redacts every payload before it reaches the table', () => {
  const f = fresh('wb-events-redact-');
  try {
    const events = new ExecutionEventRepository(f.database.connection, {
      redaction: { knownSecrets: ['s3cret-value'] },
    });
    const stored = events.appendJobEvent({
      jobId: f.jobId, source: 'opencode', type: 'tool_call',
      payload: { input: { password: 'hunter2', keep: 1 }, note: 's3cret-value' },
    });
    assert.deepEqual(stored.payload, { input: { password: '[redacted]', keep: 1 }, note: '[password]' });
    const raw = f.database.connection.prepare('SELECT payload_json FROM execution_events WHERE id = ?')
      .get(stored.id) as { payload_json: string };
    assert.ok(!raw.payload_json.includes('hunter2'), 'the raw row holds no credential');
    assert.ok(!raw.payload_json.includes('s3cret-value'), 'the raw row holds no known secret');
  } finally { f.dispose(); }
});

test('a per-append knownSecrets list redacts the secret the caller holds, and only the whole value', () => {
  const f = fresh('wb-events-percall-');
  try {
    const secret = 'managed-server-password-4c7e';
    const stored = f.database.executionEvents.appendJobEvent({
      jobId: f.jobId, source: 'opencode', type: 'tool_call',
      payload: {
        input: { file: 'src/a.ts', note: secret },
        output: secret,
        answer: `前缀 ${secret} 后缀`,
        keep: 1,
      },
      knownSecrets: [secret],
    });
    assert.deepEqual(stored.payload, {
      input: { file: 'src/a.ts', note: '[password]' },
      output: '[password]',
      answer: `前缀 ${secret} 后缀`,
      keep: 1,
    });
    const raw = f.database.connection.prepare('SELECT payload_json FROM execution_events WHERE id = ?')
      .get(stored.id) as { payload_json: string };
    assert.ok(raw.payload_json.includes('前缀'), 'the payload is the redacted one');
    assert.ok(!raw.payload_json.includes(`"${secret}"`), 'the raw row holds no whole-value secret');
    // The same payload without the caller's list keeps the secret: the per-append list is what caught it.
    const unguarded = f.database.executionEvents.appendJobEvent({
      jobId: f.jobId, source: 'opencode', type: 'tool_call', payload: { output: secret },
    });
    assert.deepEqual(unguarded.payload, { output: secret });
  } finally { f.dispose(); }
});

test("the engine's appendEvent passes the same redaction layer before a byte reaches the table", () => {
  const f = fresh('wb-events-engine-redact-');
  try {
    // The engine's events carry no credential today, so the layer is a no-op on them — and a denied key that
    // ever shows up is stopped right here, on the engine/human write path itself.
    const seq = f.database.workflows.appendEvent(f.runId, null, 'engine', 'step_started',
      { key: 'intake', password: 'hunter3', nested: { api_token: 'tk' }, plain: 'kept text' }, NOW);
    const row = f.database.connection.prepare(
      'SELECT payload_json FROM execution_events WHERE run_id = ? AND seq = ?').get(f.runId, seq) as
      { payload_json: string };
    assert.deepEqual(JSON.parse(row.payload_json), {
      key: 'intake', password: '[redacted]', nested: { api_token: '[redacted]' }, plain: 'kept text',
    });
    assert.ok(!row.payload_json.includes('hunter3') && !row.payload_json.includes('tk'),
      'the raw row holds no credential');
  } finally { f.dispose(); }
});

test('a version-11 database gains the event streams on the next start: its events keep their rows, ids and seqs, and the run project lands in project_id', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-events-upgrade-'));
  const file = join(dir, 'workbench.sqlite');
  // A database as the release before WB-014 left it: eleven migrations, one project with a queued job, and one
  // run with its engine events.
  const old = new Sqlite(file);
  let jobId: string;
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 11));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 11);
    const columns = (old.prepare('PRAGMA table_info(execution_events)').all() as Array<{ name: string }>)
      .map(column => column.name);
    assert.ok(!columns.includes('job_id'), 'the old table has no job stream yet');
    const insertProject = old.prepare(
      'INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)');
    insertProject.run('e0e0e0e0-0000-4000-8000-000000000001', 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
    jobId = crypto.randomUUID();
    old.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, payload_json, created_at, updated_at)
      VALUES (?, 'workbench.echo', 'e0e0e0e0-0000-4000-8000-000000000001', 'upgrade-job-0001', '{}', ?, ?)
    `).run(jobId, NOW, NOW);
    old.prepare(`INSERT INTO requirements(id,requirement_key,title,created_at,updated_at) VALUES (?,?,?,?,?)`)
      .run('e0e0e0e0-0000-4000-8000-000000000002', 'REQ-902', '巡检', NOW, NOW);
    old.prepare(`INSERT INTO requirement_versions(id,requirement_id,version,content_json,content_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run('e0e0e0e0-0000-4000-8000-000000000003', 'e0e0e0e0-0000-4000-8000-000000000002', 1,
        JSON.stringify({ title: '巡检' }), 'd'.repeat(64), NOW);
    old.prepare(`INSERT INTO work_items(id,project_id,requirement_version_id,external_key,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run('e0e0e0e0-0000-4000-8000-000000000004', 'e0e0e0e0-0000-4000-8000-000000000001',
        'e0e0e0e0-0000-4000-8000-000000000003', 'req-902', NOW, NOW);
    old.prepare(`INSERT INTO workflow_definitions(id,name,version,schema_json,schema_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run('e0e0e0e0-0000-4000-8000-000000000005', 'hulane-dev', 1, '{"steps":[]}',
        'c'.repeat(64), NOW);
    old.prepare(`INSERT INTO workflow_runs(id,definition_id,work_item_id,status,created_at) VALUES (?,?,?,?,?)`)
      .run('e0e0e0e0-0000-4000-8000-000000000006', 'e0e0e0e0-0000-4000-8000-000000000005',
        'e0e0e0e0-0000-4000-8000-000000000004', 'running', NOW);
    const seed = old.prepare(`
      INSERT INTO execution_events(id, run_id, step_id, seq, source, event_type, payload_json, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `) as Sqlite.Statement;
    seed.run('e0e0e0e0-0000-4000-8000-000000000021', 'e0e0e0e0-0000-4000-8000-000000000006', null,
      1, 'engine', 'run_created', '{"steps":1}', NOW);
    seed.run('e0e0e0e0-0000-4000-8000-000000000022', 'e0e0e0e0-0000-4000-8000-000000000006', null,
      2, 'engine', 'step_started', '{"key":"intake"}', NOW);
  } finally { old.close(); }
  // The next start of the Workbench: migration 12 rebuilds the table under the same name, rows intact.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    // Migrations 13–15 (the approval center, the cross-project DAG, the workspace mapping) ride along on the
    // same start; the stream rebuild is unchanged.
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 23); // REQ-49
    const columns = (database.connection.prepare('PRAGMA table_info(execution_events)').all() as Array<{ name: string }>)
      .map(column => column.name);
    for (const column of ['job_id', 'project_id']) assert.ok(columns.includes(column), column);
    // Every seeded row survives with its identity; the run's project is backfilled through its work item.
    const rows = database.connection.prepare(
      'SELECT * FROM execution_events ORDER BY seq ASC').all() as Array<Record<string, unknown>>;
    assert.deepEqual(rows.map(row => [row.id, row.seq, row.source, row.event_type, row.project_id]), [
      ['e0e0e0e0-0000-4000-8000-000000000021', 1, 'engine', 'run_created', 'e0e0e0e0-0000-4000-8000-000000000001'],
      ['e0e0e0e0-0000-4000-8000-000000000022', 2, 'engine', 'step_started', 'e0e0e0e0-0000-4000-8000-000000000001'],
    ]);
    // The rebuilt run stream continues where it stopped, and the queued job's stream opens at 1 beside it.
    const events = database.executionEvents;
    assert.equal(events.lastSeqOfRun('e0e0e0e0-0000-4000-8000-000000000006'), 2);
    assert.equal(database.workflows.appendEvent(
      'e0e0e0e0-0000-4000-8000-000000000006', null, 'engine', 'step_succeeded', {}, NOW), 3);
    const job = events.appendJobEvent({
      jobId, projectId: 'e0e0e0e0-0000-4000-8000-000000000001', source: 'worker', type: 'job_claimed', payload: {},
    });
    assert.equal(job.seq, 1);
    assert.equal(job.project_id, 'e0e0e0e0-0000-4000-8000-000000000001');
    // The checksum the migration published is what the history table keeps; a rerun changes nothing.
    const history = database.connection.prepare(
      'SELECT version, name, sha256 FROM schema_migrations WHERE version = 12').get() as
      { version: number; name: string; sha256: string };
    assert.equal(history.sha256, createHash('sha256').update(BASE_MIGRATIONS[11].sql).digest('hex'));
    assert.equal(applyMigrations(database.connection), BASE_MIGRATIONS.length);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});
