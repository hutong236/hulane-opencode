import { expect, test, type Route } from '@playwright/test';

/** The WB-007 page flows against a small in-memory API: signals per project, impact per requirement. */
const CMDB = '11111111-1111-4111-8111-111111111111';
const AUTO = '22222222-2222-4222-8222-222222222222';
const REQ = '33333333-3333-4333-8333-333333333333';
const DOCS = '44444444-4444-4444-8444-444444444444';
const REQ2 = '55555555-5555-4555-8555-555555555555';

interface State {
  tags: Record<string, { capability: string[]; dependency: string[] }>;
  revisions: Record<string, number>;
  interfaces: Record<string, Array<{ id: string; path: string; description: string }>>;
  analyses: Array<{ id: string; requirement_id: string; requirement_version_id: string; created_at: string; updated_at: string }>;
  candidates: Array<{ id: string; analysis_id: string; project_id: string; project_slug: string; project_name: string; source: string; status: string; reasons: string[]; revision: number }>;
  /** While true, every analyze answers 503 — a deterministic failure despite StrictMode's double effects. */
  failAnalyze: boolean;
  requests: string[];
}

function mockApi() {
  const state: State = {
    tags: { [CMDB]: { capability: ['cmdb'], dependency: ['mysql'] }, [AUTO]: { capability: ['automation'], dependency: [] } },
    revisions: { [CMDB]: 2, [AUTO]: 1 },
    interfaces: { [CMDB]: [{ id: 'if-1', path: '/api/assets/*', description: '' }], [AUTO]: [] },
    analyses: [], candidates: [], failAnalyze: false, requests: [],
  };
  let analysisSeq = 0;
  let candidateSeq = 0;
  // The content the mock serves for each requirement; REQ-002 keeps the old shape without an environment so the
  // strict decoder is exercised with the field absent.
  const contents: Record<string, { title: string; background: string; goal: string; scope: string; risk: string;
    priority: string; environment?: string; acceptanceCriteria: Array<{ id: string; text: string }> }> = {
    [REQ]: {
      title: 'CMDB 扩容', background: '背景', goal: '目标', scope: '范围', risk: '低', priority: 'high',
      environment: '扩容依赖 MySQL 8；指标由 monitoring 采集',
      acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }],
    },
    [REQ2]: {
      title: '纯文档整理', background: '', goal: '', scope: '', risk: '', priority: 'low',
      acceptanceCriteria: [{ id: 'AC-1', text: '文档归档' }],
    },
  };
  const requirementOf = (id: string) => ({
    id, requirement_key: id === REQ ? 'REQ-001' : 'REQ-002', title: contents[id].title,
    status: 'draft', current_version: 1, revision: 1,
    created_at: '2026-11-30T00:00:00Z', updated_at: '2026-11-30T00:00:00Z',
    content_sha256: id === REQ ? '1'.repeat(64) : '2'.repeat(64), content: contents[id],
  });
  const route = async (r: Route) => {
    const request = r.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const json = (body: unknown, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/health') return json({ status: 'ok', service: 'hulane-workbench-api' });
    if (path === '/api/projects' && method === 'GET') {
      // The revision each row carries is the one the tags PUT compares against — keep them consistent.
      const revisionOf = (id: string) => state.revisions[id] ?? 1;
      return json({ projects: [
        { id: CMDB, slug: 'cmdb', name: 'CMDB', repo_root: '/tmp/cmdb', default_branch: 'main', remote_url: null, revision: revisionOf(CMDB), created_at: '2026-11-30T00:00:00Z', updated_at: '2026-11-30T00:00:00Z' },
        { id: AUTO, slug: 'automation', name: 'Automation', repo_root: '/tmp/automation', default_branch: 'main', remote_url: null, revision: revisionOf(AUTO), created_at: '2026-11-30T00:00:00Z', updated_at: '2026-11-30T00:00:00Z' },
        { id: DOCS, slug: 'docs', name: 'Docs', repo_root: '/tmp/docs', default_branch: 'main', remote_url: null, revision: revisionOf(DOCS), created_at: '2026-11-30T00:00:00Z', updated_at: '2026-11-30T00:00:00Z' },
      ] });
    }
    if (path === '/api/requirements' && method === 'GET') {
      // The page decodes the content strictly: the mock must carry the real shape.
      return json({ requirements: [requirementOf(REQ), requirementOf(REQ2)] });
    }
    const versionsMatch = /^\/api\/requirements\/([^/]+)\/versions$/.exec(path);
    if (versionsMatch && method === 'GET') {
      const id = versionsMatch[1];
      if (!contents[id]) return json({ error: 'Requirement not found' }, 404);
      return json({ versions: [{
        // The client decodes the snapshot strictly: the row id must be a UUID like the real API's.
        id: '66666666-6666-4666-8666-666666666666', requirement_id: id, version: 1, summary: '初稿', actor: 'alice',
        created_at: '2026-11-30T00:00:00Z', content_sha256: id === REQ ? '1'.repeat(64) : '2'.repeat(64),
        content: contents[id],
      }] });
    }
    state.requests.push(`${method} ${path}`);
    const tagsMatch = /^\/api\/projects\/([^/]+)\/tags$/.exec(path);
    if (tagsMatch && method === 'GET') return json(state.tags[tagsMatch[1]] ?? { capability: [], dependency: [] });
    if (tagsMatch && method === 'PUT') {
      const body = request.postDataJSON() as { capability?: string[]; dependency?: string[]; expectedRevision?: number };
      const id = tagsMatch[1];
      if (body.expectedRevision !== state.revisions[id]) return json({ error: 'Project changed since it was loaded' }, 409);
      if ((body.capability ?? []).some(tag => tag.includes(' '))) return json({ error: 'Invalid project tags' }, 400);
      state.tags[id] = { capability: (body.capability ?? []).sort(), dependency: (body.dependency ?? []).sort() };
      state.revisions[id] += 1;
      return json(state.tags[id]);
    }
    const ifMatch = /^\/api\/projects\/([^/]+)\/interfaces$/.exec(path);
    if (ifMatch && method === 'GET') return json({ interfaces: state.interfaces[ifMatch[1]] ?? [] });
    if (ifMatch && method === 'POST') {
      const body = request.postDataJSON() as { path?: string };
      const list = state.interfaces[ifMatch[1]] ?? [];
      if (!/^\/[a-z0-9._~!$&'()*+,;=:@[\]-]+/i.test(body.path ?? '')) return json({ error: 'Invalid interface path' }, 400);
      if (list.some(row => row.path.toLowerCase() === (body.path ?? '').toLowerCase())) {
        return json({ error: 'That project already declares that interface path' }, 409);
      }
      const row = { id: `if-${list.length + 1}`, path: body.path ?? '', description: '' };
      state.interfaces[ifMatch[1]] = [...list, row];
      return json(row, 201);
    }
    const ifDel = /^\/api\/projects\/([^/]+)\/interfaces\/([^/]+)$/.exec(path);
    if (ifDel && method === 'DELETE') {
      const list = state.interfaces[ifDel[1]] ?? [];
      if (!list.some(row => row.id === ifDel[2])) return json({ error: 'Interface not found' }, 404);
      state.interfaces[ifDel[1]] = list.filter(row => row.id !== ifDel[2]);
      return r.fulfill({ status: 204 });
    }
    const impactMatch = /^\/api\/requirements\/([^/]+)\/impact$/.exec(path);
    if (impactMatch && method === 'POST') {
      // A deterministic failure: StrictMode's double effects both fail while the flag is up.
      if (state.failAnalyze) return json({ error: '影响分析失败' }, 503);
      const requirementId = impactMatch[1];
      const candidatesOf = (analysisId: string) => state.candidates.filter(row => row.analysis_id === analysisId);
      let analysis = state.analyses.find(row => row.requirement_id === requirementId);
      if (analysis === undefined) {
        analysis = { id: `an-${++analysisSeq}`, requirement_id: requirementId, requirement_version_id: 'v1', created_at: '2026-11-30T00:00:00Z', updated_at: '2026-11-30T00:00:00Z' };
        state.analyses.push(analysis);
        // Only REQ-001 carries an environment the rules can read; REQ-002 matches nothing.
        if (requirementId === REQ) {
          state.candidates.push(
            { id: `c-${++candidateSeq}`, analysis_id: analysis.id, project_id: CMDB, project_slug: 'cmdb', project_name: 'CMDB', source: 'rule', status: 'pending', reasons: ['服务依赖「mysql」命中 /environment'], revision: 1 },
            { id: `c-${++candidateSeq}`, analysis_id: analysis.id, project_id: AUTO, project_slug: 'automation', project_name: 'Automation', source: 'rule', status: 'pending', reasons: ['能力标签「automation」命中 /environment'], revision: 1 },
          );
        }
        return json({ analysis, candidates: candidatesOf(analysis.id), created: true, approved: [] }, 201);
      }
      return json({ analysis, candidates: candidatesOf(analysis.id), created: false, approved: approvedOf() });
    }
    const candMatch = /^\/api\/requirements\/([^/]+)\/impact\/([^/]+)\/candidates(?:\/([^/]+))?$/.exec(path);
    if (candMatch && method === 'POST') {
      const body = request.postDataJSON() as { projectId?: string; reasons?: string[] };
      if (state.candidates.some(row => row.analysis_id === candMatch[2] && row.project_id === body.projectId)) {
        return json({ error: 'That project is already a candidate of this analysis' }, 409);
      }
      const known: Record<string, { slug: string; name: string }> = {
        [CMDB]: { slug: 'cmdb', name: 'CMDB' }, [AUTO]: { slug: 'automation', name: 'Automation' },
        [DOCS]: { slug: 'docs', name: 'Docs' },
      };
      const project = known[body.projectId ?? ''] ?? { slug: 'unknown', name: '未知' };
      const row = { id: `c-${++candidateSeq}`, analysis_id: candMatch[2], project_id: body.projectId ?? '', project_slug: project.slug, project_name: project.name, source: 'manual', status: 'pending', reasons: body.reasons ?? [], revision: 1 };
      state.candidates.push(row);
      return json(row, 201);
    }
    if (candMatch && method === 'PATCH') {
      const row = state.candidates.find(c => c.id === candMatch[3]);
      if (row === undefined) return json({ error: 'Impact analysis not found' }, 404);
      const body = request.postDataJSON() as { expectedRevision?: number; status?: string; reasons?: string[] };
      if (body.expectedRevision !== row.revision) return json({ error: 'The candidate changed since it was loaded; reload and retry' }, 409);
      if (body.status !== undefined) row.status = body.status;
      if (body.reasons !== undefined) row.reasons = body.reasons;
      row.revision += 1;
      const approved = state.candidates.filter(c => c.status === 'approved').map(c => c.project_id);
      return json({ candidate: row, approved });
    }
    if (candMatch && method === 'DELETE') {
      const row = state.candidates.find(c => c.id === candMatch[3]);
      if (row === undefined) return json({ error: 'Impact candidate not found' }, 404);
      state.candidates = state.candidates.filter(c => c.id !== candMatch[3]);
      return r.fulfill({ status: 204 });
    }
    return json({ error: 'unexpected' }, 404);
  };
  const approvedOf = () => state.candidates.filter(c => c.status === 'approved').map(c => c.project_id);
  return { state, install: (page: import('@playwright/test').Page) => page.route(url => url.pathname.startsWith('/api/'), route) };
}

async function openPanel(page: import('@playwright/test').Page, label: string): Promise<void> {
  await page.goto('/requirements');
  await page.getByRole('button', { name: `影响分析 ${label}` }).click();
  await expect(page.getByLabel(`需求 ${label} 的影响分析`)).toBeVisible();
}

test('the impact panel runs the rules, the review survives a re-run, and the gate follows approvals', async ({ page }) => {
  const api = mockApi();
  await api.install(page);
  await openPanel(page, 'REQ-001');
  // The first analyze runs on open and the two flagged projects are there, both pending.
  await expect(page.getByLabel('影响候选列表')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByLabel('候选 CMDB', { exact: true })).toContainText('待审核');
  await expect(page.getByLabel('候选 CMDB', { exact: true })).toContainText('服务依赖「mysql」命中 /environment');
  // Approve CMDB: the gate names it and nothing else.
  await page.getByRole('button', { name: '批准 CMDB' }).click();
  await expect(page.getByLabel('已批准项目列表')).toContainText('CMDB');
  const gate = page.getByLabel('已批准项目门禁');
  await expect(gate).toBeVisible();
  // Re-run: the review survives (the stored analysis is returned, created: false).
  await page.getByRole('button', { name: '重新运行影响分析' }).click();
  await expect(page.getByLabel('候选 CMDB', { exact: true }).getByText('已批准')).toBeVisible();
  await expect(page.getByLabel('已批准项目列表')).toContainText('CMDB');
  expect(api.state.analyses.length).toBe(1);
  const analyzePosts = api.state.requests.filter(request => request.startsWith('POST ') && request.endsWith('/impact'));
  // Development mode mounts the drawer's effect twice, so the open itself can post more than once; what matters
  // is that a re-run happened after the review and that the stored analysis is still exactly one.
  expect(analyzePosts.length).toBeGreaterThanOrEqual(2);
});
test('a candidate can be edited, added by hand, and removed', async ({ page }) => {
  const api = mockApi();
  await api.install(page);
  await openPanel(page, 'REQ-001');
  await expect(page.getByLabel('影响候选列表')).toBeVisible();

  // Edit the reasons of the Automation candidate.
  await page.getByRole('button', { name: '编辑 Automation 的理由' }).click();
  await page.getByLabel('编辑 Automation 的理由').fill('人工确认：发布流水线受影响');
  await page.getByRole('button', { name: '保存理由' }).click();
  await expect(page.getByText('人工确认：发布流水线受影响')).toBeVisible();

  // The optional AI recommendation: this mock answers with an unusable payload, and the rule result stands.
  api.state.autoAnswer = '我觉得影响很大，但说不出 JSON';
  await page.getByRole('button', { name: '请求 AI 推荐候选项目' }).click();
  await expect(page.getByText('AI 推荐不可用（规则结果不受影响）')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByLabel('候选 CMDB', { exact: true })).toBeVisible();
  api.state.autoAnswer = null;

  // Add the other project by hand.
  // The same select interaction the diff view uses: click the wrapper, then the visible option in the list the
  // combobox names — not the hidden copy kept for assistive technology.
  const select = page.locator('.ant-select').filter({ has: page.getByRole('combobox', { name: '选择要手动添加的项目' }) });
  await select.click();
  const list = await select.getByRole('combobox').getAttribute('aria-controls');
  await page.locator('.ant-select-dropdown').filter({ has: page.locator(`[id="${list}"]`) })
    .locator('.ant-select-item-option', { hasText: /^Docs（docs）$/ }).click();
  await page.getByRole('button', { name: '添加手动候选' }).click();
  await expect(page.getByLabel('候选 Docs', { exact: true })).toBeVisible();
  expect(api.state.candidates.some(row => row.source === 'manual')).toBe(true);

  // Remove it again.
  await page.getByRole('button', { name: '移除候选 Docs' }).click();
  await expect(page.getByLabel('候选 Docs', { exact: true })).toHaveCount(0);
});

test('a failed analyze is said and retried', async ({ page }) => {
  const api = mockApi();
  api.state.failAnalyze = true;
  await api.install(page);
  await openPanel(page, 'REQ-001');
  await expect(page.getByText('影响分析失败').first()).toBeVisible({ timeout: 15_000 });
  api.state.failAnalyze = false;
  await page.getByRole('button', { name: '重试分析' }).click();
  await expect(page.getByLabel('影响候选列表')).toBeVisible({ timeout: 15_000 });
});

test('a requirement that matches nothing still offers the manual add', async ({ page }) => {
  const api = mockApi();
  await api.install(page);
  await openPanel(page, 'REQ-002');
  await expect(page.getByLabel('无候选')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('尚无已批准项目；未审核结果不会触发任何执行。')).toBeVisible();
  // The empty state promises a manual add, so the select must be there with zero candidates.
  const select = page.locator('.ant-select').filter({ has: page.getByRole('combobox', { name: '选择要手动添加的项目' }) });
  await select.click();
  const list = await select.getByRole('combobox').getAttribute('aria-controls');
  await page.locator('.ant-select-dropdown').filter({ has: page.locator(`[id="${list}"]`) })
    .locator('.ant-select-item-option', { hasText: /^Docs（docs）$/ }).click();
  await page.getByRole('button', { name: '添加手动候选' }).click();
  await expect(page.getByLabel('候选 Docs', { exact: true })).toBeVisible();
  expect(api.state.candidates.some(row => row.source === 'manual')).toBe(true);
});

test('the signals of a project are edited on the page: tags and interface paths', async ({ page }) => {
  const api = mockApi();
  await api.install(page);
  await page.goto('/projects');
  await expect(page.getByText('API 已连接')).toBeVisible();
  await page.getByRole('button', { name: '配置 CMDB 的影响信号' }).click();
  const panel = page.getByLabel('项目 CMDB 的影响信号');
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel('能力标签列表')).toContainText('cmdb');
  await expect(panel.getByLabel('服务依赖标签列表')).toContainText('mysql');
  // Toggle the kind to 依赖 and add a tag; the whole-replacement PUT carries the project's revision.
  await panel.getByLabel('新标签').fill('redis');
  await panel.getByLabel('标签种类').click();
  // The compact wrapper and its button share the label; the role names the button.
  await panel.getByRole('button', { name: '添加标签' }).click();
  await expect(panel.getByLabel('服务依赖标签列表')).toContainText('redis');
  expect(api.state.tags[CMDB].dependency).toContain('redis');
  expect(api.state.tags[CMDB].capability).not.toContain('redis');
  // An interface path is added and listed.
  await panel.getByRole('textbox', { name: '接口路径' }).fill('/api/search/*');
  await panel.getByRole('button', { name: '添加接口路径' }).click();
  await expect(panel.getByLabel('接口 /api/search/*', { exact: true })).toBeVisible();
  expect(api.state.interfaces[CMDB].some(row => row.path === '/api/search/*')).toBe(true);
});

test('the requirement detail and the version snapshot show the environment field', async ({ page }) => {
  const { install } = mockApi();
  await install(page);
  await page.goto('/requirements');
  // Two requirements are listed; everything is clicked inside the REQ-001 row.
  const row = page.getByRole('row').filter({ hasText: 'REQ-001' });
  // The version snapshot first, from the row — no modal is open yet.
  await row.getByRole('button', { name: '版本历史' }).click();
  await page.getByRole('button', { name: '查看 V1' }).click();
  await expect(page.getByText('扩容依赖 MySQL 8；指标由 monitoring 采集')).toBeVisible();
  // A reload clears the history modal whatever the locale of its close button is called.
  await page.reload();
  await page.getByRole('row').filter({ hasText: 'REQ-001' }).getByRole('button', { name: '详情' }).click();
  await expect(page.getByText('扩容依赖 MySQL 8；指标由 monitoring 采集')).toBeVisible();
});
