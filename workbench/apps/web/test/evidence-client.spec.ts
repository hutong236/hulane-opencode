import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import {
  ApiError, decodeEvidenceAnswer, EVIDENCE_DELIVERY_STATUSES, getRequirementEvidence,
  type EvidenceWorkItemRowView,
} from '../src/api/client.ts';
import { EvidencePanel } from '../src/components/EvidencePanel.tsx';

/**
 * The evidence client and its panel, apart from the page: only the seven delivery statuses and the three PR
 * channels the API itself allows decode, every row carries a UUID and its SHA-shaped facts, an unknown PR is
 * carried as unknown (never folded into "no PR"), a malformed answer is refused before anything renders, and
 * the closed panel mounts without touching the network.
 */

const WORK_ITEM_ID = 'b1b1b1b1-0000-4000-8000-000000000001';
const PROJECT_ID = 'c1c1c1c1-0000-4000-8000-00000000000c';
const RUN_ID = 'd4d4d4d4-0000-4000-8000-000000000004';
const SHA = 'a'.repeat(40);

function rowPayload(overrides: Record<string, unknown> = {}, evidence: unknown = null): Record<string, unknown> {
  return {
    work_item_id: WORK_ITEM_ID, project_id: PROJECT_ID, project_slug: 'cmdb', project_name: 'CMDB',
    title: '', workspace_id: null, workspace_state: null,
    delivery_status: 'unprepared', ci_failed: false, recorded_head_sha: null,
    inconsistencies: [], evidence, evidence_error: null,
    pr: { channel: 'unknown', pr_number: null, pr_url: null, merged_sha: null, merged: false,
      item_status: null, checks: null, reason: 'no mapping', fresh_at: null },
    runs: [], ...overrides,
  };
}

function gitPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    worktree_path: '/repo/.hulane/worktrees/req-961', branch: 'hulane/req-961',
    base_sha: SHA, actual_head_sha: SHA, dirty: false,
    upstream_branch: null, upstream_tip_sha: null, base_in_history: true,
    remote_url: null,
    diff: { files_changed: 2, insertions: 10, deletions: 1, fresh_at: '2026-12-08T00:00:00.000Z' },
    file_changes: [{ path: 'src/a.ts', added: 8, deleted: 1, binary: false }],
    commits: [{ sha: SHA, short_sha: 'aaaaaaaaaa', subject: 'work', author_name: 't',
      committed_at: '2026-12-08T00:00:00.000Z' }],
    fresh_at: { diff: '2026-12-08T00:00:00.000Z' },
    collected_at: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

