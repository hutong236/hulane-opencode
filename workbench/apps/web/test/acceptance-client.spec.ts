import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import {
  ApiError, acceptRequirement, decodeAcceptanceOverview, decodeAcceptancePreview, getAcceptanceOverview,
  getAcceptancePreview, rejectRequirement,
  type AcceptanceOverviewView, type AcceptancePreviewView, type Requirement,
} from '../src/api/client.ts';
import { AcceptancePanel } from '../src/components/AcceptancePanel.tsx';

/**
 * The acceptance client and its panel, apart from the page: only well-formed reports, records and events
 * decode, the invariants gate the accept button from the payload alone (presentation, not judgement), the
 * rejected state carries the visible rework entry, the frozen state replaces the actions, and every request
 * maps its errors — including the 409's per-invariant reasons — into readable lines.
 */

const REQ_ID = 'b2b2b2b2-0000-4000-8000-000000000002';
const PROJECT_ID = 'c3c3c3c3-0000-4000-8000-000000000003';
const VERSION_ID = 'd4d4d4d4-0000-4000-8000-000000000004';
const ITEM_ID = 'e5e5e5e5-0000-4000-8000-000000000005';
const WORKSPACE_ID = 'f6f6f6f6-0000-4000-8000-000000000006';
const RUN_ID = 'a7a7a7a7-0000-4000-8000-000000000007';
const APPROVAL_ID = 'b8b8b8b8-0000-4000-8000-000000000008';
const RECORD_ID = 'c9c9c9c9-0000-4000-8000-000000000009';
const REPORT_ID = 'd1d1d1d1-0000-4000-8000-000000000001';
const SHA40 = 'a'.repeat(40);
const SHA64 = 'b'.repeat(64);
const STAMP = '2026-12-08T10:00:00.000Z';

const REQUIREMENT: Requirement = {
  id: REQ_ID, requirement_key: 'REQ-961', title: '需求级验收', status: 'approved',
  current_version: 4, revision: 12, created_at: STAMP, updated_at: STAMP,
  content: {
    title: '需求级验收', background: '', goal: '', scope: '', priority: 'high', risk: '低', environment: '',
    acceptanceCriteria: [{ id: 'AC-1', text: '闭环可审计' }],
  },
  content_sha256: SHA64,
};

function evidenceRowPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    work_item_id: ITEM_ID, project_id: PROJECT_ID, project_slug: 'cmdb', project_name: 'CMDB',
    title: 'cmdb 子任务', workspace_id: WORKSPACE_ID, workspace_state: 'ready',
    delivery_status: 'pr_merged', ci_failed: false, recorded_head_sha: SHA40,
    inconsistencies: [],
    evidence: {
      worktree_path: '/tmp/worktrees/req-961', branch: 'hulane/req-961', base_sha: SHA40,
      actual_head_sha: SHA40, dirty: false, upstream_branch: null, upstream_tip_sha: null,
      base_in_history: true, remote_url: null, diff: null, file_changes: [], commits: [],
      fresh_at: { status: STAMP }, collected_at: STAMP,
    },
    evidence_error: null,
    pr: {
      channel: 'linked', pr_number: 11, pr_url: 'https://github.com/example/repo/pull/11',
      merged_sha: SHA40, merged: true, item_status: 'done', checks: 'passed', reason: null, fresh_at: STAMP,
    },
    runs: [],
    ...overrides,
  };
}

