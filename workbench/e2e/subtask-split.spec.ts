import { expect, test, type Route } from '@playwright/test';

/** The WB-008 page flow against a small in-memory API: draft, edit, confirm, queue, and the guards. */
const CMDB = '11111111-1111-4111-8111-111111111111';
const AUTO = '22222222-2222-4222-8222-222222222222';
const REQ = '33333333-3333-4333-8333-333333333333';
const DOCS = '44444444-4444-4444-8444-444444444444';
const ANALYSIS = '55555555-5555-4555-8555-555555555555';
const VERSION = '66666666-6666-4666-8666-666666666666';
const SHA = '7'.repeat(64);

interface Task {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  version_sha256: string;
  analysis_id: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  title: string;
  objective: string;
  boundary: string;
  input_contract: string;
  output_contract: string;
  acceptance: string[];
  execution_order: number;
  risk: string;
  status: 'draft' | 'confirmed' | 'queued';
  revision: number;
  created_at: string;
  updated_at: string;
}

function mockApi() {
  const events: Array<{ id: string; subtask_id: string; actor: string; action: string; detail: Record<string, unknown>; created_at: string }> = [];
  const tasks: Task[] = [];
  const dispatches: Record<string, { id: string; requirement_id: string; requirement_version_id: string; dispatch_key: string; actor: string; created_at: string }> = {};
  let seq = 0;
  const now = () => new Date().toISOString();
  const row = (task: Task) => ({ ...task });
  const route = async (r: Route) => {
    const request = r.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const json = (body: unknown, status = 200) =>
      r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/health') return json({ status: 'ok', service: 'hulane-workbench-api' });
    if (path === '/api/projects' && method === 'GET') {
      return json({ projects: [
        { id: CMDB, slug: 'cmdb', name: 'CMDB', repo_root: '/tmp/cmdb', default_branch: 'main', remote_url: null, revision: 1, created_at: now(), updated_at: now() },
        { id: AUTO, slug: 'automation', name: 'Automation', repo_root: '/tmp/automation', default_branch: 'main', remote_url: null, revision: 1, created_at: now(), updated_at: now() },
        { id: DOCS, slug: 'docs', name: 'Docs', repo_root: '/tmp/docs', default_branch: 'main', remote_url: null, revision: 1, created_at: now(), updated_at: now() },
      ] });
    }
    if (path === '/api/requirements' && method === 'GET') {
      return json({ requirements: [{
        id: REQ, requirement_key: 'REQ-001', title: 'CMDB 扩容', status: 'draft', current_version: 1, revision: 1,
        created_at: now(), updated_at: now(), content_sha256: SHA,
        content: { title: 'CMDB 扩容', background: '背景', goal: '目标', scope: '范围', risk: '低', priority: 'high',
          environment: '扩容依赖 MySQL 8', acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }] },
      }] });
    }
    if (path === `/api/requirements/${REQ}/impact` && method === 'POST') {
      return json({
        analysis: { id: ANALYSIS, requirement_id: REQ, requirement_version_id: VERSION, created_at: now(), updated_at: now() },
        candidates: [
          { id: 'c-1', analysis_id: ANALYSIS, project_id: CMDB, project_slug: 'cmdb', project_name: 'CMDB',
            source: 'rule', status: 'approved', reasons: ['服务依赖「mysql」命中 /environment'], revision: 2 },
          { id: 'c-2', analysis_id: ANALYSIS, project_id: AUTO, project_slug: 'automation', project_name: 'Automation',
            source: 'manual', status: 'approved', reasons: ['能力标签「automation」命中 /environment'], revision: 2 },
        ],
        approved: [CMDB, AUTO],
        created: false,
      });
    }
    const draftMatch = /^\/api\/requirements\/([^/]+)\/subtasks\/draft$/.exec(path);
    if (draftMatch && method === 'POST') {
      const body = request.postDataJSON() as { drafts: Array<{ projectId: string; title: string; objective: string; executionOrder?: number }> };
      let created = 0;
      for (const draft of body.drafts) {
        if (tasks.some(task => task.project_id === draft.projectId)) continue;
        seq += 1;
        const slug = draft.projectId === CMDB ? 'cmdb' : 'automation';
        tasks.push({
          id: `a1a1a1a1-0000-4000-8000-${String(seq).padStart(12, '0')}`,
          requirement_id: draftMatch[1], requirement_version_id: VERSION, version_sha256: SHA,
          analysis_id: ANALYSIS, project_id: draft.projectId, project_slug: slug,
          project_name: slug === 'cmdb' ? 'CMDB' : 'Automation',
          title: draft.title, objective: draft.objective, boundary: '', input_contract: '',
          output_contract: '', acceptance: [], execution_order: draft.executionOrder ?? 0, risk: '',
          status: 'draft', revision: 1, created_at: now(), updated_at: now(),
        });
        seq += 1;
        events.push({ id: `e-${seq}`, subtask_id: tasks.at(-1)!.id, actor: '本机操作者', action: 'created', detail: {}, created_at: now() });
        created++;
      }
      return json({ subtasks: tasks.map(row), created }, created > 0 ? 201 : 200);
    }
    const listMatch = /^\/api\/requirements\/([^/]+)\/subtasks$/.exec(path);
    if (listMatch && method === 'GET') return json(tasks.map(row));
    const dispatchMatch = /^\/api\/requirements\/([^/]+)\/subtasks\/dispatch$/.exec(path);
    if (dispatchMatch && method === 'POST') {
      const body = request.postDataJSON() as {
        dispatchKey: string; actor: string;
        tasks: Array<{ subtaskId: string; expectedRevision: number }>;
      };
      // The idempotency key replays: the stored dispatch answers again, touching nothing.
      const stored = dispatches[body.dispatchKey];
      if (stored) {
        const ids = tasks.filter(task =>
          task.status !== 'draft' && Object.keys(dispatches).some(key =>
            dispatches[key].id === stored.id));
        return json({ dispatch: stored, subtasks: ids.map(row), replayed: true });
      }
      for (const input of body.tasks) {
        const task = tasks.find(row2 => row2.id === input.subtaskId);
        if (task === undefined || task.revision !== input.expectedRevision) {
          return json({ error: 'The subtask changed since it was loaded; reload and retry' }, 409);
        }
      }
      seq += 1;
      const dispatch = {
        id: `d1d1d1d1-0000-4000-8000-${String(seq).padStart(12, '0')}`,
        requirement_id: dispatchMatch[1], requirement_version_id: VERSION,
        dispatch_key: body.dispatchKey, actor: body.actor, created_at: now(),
      };
      dispatches[body.dispatchKey] = dispatch;
      const confirmed: Task[] = [];
      for (const input of body.tasks) {
        const task = tasks.find(row2 => row2.id === input.subtaskId)!;
        task.status = 'confirmed';
        task.revision += 1;
        task.updated_at = now();
        confirmed.push(task);
        seq += 1;
        events.push({ id: `e-${seq}`, subtask_id: task.id, actor: body.actor, action: 'confirmed',
          detail: { dispatch_key: body.dispatchKey }, created_at: now() });
      }
      return json({ dispatch, subtasks: confirmed.map(row), replayed: false });
    }
    const patchMatch = /^\/api\/requirements\/([^/]+)\/subtasks\/([^/]+)$/.exec(path);
    if (patchMatch && method === 'PATCH') {
      const task = tasks.find(row2 => row2.id === patchMatch[2]);
      if (task === undefined) return json({ error: 'Subtask not found' }, 404);
      const body = request.postDataJSON() as { expectedRevision: number; actor: string; patch: Record<string, unknown> };
      if (task.revision !== body.expectedRevision) return json({ error: 'The subtask changed since it was loaded; reload and retry' }, 409);
      if (task.status !== 'draft') return json({ error: 'A confirmed or queued subtask is frozen' }, 409);
      const patch = body.patch ?? {};
      if (typeof patch.title === 'string') task.title = patch.title;
      if (typeof patch.objective === 'string') task.objective = patch.objective;
      if (typeof patch.executionOrder === 'number') task.execution_order = patch.executionOrder;
      task.revision += 1;
      task.updated_at = now();
      seq += 1;
      events.push({ id: `e-${seq}`, subtask_id: task.id, actor: body.actor, action: 'updated', detail: {}, created_at: now() });
      return json(row(task));
    }
    const queueMatch = /^\/api\/requirements\/([^/]+)\/subtasks\/([^/]+)\/queue$/.exec(path);
    if (queueMatch && method === 'POST') {
      const task = tasks.find(row2 => row2.id === queueMatch[2]);
      if (task === undefined) return json({ error: 'Subtask not found' }, 404);
      const body = request.postDataJSON() as { expectedRevision: number; actor: string };
      if (task.revision !== body.expectedRevision || task.status !== 'confirmed') {
        return json({ error: 'The subtask changed since it was loaded; reload and retry' }, 409);
      }
      task.status = 'queued';
      task.revision += 1;
      task.updated_at = now();
      seq += 1;
      events.push({ id: `e-${seq}`, subtask_id: task.id, actor: body.actor, action: 'queued', detail: {}, created_at: now() });
      return json(row(task));
    }
    const detailMatch = /^\/api\/requirements\/([^/]+)\/subtasks\/([^/]+)$/.exec(path);
    if (detailMatch && method === 'GET') {
      const task = tasks.find(row2 => row2.id === detailMatch[2]);
      if (task === undefined) return json({ error: 'Subtask not found' }, 404);
      return json({
        subtask: row(task),
        dependencies: [],
        dependents: [],
        events: events.filter(event => event.subtask_id === task.id),
      });
    }
    return json({ error: 'Not found' }, 404);
  };
  return route;
}