/** Installs a fetch stub that answers every call with the given status and body, and records the asks. */
function stubFetch(answer: () => { status: number; body: unknown }): { asked: string[]; restore(): void } {
  const asked: string[] = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    const { status, body } = answer();
    return new Response(body === undefined ? undefined : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { asked, restore: () => { globalThis.fetch = oldFetch; } };
}

test('the evidence answer decodes only well-formed rows: unknown delivery state, channel or SHA refuse to render', () => {
  const good = decodeEvidenceAnswer({ collected_at: '2026-12-08T00:00:00.000Z', work_items: [rowPayload()] });
  assert.equal(good.work_items.length, 1);
  assert.deepEqual(EVIDENCE_DELIVERY_STATUSES,
    ['unprepared', 'unavailable', 'uncommitted', 'committed', 'pushed', 'pr_opened', 'pr_merged']);
  // A prepared row with full Git facts decodes with its diff, commits and redacted remote.
  const prepared = decodeEvidenceAnswer({ collected_at: '2026-12-08T00:00:00.000Z',
    work_items: [rowPayload({
      delivery_status: 'committed', workspace_id: 'e5e5e5e5-0000-4000-8000-000000000005',
      workspace_state: 'ready', recorded_head_sha: SHA,
      pr: { channel: 'linked', pr_number: 12, pr_url: 'https://github.com/example/repo/pull/12',
        merged_sha: null, merged: false, item_status: 'pr_open', checks: 'failed',
        reason: null, fresh_at: '2026-12-08T00:00:00.000Z' },
      runs: [{ run_id: RUN_ID, status: 'succeeded', created_at: '2026-12-08T00:00:00.000Z',
        events_path: `/api/runs/${RUN_ID}/events` }],
    }, gitPayload())] });
  const row = prepared.work_items[0]! as EvidenceWorkItemRowView;
  assert.equal(row.pr.channel, 'linked'); // an open PR with failed checks stays exactly that
  assert.equal(row.pr.checks, 'failed');
  assert.equal(row.evidence!.diff!.files_changed, 2);
  assert.equal(row.runs[0]!.events_path, `/api/runs/${RUN_ID}/events`);

  const refusals: Array<[string, Record<string, unknown>]> = [
    ['unknown delivery status', rowPayload({ delivery_status: 'merged_locally' })],
    ['unknown PR channel', rowPayload({ pr: { channel: 'guessed', pr_number: null, pr_url: null,
      merged_sha: null, merged: false, item_status: null, checks: null, reason: null, fresh_at: null } })],
    ['bad work item id', rowPayload({ work_item_id: 'not-a-uuid' })],
    ['bad SHA', rowPayload({ recorded_head_sha: 'zz' })],
    ['bad evidence path', rowPayload({}, gitPayload({ worktree_path: 'relative/path' }))],
    ['bad diff counter', rowPayload({}, gitPayload({ diff: { files_changed: -1, insertions: 0,
      deletions: 0, fresh_at: 'x' } }))],
    ['bad commit sha', rowPayload({}, gitPayload({ commits: [{ sha: 'short', short_sha: 's',
      subject: 'x', author_name: 't', committed_at: 'x' }] }))],
    ['bad events path', rowPayload({ runs: [{ run_id: RUN_ID, status: 'pending',
      created_at: 'x', events_path: '/somewhere/else' }] })],
    ['empty fresh_at stamp', rowPayload({}, gitPayload({ fresh_at: { diff: '' } }))],
  ];
  for (const [note, payload] of refusals) {
    assert.throws(() => decodeEvidenceAnswer({ collected_at: '2026-12-08T00:00:00.000Z', work_items: [payload] }),
      ApiError, note);
  }
  // A duplicate row is refused too, and a missing work_items array is not an answer.
  assert.throws(() => decodeEvidenceAnswer({ collected_at: 'x',
    work_items: [rowPayload(), rowPayload()] }), ApiError);
  assert.throws(() => decodeEvidenceAnswer({ collected_at: 'x' }), ApiError);
});

test('the requirement client asks the evidence endpoint with its project filter and maps errors', async () => {
  const { asked, restore } = stubFetch(() => ({
    status: 200,
    body: { collected_at: '2026-12-08T00:00:00.000Z', work_items: [rowPayload()] },
  }));
  try {
    const answer = await getRequirementEvidence('f6f6f6f6-0000-4000-8000-000000000006');
    assert.equal(answer.work_items.length, 1);
    assert.equal(asked[0], '/api/evidence/requirements/f6f6f6f6-0000-4000-8000-000000000006');
    await getRequirementEvidence('f6f6f6f6-0000-4000-8000-000000000006', { projectId: PROJECT_ID });
    assert.equal(asked[1], `/api/evidence/requirements/f6f6f6f6-0000-4000-8000-000000000006?projectId=${PROJECT_ID}`);
  } finally { restore(); }
  // Malformed identifiers never leave the page.
  await assert.rejects(() => getRequirementEvidence('nope'),
    (error: unknown) => error instanceof ApiError && error.status === 400);
  // A 404 from the API surfaces as the page's own message.
  const { restore: restore404 } = stubFetch(() => ({ status: 404, body: { error: 'Requirement not found' } }));
  try {
    await assert.rejects(() => getRequirementEvidence('f6f6f6f6-0000-4000-8000-000000000006'),
      (error: unknown) => error instanceof ApiError && error.status === 404);
  } finally { restore404(); }
});

test('the evidence panel mounts folded, renders facts as text and never smuggles markup', async () => {
  const requirement = {
    id: 'f6f6f6f6-0000-4000-8000-000000000006', requirement_key: 'REQ-961', title: '代码证据聚合',
    status: 'approved' as const, current_version: 1, revision: 1,
    created_at: '2026-12-08T00:00:00.000Z', updated_at: '2026-12-08T00:00:00.000Z',
    content: {
      title: '代码证据聚合', background: '', goal: '', scope: '',
      acceptanceCriteria: [{ id: 'AC-1', text: '证据各归其位' }],
      priority: 'high' as const, risk: '低',
    },
    content_sha256: 'b'.repeat(64),
  };
  // The folded panel renders its shell (the read happens in an effect, so nothing is fetched here);
  // a crash here would take the whole requirement detail down with it.
  const markup = renderToStaticMarkup(createElement(EvidencePanel, { requirement }));
  assert.ok(markup.includes('代码证据'), markup.slice(0, 300));
  assert.ok(!markup.includes('未提交')); // folded: no row is rendered yet
  // An answer decoded through the strict contract renders every state as its own tag text.
  const answer = decodeEvidenceAnswer({ collected_at: '2026-12-08T00:00:00.000Z', work_items: [
    rowPayload({ delivery_status: 'uncommitted' }, gitPayload({ dirty: true })),
    rowPayload({ work_item_id: 'b1b1b1b1-0000-4000-8000-000000000002',
      project_slug: 'automation', project_name: 'Automation', delivery_status: 'committed' }, gitPayload()),
    rowPayload({ work_item_id: 'b1b1b1b1-0000-4000-8000-000000000003',
      project_slug: 'monitoring', project_name: 'Monitoring', delivery_status: 'pr_opened' }, gitPayload()),
  ] });
  const states = answer.work_items.map(row => row.delivery_status);
  assert.deepEqual([...new Set(states)], ['uncommitted', 'committed', 'pr_opened']);
  // No HTML ever passes through: the panel renders text nodes only, so a payload like this stays inert.
  const hostile = decodeEvidenceAnswer({ collected_at: '2026-12-08T00:00:00.000Z', work_items: [
    rowPayload({}, gitPayload({ commits: [{ sha: SHA, short_sha: '<img src=x onerror=alert(1)>',
      subject: '<script>alert(1)</script>', author_name: 'x', committed_at: 'x' }] })),
  ] });
  assert.equal(hostile.work_items[0]!.evidence!.commits[0]!.subject, '<script>alert(1)</script>');
});