function reportPayload(invariants: unknown[], delivery: 'pr_merged' | 'pr_opened' = 'pr_merged'):
  Record<string, unknown> {
  const merged = delivery === 'pr_merged';
  return {
    kind: 'requirement_acceptance_report',
    requirement_id: REQ_ID, requirement_key: 'REQ-961', title: '需求级验收',
    requirement_version_id: VERSION_ID, version: 4, version_sha256: SHA64,
    collected_at: STAMP, head_sha256: SHA40,
    acceptance_coverage: { total: 2, covered: 1, uncovered: ['AC-2'] },
    subtasks: [{ id: 'st-1', project_slug: 'cmdb', project_name: 'CMDB', title: 'cmdb 子任务', status: 'queued' }],
    projects: [{
      project_id: PROJECT_ID, project_slug: 'cmdb', project_name: 'CMDB',
      delivery_status: delivery, ci_failed: false, inconsistencies: [],
      work_items: [evidenceRowPayload({
        delivery_status: delivery,
        pr: {
          channel: 'linked', pr_number: 11, pr_url: 'https://github.com/example/repo/pull/11',
          merged_sha: merged ? SHA40 : null, merged, item_status: merged ? 'done' : 'open',
          checks: 'passed', reason: null, fresh_at: STAMP,
        },
      })],
      test_cases: [
        { run_id: RUN_ID, suite_id: 'req-001-e2e', case_id: 'it-01', service: 'cmdb',
          status: 'passed', error: null, duration_ms: 120 },
        { run_id: RUN_ID, suite_id: 'req-001-e2e', case_id: 'it-02', service: 'cmdb',
          status: 'failed', error: 'cmdb unavailable: 契约校验失败', duration_ms: 300 },
      ],
    }],
    suites: [{ suite_id: 'req-001-e2e', run_id: RUN_ID, status: 'succeeded',
      code_commit_sha: SHA40, started_at: STAMP }],
    approvals: [],
    environments: [{ suite_id: 'req-001-e2e', environment_id: null, services: { cmdb: 2 } }],
    invariants,
  };
}

const ALL_PASS = [
  { id: 'INV-1', name: '必要子任务全部排队且执行工作项已完成', pass: true, gating: true, reason: null },
  { id: 'INV-2', name: '关联运行无未决/被拒/被撤销审批', pass: true, gating: true, reason: null },
  { id: 'INV-3', name: '每套件最新已结束集成测试运行通过且代码版本一致', pass: true, gating: true, reason: null },
  { id: 'INV-4', name: '交付状态全部已合并且无证据不一致', pass: true, gating: true, reason: null },
  { id: 'INV-5', name: '环境汇总仅报告呈现', pass: true, gating: false, reason: '环境汇总仅报告呈现，不作为硬性门槛' },
];

function previewPayload(invariants: unknown[] = ALL_PASS,
  delivery: 'pr_merged' | 'pr_opened' = 'pr_merged'): Record<string, unknown> {
  return {
    collected_at: STAMP, report: reportPayload(invariants, delivery),
    report_sha256: SHA64, facts_sha256: SHA64.replace('b', 'c'),
  };
}

function recordPayload(decision: 'accepted' | 'rejected'): Record<string, unknown> {
  return {
    id: RECORD_ID, requirement_id: REQ_ID, requirement_version_id: VERSION_ID, version: 4,
    version_sha256: SHA64, decision,
    reason: decision === 'rejected' ? '测试证据过期，返工后再来' : null,
    report_id: REPORT_ID, actor: 'reviewer', revision: 1, created_at: STAMP,
  };
}

function overviewPayload(decision: 'accepted' | 'rejected' | null): Record<string, unknown> {
  return {
    records: decision === null ? [] : [recordPayload(decision)],
    reports: [{
      id: REPORT_ID, requirement_id: REQ_ID, requirement_version_id: VERSION_ID, version: 4,
      version_sha256: SHA64, report_sha256: SHA64, actor: 'reviewer', created_at: STAMP,
    }],
    events: decision === null ? [] : [{
      id: APPROVAL_ID, record_id: RECORD_ID, actor: 'reviewer', action: decision,
      detail: { version_sha256: SHA64, report_id: REPORT_ID }, created_at: STAMP,
    }],
  };
}

/** Installs a fetch stub that answers every call with the given status and body, and records the asks. */
function stubFetch(answer: () => { status: number; body: unknown }): { asked: Array<{ path: string; method: string }>; restore(): void } {
  const asked: Array<{ path: string; method: string }> = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    asked.push({ path: String(input), method: init?.method ?? 'GET' });
    const { status, body } = answer();
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { asked, restore: () => { globalThis.fetch = oldFetch; } };
}

