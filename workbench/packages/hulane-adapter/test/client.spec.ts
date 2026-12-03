import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { defaultCommand, HulaneMcpClient, HulaneToolError } from '../src/client.ts';

const FAKE = [process.execPath, new URL('./fake-hulane.mjs', import.meta.url).pathname];

/** A started client over the fake server; `env` injects FAKE_HULANE_* behavior for the case. */
async function withClient(env: Record<string, string>, run: (client: HulaneMcpClient) => Promise<void>): Promise<void> {
  const saved: Array<[string, string | undefined]> = Object.entries(env).map(([key, value]) => [key, process.env[key]]);
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-hulane-adapter-'));
  const client = new HulaneMcpClient({ command: FAKE, cwd: dir, startTimeoutMs: 10_000, callTimeoutMs: 5_000 });
  try {
    await client.start();
    await run(client);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await client.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

const openArgs = {
  title: 'CMDB 扩容接入',
  type: 'feature',
  risk_level: 'medium',
  delivery_required: false,
  delivery_reason: '无独立发布诉求，按批次随合并后的批量发布出镜像',
  skip_allowed: true,
  planner_summary: '把影响候选拆进 CMDB 仓库',
  acceptance_criteria: ['构建通过', '验收可见'],
};

test('the default command resolves the repository checkout server from src and dist alike', () => {
  const saved = process.env.WORKBENCH_HULANE_COMMAND;
  delete process.env.WORKBENCH_HULANE_COMMAND;
  try {
    const command = defaultCommand();
    assert.equal(command[0], process.execPath);
    const script = command[1]!;
    assert.ok(existsSync(script), `default hulane server missing: ${script}`);
    assert.ok(script.endsWith(join('hulane', 'mcp', 'server.mjs')));
    // This test file sits at the same package depth as src/ and dist/: four levels up is the repository root.
    const fromTest = fileURLToPath(new URL('../../../../hulane/mcp/server.mjs', import.meta.url));
    assert.equal(script, fromTest, 'the default is the repository root hulane/mcp/server.mjs');
    // Recompute from both module bases — src/client.ts and dist/client.js resolve the same file.
    const packageRoot = fileURLToPath(new URL('../', import.meta.url));
    const bases = ['src/client.ts', 'dist/client.js'].map(entry =>
      fileURLToPath(new URL('../../../../hulane/mcp/server.mjs', pathToFileURL(join(packageRoot, entry)))));
    assert.deepEqual(bases, [script, script]);
  } finally {
    if (saved === undefined) delete process.env.WORKBENCH_HULANE_COMMAND;
    else process.env.WORKBENCH_HULANE_COMMAND = saved;
  }
});

test('the handshake completes and open_work_item returns the created item', async () => {
  await withClient({ FAKE_HULANE_NEXT_ID: 'REQ-77' }, async (client) => {
    const result = await client.call<Record<string, any>>('hulane_open_work_item', openArgs);
    assert.equal(result.isError, false);
    assert.equal(result.structured.issue_pending, true);
    assert.equal(result.structured.item.id, 'REQ-77');
    assert.equal(result.structured.item.revision, 1);
    assert.ok(result.text.includes('REQ-77'));
  });
});

test('flush binds the GitHub Issue and moves the revision; a second flush is refused', async () => {
  await withClient({}, async (client) => {
    const opened = await client.call<Record<string, any>>('hulane_open_work_item', openArgs);
    const id = opened.structured.item.id;
    const flushed = await client.call<Record<string, any>>('hulane_flush',
      { id, actor: 'orchestrator', evidence: '联调在线窗口' });
    assert.equal(flushed.structured.issue_number, 401);
    assert.equal(flushed.structured.issue_url, 'https://github.com/example/repo/issues/401');
    assert.equal(flushed.structured.item.issue_pending, false);
    assert.equal(flushed.structured.item.revision, 2);
    await assert.rejects(
      () => client.call('hulane_flush', { id, actor: 'orchestrator', evidence: '再来一次' }),
      (error: unknown) => error instanceof HulaneToolError && error.tool === 'hulane_flush' &&
        /already bound/.test(error.message),
    );
  });
});

test('status reads the item and refresh_from_github moves the external truth', async () => {
  await withClient({}, async (client) => {
    const opened = await client.call<Record<string, any>>('hulane_open_work_item', openArgs);
    const id = opened.structured.item.id;
    const before = await client.call<Record<string, any>>('hulane_status', { id });
    assert.equal(before.structured.item.revision, 1);
    const refreshed = await client.call<Record<string, any>>('hulane_status', { id, refresh_from_github: true });
    assert.equal(refreshed.structured.item.revision, 2);
    assert.equal(refreshed.structured.item.status, 'review');
  });
});

test('a tool failure arrives as isError and throws with the tool message', async () => {
  await withClient({ FAKE_HULANE_FAIL_FLUSH: 'GitHub 不可达（模拟）' }, async (client) => {
    const opened = await client.call<Record<string, any>>('hulane_open_work_item', openArgs);
    await assert.rejects(
      () => client.call('hulane_flush', { id: opened.structured.item.id, actor: 'orchestrator', evidence: 'e' }),
      (error: unknown) => error instanceof HulaneToolError && error.tool === 'hulane_flush' &&
        error.message.includes('GitHub 不可达'),
    );
  });
});

test('a hanging tool times out with a readable error', async () => {
  await withClient({ FAKE_HULANE_HANG_TOOL: 'hulane_flush' }, async (client) => {
    const opened = await client.call<Record<string, any>>('hulane_open_work_item', openArgs);
    await assert.rejects(
      () => client.call('hulane_flush', { id: opened.structured.item.id, actor: 'orchestrator', evidence: 'e' }),
      /did not answer within/,
    );
    // The client is still usable for another call after the timeout.
    const again = await client.call<Record<string, any>>('hulane_status', { id: opened.structured.item.id });
    assert.equal(again.structured.item.id, opened.structured.item.id);
  });
});

test('an unknown tool is a protocol error, not a crash', async () => {
  await withClient({}, async (client) => {
    const opened = await client.call<Record<string, any>>('hulane_open_work_item', openArgs);
    await assert.rejects(
      () => client.call('hulane_nonexistent', {}),
      (error: unknown) => error instanceof HulaneToolError && /Unknown tool/.test(error.message),
    );
    // The client is still usable after the protocol error.
    const still = await client.call<Record<string, any>>('hulane_status', { id: opened.structured.item.id });
    assert.equal(still.structured.item.id, opened.structured.item.id);
  });
});

test('hulane_transition verifies the human approval and applies approve_requirement (REQ-7 surface)', async () => {
  await withClient({}, async (client) => {
    const opened = await client.call<Record<string, any>>('hulane_open_work_item', openArgs);
    const id = opened.structured.item.id;
    await client.call('hulane_flush', { id, actor: 'orchestrator', evidence: '联调在线窗口' });
    const transitioned = await client.call<Record<string, any>>('hulane_transition', {
      id, event: 'approve_requirement', actor: 'human:hutong236', evidence: 'workbench 审批中心决策',
    });
    assert.equal(transitioned.structured.verified, true);
    assert.equal(transitioned.structured.actor, 'hutong236');
    assert.equal(transitioned.structured.event, 'approve_requirement');
    assert.match(transitioned.structured.proof, /^HULANE_APPROVAL approve_requirement REQ-\d+ revision=2$/);
    assert.equal(transitioned.structured.item.status, 'ready');
    assert.equal(transitioned.structured.item.revision, 3);
  });
});

test('hulane_transition refuses the approval comment failure modes with the real hulane wording', async () => {
  await withClient({}, async (client) => {
    const opened = await client.call<Record<string, any>>('hulane_open_work_item', openArgs);
    const id = opened.structured.item.id;
    await client.call('hulane_flush', { id, actor: 'orchestrator', evidence: '联调在线窗口' });
    // The comment author's login does not match: hulane answers no-current-comment with the expected proof.
    await withClient({ FAKE_HULANE_APPROVAL_LOGIN: 'someone-else' }, async (mismatched) => {
      // A fresh client over the same fake env: its store is empty, so the item is re-created and flushed.
      const reOpened = await mismatched.call<Record<string, any>>('hulane_open_work_item', openArgs);
      const reId = reOpened.structured.item.id;
      await mismatched.call('hulane_flush', { id: reId, actor: 'orchestrator', evidence: '联调在线窗口' });
      await assert.rejects(
        () => mismatched.call('hulane_transition', {
          id: reId, event: 'approve_requirement', actor: 'human:hutong236', evidence: 'e',
        }),
        (error: unknown) => error instanceof HulaneToolError &&
          /No current-revision GitHub human approval comment found: HULANE_APPROVAL approve_requirement/.test(error.message),
      );
    });
  });
});

test('hulane_transition refuses a permission-less author and a revision-drifted proof', async () => {
  await withClient({ FAKE_HULANE_VERIFY_MODE: 'no_permission' }, async (client) => {
    const opened = await client.call<Record<string, any>>('hulane_open_work_item', openArgs);
    const id = opened.structured.item.id;
    await client.call('hulane_flush', { id, actor: 'orchestrator', evidence: '联调在线窗口' });
    await assert.rejects(
      () => client.call('hulane_transition', { id, event: 'approve_requirement', actor: 'human:hutong236', evidence: 'e' }),
      (error: unknown) => error instanceof HulaneToolError &&
        /lacks write\/maintain\/admin repository permission/.test(error.message),
    );
  });
  await withClient({ FAKE_HULANE_VERIFY_MODE: 'revision_drift' }, async (client) => {
    const opened = await client.call<Record<string, any>>('hulane_open_work_item', openArgs);
    const id = opened.structured.item.id;
    await client.call('hulane_flush', { id, actor: 'orchestrator', evidence: '联调在线窗口' });
    // The proof the drift reports names revision+1: the workbench's proof (built from the status read) mismatches.
    await assert.rejects(
      () => client.call('hulane_transition', { id, event: 'approve_requirement', actor: 'human:hutong236', evidence: 'e' }),
      (error: unknown) => error instanceof HulaneToolError && /revision=3/.test(error.message),
    );
  });
});

test('hulane_transition without a flushed Issue is refused, and the whole store answers a bare status', async () => {
  await withClient({}, async (client) => {
    const opened = await client.call<Record<string, any>>('hulane_open_work_item', openArgs);
    const id = opened.structured.item.id;
    await assert.rejects(
      () => client.call('hulane_transition', { id, event: 'approve_requirement', actor: 'human:hutong236', evidence: 'e' }),
      (error: unknown) => error instanceof HulaneToolError && /flushed GitHub Issue/.test(error.message),
    );
    const store = await client.call<Record<string, any>>('hulane_status', {});
    assert.ok(store.structured.items[id] !== undefined, 'the bare status lists every item');
  });
});