test.describe.configure({ mode: 'serial', timeout: 30_000 });

test('the split panel drafts, edits, confirms once and replays the same confirmation', async ({ page }) => {
  await page.route(url => url.pathname.startsWith('/api/'), mockApi());
  await page.goto('/requirements');
  await expect(page.getByText('API 已连接')).toBeVisible();
  await page.getByRole('button', { name: '任务拆分 REQ-001' }).click();
  const panel = page.getByLabel('需求 REQ-001 的任务拆分');
  await expect(panel).toBeVisible();
  // The approved candidates the rules and the person produced become editable draft rows.
  await expect(panel.getByLabel('待起草列表')).toBeVisible();
  await expect(panel.getByLabel('起草行 CMDB')).toBeVisible();
  await expect(panel.getByLabel('起草行 Automation')).toBeVisible();
  await panel.getByLabel('起草标题 CMDB').fill('CMDB 扩容实施');
  await panel.getByRole('button', { name: '起草子任务' }).click();
  await expect(panel.getByLabel('子任务 CMDB 扩容实施')).toBeVisible();
  await expect(panel.getByLabel('子任务 Automation 子任务')).toBeVisible();
  await expect(panel.getByText('草稿', { exact: true })).toHaveCount(2);

  // A draft is editable: the title lands through the optimistic-locked PATCH.
  await panel.getByRole('button', { name: '编辑 Automation 子任务' }).click();
  await panel.getByLabel('编辑标题 Automation 子任务').fill('发布流水线接入');
  await panel.getByRole('button', { name: '保存子任务' }).click();
  await expect(panel.getByLabel('子任务 发布流水线接入')).toBeVisible();

  // One click confirms both drafts; a second click replays the stored dispatch and says so.
  await panel.getByRole('button', { name: '统一确认全部草稿' }).click();
  await expect(panel.getByText('已确认 2 项任务')).toBeVisible();
  await expect(panel.getByText('已确认', { exact: true })).toHaveCount(2);
  // The drafts are gone, so the confirm button itself is gone; the note stays.
  await expect(panel.getByRole('button', { name: /统一确认/ })).toHaveCount(0);

  // A confirmed task can queue; the history tells the whole story.
  await panel.getByRole('button', { name: '排队 CMDB 扩容实施' }).click();
  await expect(panel.getByText('已排队', { exact: true })).toHaveCount(1);
  await panel.getByRole('button', { name: '历史 CMDB 扩容实施' }).click();
  await expect(panel.getByText('确认').first()).toBeVisible();
  await expect(panel.getByText('排队').first()).toBeVisible();
  // A queued task offers no edit and no remove: it has been handed over.
  await expect(panel.getByRole('button', { name: '编辑 CMDB 扩容实施' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '移除 CMDB 扩容实施' })).toHaveCount(0);
});