test('the preview decodes only a well-formed report; a broken invariant, case or coverage refuses', () => {
  const good = decodeAcceptancePreview(previewPayload());
  assert.equal(good.report.version, 4);
  assert.equal(good.report.projects[0]!.work_items[0]!.delivery_status, 'pr_merged');
  assert.equal(good.report.projects[0]!.test_cases.length, 2);
  assert.ok(good.facts_sha256.length === 64);

  const refusals: Array<[string, Record<string, unknown>]> = [
    ['unknown report kind', { ...previewPayload(), report: { ...reportPayload(ALL_PASS), kind: 'other' } }],
    ['bad version hash', { ...previewPayload(), report: { ...reportPayload(ALL_PASS), version_sha256: 'zz' } }],
    ['bad invariant shape', previewPayload([{ id: 'INV-1' }])],
    ['negative coverage', { ...previewPayload(), report: {
      ...reportPayload(ALL_PASS), acceptance_coverage: { total: -1, covered: 0, uncovered: [] } } }],
  ];
  for (const [note, payload] of refusals) {
    assert.throws(() => decodeAcceptancePreview(payload), ApiError, `expected a refusal: ${note}`);
  }
  // A genuinely broken case row is refused too.
  const brokenCase = previewPayload();
  const brokenReport = (brokenCase as { report: Record<string, unknown> }).report;
  (brokenReport.projects as Array<Record<string, unknown>>)[0]!.test_cases = [
    { run_id: RUN_ID, suite_id: 'req-001-e2e', case_id: 'it-01', service: 'cmdb',
      status: 'aborted', error: null, duration_ms: 1 }];
  assert.throws(() => decodeAcceptancePreview(brokenCase), ApiError, 'expected a refusal: unknown case status');
});

test('the overview decodes strict records, report metadata and an event trail that belongs together', () => {
  const good = decodeAcceptanceOverview(overviewPayload('rejected'));
  assert.equal(good.records[0]!.decision, 'rejected');
  assert.equal(good.records[0]!.reason, '测试证据过期，返工后再来');
  assert.equal(good.events[0]!.action, 'rejected');

  const refusals: Array<[string, Record<string, unknown>]> = [
    ['unknown decision', { ...overviewPayload('rejected'), records: [recordPayload('postponed' as 'accepted')] }],
    ['bad version number', { ...overviewPayload('rejected'),
      records: [{ ...recordPayload('accepted'), version: 0 }] }],
    ['event of another record', { ...overviewPayload('accepted'),
      events: [{ ...overviewPayload('accepted').events[0] as Record<string, unknown>, record_id: RUN_ID }] }],
    ['bad report meta', { ...overviewPayload(null), reports: [{ version: 'four' }] }],
  ];
  for (const [note, payload] of refusals) {
    assert.throws(() => decodeAcceptanceOverview(payload), ApiError, `expected a refusal: ${note}`);
  }
});

test('requests map their errors: the invariant 409 becomes one readable line, the rest keep their words', async () => {
  const blocked = stubFetch(() => ({ status: 409, body: {
    error: '验收硬性不变量未满足',
    invariants: [
      { id: 'INV-4', name: '交付', pass: false, gating: true, reason: 'automation：交付状态 pr_opened' },
    ],
  } }));
  try {
    const error = await acceptRequirement(REQ_ID, { version: 4, actor: 'reviewer' }).then(
      () => null, (caught: unknown) => caught);
    assert.ok(error instanceof ApiError && error.status === 409);
    assert.match(error.message, /INV-4/);
    assert.match(error.message, /pr_opened/);
    assert.deepEqual(blocked.asked, [{ path: `/api/requirements/${REQ_ID}/acceptance/accept`, method: 'POST' }]);
  } finally { blocked.restore(); }

  // A rejection without a reason is refused locally, without touching the network.
  await assert.rejects(rejectRequirement(REQ_ID, { version: 4, actor: 'reviewer', reason: '  ' }),
    (error: unknown) => error instanceof ApiError && error.status === 400);
  await assert.rejects(acceptRequirement(REQ_ID, { version: 4, actor: '' }),
    (error: unknown) => error instanceof ApiError && error.status === 400);

  // The stale-report conflict keeps its own sentence.
  const stale = stubFetch(() => ({ status: 409, body: { error: '报告已过期：决策时的事实快照与预览不一致，请刷新后重试' } }));
  try {
    const error = await acceptRequirement(REQ_ID, {
      version: 4, actor: 'reviewer', expectedReportId: SHA64,
    }).then(() => null, (caught: unknown) => caught);
    assert.ok(error instanceof ApiError && error.status === 409);
    assert.match(error.message, /报告已过期/);
  } finally { stale.restore(); }

  const preview = stubFetch(() => ({ status: 200, body: previewPayload() }));
  try {
    const answer = await getAcceptancePreview(REQ_ID);
    assert.equal(answer.report.requirement_key, 'REQ-961');
    assert.deepEqual(preview.asked,
      [{ path: `/api/requirements/${REQ_ID}/acceptance/preview`, method: 'GET' }]);
  } finally { preview.restore(); }

  const overview = stubFetch(() => ({ status: 200, body: overviewPayload('accepted') }));
  try {
    const answer = await getAcceptanceOverview(REQ_ID);
    assert.equal(answer.records.length, 1);
    assert.deepEqual(overview.asked, [{ path: `/api/requirements/${REQ_ID}/acceptance`, method: 'GET' }]);
  } finally { overview.restore(); }
});

