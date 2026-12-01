import { expect, test, type Route } from '@playwright/test';

/** The WB-009 page flow against a small in-memory API: link, flush, conflict, resolve, and the audit. */
const CMDB = '11111111-1111-4111-8111-111111111111';
const REQ = '33333333-3333-4333-8333-333333333333';
const VERSION = '66666666-6666-4666-8666-666666666666';
const SHA = '7'.repeat(64);
const HULANE = 'REQ-101';

interface Link {
  item: {
    id: string; requirement_id: string; requirement_version_id: string; version_sha256: string;
    project_id: string; project_slug: string; project_name: string; subtask_id: string | null;
    status: 'pending_local' | 'synced' | 'conflict'; revision: number; created_at: string; updated_at: string;
  };
  ref: {
    id: string; work_item_id: string; hulane_work_item_id: string;
    github_issue_url: string | null; github_issue_number: number | null; issue_pending: boolean;
    external_status: string; external_revision: number;
    last_synced_at: string | null; last_verified_at: string | null; updated_at: string;
  } | null;
}

function mockApi() {
  const links: Link[] = [];
  const events: Array<{ id: string; work_item_id: string; actor: string; action: string;
    detail: Record<string, unknown>; created_at: string }> = [];
  let seq = 0;
  const now = () => new Date().toISOString();
  const event = (workItemId: string, action: string, detail: Record<string, unknown> = {}) => {
    seq += 1;
    events.push({ id: `e-${seq}`, work_item_id: workItemId, actor: '本机操作者', action, detail, created_at: now() });
  };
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
      ] });
    }
    if (path === '/api/requirements' && method === 'GET') {
      return json({ requirements: [{
        id: REQ, requirement_key: 'REQ-001', title: 'CMDB 扩容', status: 'draft', current_version: 1, revision: 1,
        created_at: now(), updated_at: now(), content_sha256: SHA,
        content: { title: 'CMDB 扩容', background: '', goal: '', scope: '', risk: '低', priority: 'high',
          environment: '扩容依赖 MySQL 8', acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }] },
      }] });
    }
    if (path === `/api/requirements/${REQ}/work-items` && method === 'POST') {
      const body = request.postDataJSON() as {
        projectId: string; idempotencyKey: string; actor: string; hulaneWorkItemId?: string;
        create?: { title: string };
      };
      seq += 1;
      const hulaneId = body.hulaneWorkItemId ?? 'REQ-101';
      const pending = body.hulaneWorkItemId === undefined;
      const link: Link = {
        item: {
          id: `a2a2a2a2-0000-4000-8000-${String(seq).padStart(12, '0')}`,
          requirement_id: REQ, requirement_version_id: VERSION, version_sha256: SHA,
          project_id: body.projectId, project_slug: 'cmdb', project_name: 'CMDB', subtask_id: null,
          status: pending ? 'pending_local' : 'synced', revision: 1, created_at: now(), updated_at: now(),
        },
        ref: {
          id: `r-${seq}`, work_item_id: '', hulane_work_item_id: hulaneId,
          github_issue_url: pending ? null : `https://github.com/example/cmdb/issues/55`,
          github_issue_number: pending ? null : 55, issue_pending: pending,
          external_status: pending ? 'waiting_approval' : 'doing', external_revision: pending ? 1 : 7,
          last_synced_at: null, last_verified_at: null, updated_at: now(),
        },
      };
      link.ref!.work_item_id = link.item.id;
      links.push(link);
      event(link.item.id, pending ? 'pending' : 'linked', { hulane_work_item_id: hulaneId });
      return json(link, 201);
    }
    const listMatch = /^\/api\/requirements\/([^/]+)\/work-items$/.exec(path);
    if (listMatch && method === 'GET') return json({ links });
    const detailMatch = /^\/api\/requirements\/([^/]+)\/work-items\/([^/]+)$/.exec(path);
    if (detailMatch && method === 'GET') {
      const link = links.find(row => row.item.id === detailMatch[2]);
      if (link === undefined) return json({ error: 'Work item not found' }, 404);
      return json({ ...link, events: events.filter(row => row.work_item_id === link.item.id) });
    }
    const flushMatch = /^\/api\/requirements\/([^/]+)\/work-items\/([^/]+)\/flush$/.exec(path);
    if (flushMatch && method === 'POST') {
      const link = links.find(row => row.item.id === flushMatch[2]);
      if (link === undefined) return json({ error: 'Work item not found' }, 404);
      const body = request.postDataJSON() as { expectedRevision: number };
      if (link.item.revision !== body.expectedRevision || link.item.status !== 'pending_local') {
        return json({ error: 'The work item changed since it was loaded; reload and retry' }, 409);
      }
      link.item.status = 'synced';
      link.item.revision += 1;
      link.ref!.github_issue_url = 'https://github.com/example/cmdb/issues/401';
      link.ref!.github_issue_number = 401;
      link.ref!.issue_pending = false;
      link.ref!.external_revision = 2;
      link.ref!.external_status = 'planning';
      link.ref!.last_synced_at = now();
      link.item.updated_at = now();
      event(link.item.id, 'flush_synced', { issue: 401 });
      return json(link);
    }
    const verifyMatch = /^\/api\/requirements\/([^/]+)\/work-items\/([^/]+)\/verify$/.exec(path);
    if (verifyMatch && method === 'POST') {
      const link = links.find(row => row.item.id === verifyMatch[2]);
      if (link === undefined) return json({ error: 'Work item not found' }, 404);
      const body = request.postDataJSON() as { expectedRevision: number };
      if (link.item.revision !== body.expectedRevision) {
        return json({ error: 'The work item changed since it was loaded; reload and retry' }, 409);
      }
      link.ref!.external_revision += 1; // the read moved the external truth, as a real hydrate would
      link.ref!.last_verified_at = now();
      if (link.ref!.external_revision !== (link.ref?.external_revision ?? 0) - 1) {
        link.item.status = 'conflict';
        link.item.revision += 1;
        link.item.updated_at = now();
        event(link.item.id, 'conflict', { found: link.ref!.external_revision });
      }
      return json(link);
    }
    const resolveMatch = /^\/api\/requirements\/([^/]+)\/work-items\/([^/]+)\/resolve$/.exec(path);
    if (resolveMatch && method === 'POST') {
      const link = links.find(row => row.item.id === resolveMatch[2]);
      if (link === undefined) return json({ error: 'Work item not found' }, 404);
      const body = request.postDataJSON() as { expectedRevision: number };
      if (link.item.revision !== body.expectedRevision || link.item.status !== 'conflict') {
        return json({ error: 'The work item changed since it was loaded; reload and retry' }, 409);
      }
      link.item.status = 'synced';
      link.item.revision += 1;
      link.item.updated_at = now();
      event(link.item.id, 'conflict_resolved', {});
      return json(link);
    }
    return json({ error: 'Not found' }, 404);
  };
  return route;
}

