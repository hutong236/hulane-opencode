import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase, type RequirementContent } from '@hulane/workbench-database';
import { HulaneMcpClient, HulaneToolError } from '@hulane/workbench-hulane-adapter';
import { buildApp } from '../src/app.js';

const FAKE = [process.execPath, new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url).pathname];
const NO_REQ = '99999999-9999-4999-8999-999999999999';
const content: RequirementContent = {
  title: '资产扩容与发布', background: '背景', goal: '目标', scope: '范围', priority: 'high', risk: '低',
  environment: '扩容依赖 MySQL；发布经 Automation',
  acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }],
};

/** The fake hulane server's own store file: what the hulane side really has, tickets included. */
function readFakeStore(): Array<{ id: string }> {
  return JSON.parse(readFileSync(process.env.FAKE_HULANE_STORE!, 'utf8')) as Array<{ id: string }>;
}

/** The same read, but a store the fake never wrote is an empty hulane side, not an error. */
function readFakeStoreOrEmpty(): Array<{ id: string }> {
  try { return readFakeStore(); } catch { return []; }
}

/** A workbench app whose hulane sync drives the fake hulane-control server; env injects its behavior. */
function fixture(env: Record<string, string> = {}) {
  const saved: Array<[string, string | undefined]> = Object.entries(env).map(([key, value]) => [key, process.env[key]]);
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'wb-workitem-api-'));
  // The fake mirrors its own store here, so a test can prove the hulane side got exactly the tickets it should.
  process.env.FAKE_HULANE_STORE = join(temp, 'fake-hulane-store.json');
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  // Both projects get real roots: the sync service spawns the fake server with the repo root as its cwd.
  const cmdbRoot = join(temp, 'cmdb');
  mkdirSync(cmdbRoot, { recursive: true });
  const watchRoot = join(temp, 'monitoring');
  mkdirSync(watchRoot, { recursive: true });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(cmdbRoot) });
  const watch = database.projects.create({ slug: 'monitoring', name: 'Monitoring', repoRoot: realpathSync(watchRoot) });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-701', content, actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const app = buildApp({ database, hulane: { command: FAKE, callTimeoutMs: 5_000 } });
  const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) => {
    const response = await app.inject({
      method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    return { status: response.statusCode, json: <T = any>() => response.json() as T };
  };
  return {
    app, database, cmdb, watch, requirement, versionId, call,
    items: (id: string) => `/api/requirements/${id}/work-items`,
    dispose: async () => {
      await app.close();
      database.close();
      rmSync(temp, { recursive: true, force: true });
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

const createBody = {
  create: {
    title: 'CMDB 扩容接入', type: 'feature', riskLevel: 'medium',
    plannerSummary: '把影响候选拆进 CMDB 仓库',
    acceptanceCriteria: ['构建通过', '验收可见'],
  },
  idempotencyKey: 'wb-sync-cmdb-001',
  actor: 'alice',
};

test('offline creation links the version, stores the mirror, and the idempotency key replays', async (t) => {
  const f = fixture();
  try {
    const items = f.items(f.requirement.id);
    const first = await f.call('POST', items, { ...createBody, projectId: f.cmdb.id });
    assert.equal(first.status, 201);
    const link = first.json();
    assert.equal(link.item.status, 'pending_local');
    assert.equal(link.ref.issue_pending, true);
    assert.equal(link.ref.hulane_work_item_id, 'REQ-101');
    assert.equal(link.item.version_sha256.length, 64);
    // The retry: the same key answers the stored link and the fake never opens a second ticket (no REQ-102).
    // The retry: the same project, the same key — the shape of a double click or a restarted sync.
    const retry = await f.call('POST', items, { ...createBody, projectId: f.cmdb.id });
    assert.equal(retry.status, 201);
    assert.equal(retry.json().item.id, link.item.id);
    assert.equal(retry.json().ref.hulane_work_item_id, 'REQ-101');
    // The hulane side got exactly ONE ticket: the retried create never reached the server again.
    assert.equal(readFakeStore().length, 1);
    // The pending list is where a later online window looks.
    const pending = await f.call('GET', `${items}/pending`);
    assert.deepEqual(pending.json().links.map((row: { ref: { hulane_work_item_id: string } }) => row.ref.hulane_work_item_id),
      ['REQ-101']);
    // The single read carries the events.
    const detail = await f.call('GET', `${items}/${link.item.id}`);
    assert.deepEqual(detail.json().events.map((row: { action: string }) => row.action), ['pending']);
  } finally { await f.dispose(); }
});

test('offline creation carries a delivery policy the hardened control plane accepts', async (t) => {
  const f = fixture();
  try {
    const items = f.items(f.requirement.id);
    // The fake now enforces the control plane's rule: delivery_required=false demands a delivery_reason.
    // The route's default text satisfies it, so the create lands 201 with the reason persisted hulane-side.
    const created = await f.call('POST', items, { ...createBody, projectId: f.cmdb.id });
    assert.equal(created.status, 201);
    assert.equal(created.json().item.status, 'pending_local');
    const stored = readFakeStore() as Array<{ id: string; delivery_reason?: string; issue_pending?: boolean }>;
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.issue_pending, true);
    assert.ok(stored[0]!.delivery_reason && stored[0]!.delivery_reason.trim().length > 0,
      `delivery_reason must be non-empty, got: ${JSON.stringify(stored[0]!.delivery_reason)}`);
    assert.equal(stored[0]!.delivery_reason, '工作台离线建单：无独立发布诉求，按批次随合并后的批量发布出镜像');
    // An explicit deliveryReason overrides the default. Each project gets its own fake process, and each
    // mirrors only its own tickets to the shared store file — so this read sees the watch-side ticket.
    const overridden = await f.call('POST', items, {
      projectId: f.watch.id, idempotencyKey: 'wb-sync-reason-01', actor: 'alice',
      create: { ...createBody.create, deliveryReason: '本单随批量发布出镜像，无独立发布诉求' },
    });
    assert.equal(overridden.status, 201);
    const after = readFakeStore() as Array<{ id: string; delivery_reason?: string }>;
    assert.equal(after.length, 1);
    assert.equal(after[0]!.delivery_reason, '本单随批量发布出镜像，无独立发布诉求');
    // An over-long or blank explicit reason is refused before any external call.
    const tooLong = await f.call('POST', items, {
      projectId: f.cmdb.id, idempotencyKey: 'wb-sync-reason-02', actor: 'alice',
      create: { ...createBody.create, deliveryReason: 'x'.repeat(501) },
    });
    assert.equal(tooLong.status, 400);
    const blank = await f.call('POST', items, {
      projectId: f.cmdb.id, idempotencyKey: 'wb-sync-reason-03', actor: 'alice',
      create: { ...createBody.create, deliveryReason: '   ' },
    });
    assert.equal(blank.status, 400);
    // Exactly the two accepted creates hold links; the refused reasons added none.
    const links = (await f.call('GET', items)).json().links as unknown[];
    assert.equal(links.length, 2);
  } finally { await f.dispose(); }
});

test('a create missing the delivery reason is refused by the control plane with the mirror untouched', async (t) => {
  // The route always sends a reason now; the negative path is the direct tool call the hardened fake
  // mirrors — delivery_required=false without delivery_reason answers isError with the control plane's
  // own wording, and a route-level tool failure maps to 502 with zero mirror or hulane-side changes.
  const f = fixture();
  try {
    const items = f.items(f.requirement.id);
    const direct = new HulaneMcpClient({ command: FAKE, cwd: process.cwd(), callTimeoutMs: 5_000 });
    await direct.start();
    try {
      await assert.rejects(
        () => direct.call('hulane_open_work_item', {
          title: '缺原因的建单', type: 'feature', risk_level: 'low',
          delivery_required: false, skip_allowed: true,
          planner_summary: 's', acceptance_criteria: ['a'],
        }),
        (error: unknown) => error instanceof HulaneToolError && error.tool === 'hulane_open_work_item' &&
          error.message.includes('Non-runtime delivery policy requires delivery_reason'),
      );
    } finally { await direct.stop(); }
    // The store the fake mirrors stayed empty: the refused call created no ticket.
    assert.equal(readFakeStoreOrEmpty().length, 0);
    // And the route's link list is still empty: the mirror has no row either.
    assert.deepEqual((await f.call('GET', items)).json().links, []);
    // A route-level tool failure still maps to 502 with the link untouched (regression for the mapping).
    await f.app.close();
    const broken = fixture({ FAKE_HULANE_FAIL_OPEN: 'Non-runtime delivery policy requires delivery_reason' });
    try {
      const refused = await broken.call('POST', broken.items(broken.requirement.id), {
        projectId: broken.cmdb.id, idempotencyKey: 'wb-sync-noreason-1', actor: 'alice', create: createBody.create,
      });
      assert.equal(refused.status, 502);
      assert.ok(refused.json().error.includes('Non-runtime delivery policy requires delivery_reason'));
      assert.deepEqual((await broken.call('GET', broken.items(broken.requirement.id))).json().links, []);
      assert.equal(readFakeStoreOrEmpty().length, 0, 'the hulane side got no ticket');
    } finally { await broken.dispose(); }
  } finally { await f.dispose(); }
});

test('flush binds the GitHub Issue; a second flush refuses and a failing tool answers 502 untouched', async (t) => {
  const f = fixture();
  try {
    const items = f.items(f.requirement.id);
    const created = await f.call('POST', items, { ...createBody, projectId: f.cmdb.id });
    const link = created.json();
    const flushed = await f.call('POST', `${items}/${link.item.id}/flush`,
      { expectedRevision: link.item.revision, actor: 'alice' });
    assert.equal(flushed.status, 200);
    assert.equal(flushed.json().item.status, 'synced');
    assert.equal(flushed.json().ref.github_issue_number, 401);
    assert.equal(flushed.json().ref.github_issue_url, 'https://github.com/example/repo/issues/401');
    assert.equal(flushed.json().ref.issue_pending, false);
    // The mirror's CAS now carries the external revision the flush left behind.
    assert.equal(flushed.json().ref.external_revision, 2);
    // A second flush has nothing pending: a 409, and the mirror does not move.
    const again = await f.call('POST', `${items}/${link.item.id}/flush`,
      { expectedRevision: flushed.json().item.revision, actor: 'alice' });
    assert.equal(again.status, 409);
    // A failing tool answers 502 with its own message and the stored link is untouched.
    const failing = await f.call('POST', items, {
      projectId: f.watch.id, idempotencyKey: 'wb-sync-watch-001', actor: 'alice',
      create: { title: '监控接入', type: 'feature', riskLevel: 'low', plannerSummary: 's', acceptanceCriteria: ['a'] },
    });
    await f.app.close();
    const broken = fixture({ FAKE_HULANE_FAIL_FLUSH: 'GitHub 不可达（模拟）' });
    try {
      const made = await broken.call('POST', broken.items(broken.requirement.id), {
        projectId: broken.cmdb.id, idempotencyKey: 'wb-sync-fail-001', actor: 'alice', create: createBody.create,
      });
      const attempted = await broken.call('POST',
        `${broken.items(broken.requirement.id)}/${made.json().item.id}/flush`,
        { expectedRevision: made.json().item.revision, actor: 'alice' });
      assert.equal(attempted.status, 502);
      assert.ok(attempted.json().error.includes('GitHub 不可达'));
      assert.equal(attempted.json().tool, 'hulane_flush');
      const unchanged = await broken.call('GET', `${broken.items(broken.requirement.id)}/${made.json().item.id}`);
      assert.equal(unchanged.json().item.status, 'pending_local');
    } finally { await broken.dispose(); }
  } finally { await f.dispose(); }
});

test('verification marks a moved external revision as a conflict; only a person resolves it', async (t) => {
  const f = fixture({ FAKE_HULANE_SEED: 'REQ-55:doing:7' });
  try {
    const items = f.items(f.requirement.id);
    const linked = await f.call('POST', items, {
      projectId: f.cmdb.id, hulaneWorkItemId: 'REQ-55', idempotencyKey: 'wb-sync-seed-001', actor: 'alice',
    });
    assert.equal(linked.status, 201);
    assert.deepEqual([linked.json().item.status, linked.json().ref.external_revision, linked.json().ref.issue_pending],
      ['synced', 7, false]);
    // A pending (offline-only) link verifies without touching GitHub: the local read is the truth there.
    const offline = await f.call('POST', items, {
      projectId: f.watch.id, idempotencyKey: 'wb-sync-seed-pending', actor: 'alice',
      create: { title: '监控接入', type: 'feature', riskLevel: 'low', plannerSummary: 's', acceptanceCriteria: ['a'] },
    });
    const pendingCheck = await f.call('POST', `${items}/${offline.json().item.id}/verify`,
      { expectedRevision: offline.json().item.revision, actor: 'alice' });
    assert.equal(pendingCheck.json().item.status, 'pending_local');
    // A flushed link verifies against GitHub, and the read moves the external truth (the fake advances it):
    // the very first verify therefore lands as a conflict — 200, the mirror says what it saw, no faked success.
    const moved = await f.call('POST', `${items}/${linked.json().item.id}/verify`,
      { expectedRevision: linked.json().item.revision, actor: 'alice' });
    assert.equal(moved.status, 200);
    assert.equal(moved.json().item.status, 'conflict');
    assert.equal(moved.json().ref.external_revision, 8);
    assert.equal(moved.json().ref.external_status, 'review');
    // Resolving needs the row's current revision; a stale one is a 409 and the conflict stays.
    const stale = await f.call('POST', `${items}/${linked.json().item.id}/resolve`,
      { expectedRevision: linked.json().item.revision, actor: 'alice' });
    assert.equal(stale.status, 409);
    const resolved = await f.call('POST', `${items}/${linked.json().item.id}/resolve`,
      { expectedRevision: moved.json().item.revision, actor: 'alice' });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.json().item.status, 'synced');
    // The next verify moves the truth again: a conflict is re-detected every time, never smoothed over.
    const again = await f.call('POST', `${items}/${linked.json().item.id}/verify`,
      { expectedRevision: resolved.json().item.revision, actor: 'alice' });
    assert.equal(again.json().item.status, 'conflict');
    // The audit tells the whole story.
    const detail = await f.call('GET', `${items}/${linked.json().item.id}`);
    assert.deepEqual(detail.json().events.map((row: { action: string }) => row.action),
      ['linked', 'conflict', 'conflict_resolved', 'conflict']);
  } finally { await f.dispose(); }
});

test('linking a missing ticket answers 502, and scoping keeps foreign requirements out', async (t) => {
  const f = fixture();
  try {
    const items = f.items(f.requirement.id);
    // REQ-99 does not exist in the fake's store: the tool says so, the route answers 502 with the tool's message.
    const missing = await f.call('POST', items, {
      projectId: f.cmdb.id, hulaneWorkItemId: 'REQ-99', idempotencyKey: 'wb-sync-missing-01', actor: 'alice',
    });
    assert.equal(missing.status, 502);
    assert.ok(missing.json().error.includes('REQ-99'));
    // A valid link is invisible under another requirement.
    const made = await f.call('POST', items, { ...createBody, projectId: f.cmdb.id });
    const other = f.database.requirements.create({
      requirementKey: 'REQ-702', content: { ...content, title: '别的需求' }, actor: 'alice', summary: '初稿',
    });
    const smuggled = await f.call('GET', `${f.items(other.id)}/${made.json().item.id}`);
    assert.equal(smuggled.status, 404);
    // Removal answers 204 and the audit cascade leaves the row gone.
    const removed = await f.call('DELETE', `${items}/${made.json().item.id}?actor=alice`);
    assert.equal(removed.status, 204);
    const gone = await f.call('GET', `${items}/${made.json().item.id}`);
    assert.equal(gone.status, 404);
    // A requirement with no links lists empty; an unknown requirement answers 404.
    assert.deepEqual((await f.call('GET', f.items(other.id))).json().links, []);
    assert.equal((await f.call('GET', `${f.items(NO_REQ)}`)).status, 404);
  } finally { await f.dispose(); }
});