function renderPanel(states: {
  initialPreview?: AcceptancePreviewView | null;
  initialOverview?: AcceptanceOverviewView | null;
  initialError?: string;
}): string {
  return renderToStaticMarkup(createElement(AcceptancePanel, { requirement: REQUIREMENT, ...states }));
}

test('the panel mounts its honest states: loading, blocked, accepted, rejected and failed', () => {
  // Loading: the card and its tools exist; nothing is invented.
  const loading = renderPanel({});
  assert.match(loading, /验收报告/);
  assert.match(loading, /WB-024 · 需求级验收/);
  assert.match(loading, /刷新/);
  assert.match(loading, /导出 JSON/);
  assert.match(loading, /打印报告/);

  // The load failure shows the retry state.
  const failed = renderPanel({ initialError: 'API 请求失败：HTTP 502' });
  assert.match(failed, /验收报告读取失败/);
  assert.match(failed, /重试/);

  // A blocked report: the failed invariants stand out, the accept button is disabled because the payload
  // says so, and the honest sentence about the server's own gate is on the page.
  const blockedInvariants = ALL_PASS.map(entry => entry.id === 'INV-4'
    ? { ...entry, pass: false, reason: 'cmdb：交付状态 pr_opened' } : entry);
  const blocked = renderPanel({
    initialPreview: decodeAcceptancePreview(
      previewPayload(blockedInvariants, 'pr_opened')) as AcceptancePreviewView,
    initialOverview: decodeAcceptanceOverview(overviewPayload(null)),
  });
  assert.match(blocked, /未通过/);
  assert.match(blocked, /INV-4 未满足：cmdb：交付状态 pr_opened/);
  assert.match(blocked, /disabled/);
  assert.match(blocked, /后端规则禁止验收，置灰仅为呈现/);
  assert.match(blocked, /PR 已开启/);
  assert.match(blocked, /契约校验失败/);
  // The rejection reason textarea and the actor label are there, and no decision banner yet.
  assert.match(blocked, /操作人（姓名 \/ 工号）/);
  assert.match(blocked, /驳回原因（驳回时必填）/);

  // The accepted state freezes the actions and shows the decision banner.
  const accepted = renderPanel({
    initialPreview: decodeAcceptancePreview(previewPayload()) as AcceptancePreviewView,
    initialOverview: decodeAcceptanceOverview(overviewPayload('accepted')),
  });
  assert.match(accepted, /已验收/);
  assert.match(accepted, /已冻结：V4 已有终局决策/);
  assert.match(accepted, /快照已冻结不可改写/);

  // The rejected state keeps the frozen strip and the visible rework entry (the final-round design note).
  const rejected = renderPanel({
    initialPreview: decodeAcceptancePreview(previewPayload()) as AcceptancePreviewView,
    initialOverview: decodeAcceptanceOverview(overviewPayload('rejected')),
  });
  assert.match(rejected, /已驳回/);
  assert.match(rejected, /驳回原因：测试证据过期，返工后再来/);
  assert.match(rejected, /返工追踪/);
  assert.match(rejected, /复制 V4 为新草稿/);

  // The INV-5 verdict never reads as a gate: it says 呈现.
  assert.match(accepted, /仅呈现/);
});