test.describe.configure({ mode: 'serial', timeout: 30_000 });

test('the sync panel links, flushes to an Issue, raises a conflict and resolves it', async ({ page }) => {
  await page.route(url => url.pathname.startsWith('/api/'), mockApi());
  await page.goto('/requirements');
  await expect(page.getByText('API 已连接')).toBeVisible();
  await page.getByRole('button', { name: '工单同步 REQ-001' }).click();
  const panel = page.getByLabel('需求 REQ-001 的工单同步');
  await expect(panel).toBeVisible();
  // The offline creation: the ticket exists in the repository's hulane state, the Issue is not there yet.
  // antd renders the label on more than one node; the .ant-select wrapper is the clickable surface.
  const select = page.locator('.ant-select').filter({ has: page.getByRole('combobox', { name: '选择要关联的项目' }) });
  await select.click();
  await page.getByText('CMDB（cmdb）', { exact: true }).click();
  await panel.getByLabel('新工单标题').fill('CMDB 扩容接入');
  await panel.getByLabel('新工单验收标准（每行一条）').fill('构建通过\n验收可见');
  await panel.getByRole('button', { name: '关联工单' }).click();
  await expect(panel.getByLabel('工单链接 REQ-101')).toBeVisible();
  await expect(panel.getByText('待同步（离线已建单）')).toBeVisible();
  await expect(panel.getByText('Issue 未创建')).toBeVisible();

  // The online window flushes the ticket to its GitHub Issue.
  await panel.getByRole('button', { name: '冲刷 REQ-101' }).click();
  await expect(panel.getByText('已同步')).toBeVisible();
  await expect(panel.getByRole('link', { name: '打开 Issue 401' })).toBeVisible();

  // The verification reads the external truth and it moved: a conflict, stated plainly.
  await panel.getByRole('button', { name: '核验 REQ-101' }).click();
  await expect(panel.getByText('冲突（外部有变化）')).toBeVisible();
  await expect(panel.getByText(/外部状态与本地镜像不一致/)).toBeVisible();

  // Only a person's explicit confirmation clears it; the history says so.
  await panel.getByRole('button', { name: '确认外部为准 REQ-101' }).click();
  await expect(panel.getByText('已同步')).toBeVisible();
  await panel.getByRole('button', { name: '历史 REQ-101' }).click();
  await expect(panel.getByText(/发现冲突/)).toBeVisible();
  await expect(panel.getByText(/人工确认外部/)).toBeVisible();
  // A synced link offers neither flush nor resolve.
  await expect(panel.getByRole('button', { name: '冲刷 REQ-101' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '确认外部为准 REQ-101' })).toHaveCount(0);
});
