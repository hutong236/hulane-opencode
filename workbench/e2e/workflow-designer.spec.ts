import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

/**
 * The REQ-27 (WB-027 CP2) designer acceptance chain on the real dev stack, zero retries: the designer
 * page loads under the seven-part shell (the menu keeps highlighting 工作流中心), a draft is built on
 * the canvas (palette chips, the connect mode's edge, the honest state badge and its removal),
 * saved, previewed (the zero-write drawer with the topological order), published through the
 * Popconfirm, and the published workflow then starts by name from the start face — the run freezes the
 * pointer's version and shows up in the runs list. The publish bytes carry no layout fields (D3).
 */
test.describe.configure({ mode: 'serial', timeout: 180_000 });

const PUBLISH_NAME = 'designer-flow';
const WORKFLOW_NAME_PATTERN = new RegExp(`${PUBLISH_NAME} v\\d+`);

test.beforeAll(async () => {
  // A real registered repository (the registration guard demands a Git root) and one execution work
  // item seeded over a fresh requirement version — the same shape the runs start face consumes.
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-designer-e2e-'));
  process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
  const repo = join(scratch, 'cmdb');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  const registered = await fetch('http://127.0.0.1:4000/api/projects', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: realpathSync(repo), slug: 'cmdb', name: 'CMDB' }),
  });
  expect(registered.status).toBe(201);
  const project = (await registered.json()) as { id: string };

  const requirement = await fetch('http://127.0.0.1:4000/api/requirements', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requirementKey: 'REQ-703', title: '设计器链路', background: '', goal: '', scope: '',
      priority: 'medium', risk: '低', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
      actor: 'alice', summary: '初稿',
    }),
  });
  expect(requirement.status).toBe(201);
  const versions = (await (await fetch(`http://127.0.0.1:4000/api/requirements/${(await requirement.json()).id}/versions`)).json()) as
    { versions: Array<{ id: string }> };
  const versionId = versions.versions.at(-1)!.id;

  // The scaffold has no work-item API: the binding row is seeded through the API's own SQLite (WAL lets
  // a short second connection live between requests), the real-workflow precedent.
  const { default: Sqlite } = await import('better-sqlite3');
  const dataDirectory = process.env.WORKBENCH_DATA_DIR!;
  const seed = new (Sqlite as unknown as new (path: string) => { prepare: (sql: string) => { run: (...args: unknown[]) => void }; close: () => void })(
    join(dataDirectory, 'workbench.sqlite'));
  seed.prepare(`INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'wb-027-e2e', '{}', ?, ?)`)
    .run('e1e1e1e1-0000-4000-8000-000000000001', project.id, versionId,
      new Date().toISOString(), new Date().toISOString());
  seed.close();
});

test('the designer edits, saves, previews, publishes, and the run starts by name and shows up', async ({ page }) => {
  // Deep link: the exact sub-route keeps its URL, the breadcrumb and the menu stay 工作流中心.
  await page.goto('/workflows/designer');
  await expect(page).toHaveURL(/\/workflows\/designer$/);
  await expect(page.getByRole('heading', { name: '工作流中心' })).toBeVisible();
  await expect(page.getByText('API 已连接')).toBeVisible();
  await expect(page.getByRole('menuitem', { name: '工作流中心' })).toHaveClass(/menu-item-selected/);
  await expect(page.locator('[aria-label="工作流设计器"]')).toBeVisible();

  // The toolbar: name the publish, create the draft, build the canvas from the palette.
  await page.getByLabel('发布名（新建草稿用）').fill(PUBLISH_NAME);
  await page.getByRole('button', { name: '新建空白草稿' }).click();
  await expect(page.getByLabel('状态条')).toContainText('修订 r1');
  await page.getByRole('button', { name: '添加受理' }).click();
  await expect(page.locator('[data-step-key="intake-1"]')).toBeVisible();
  await page.getByRole('button', { name: '添加设计' }).click();
  await expect(page.locator('[data-step-key="design-1"]')).toBeVisible();
  await expect(page.getByLabel('状态条')).toContainText('节点 2/50');

  // The honest state (REQ-37 D6 收窄): an agent step carries the 只读代理 badge and the sidebar note;
  // then it goes.
  await page.getByRole('button', { name: '添加Agent' }).click();
  const agentNode = page.locator('[data-step-key="agent-1"]');
  await expect(agentNode).toBeVisible();
  await expect(agentNode).toContainText('只读代理');
  await agentNode.click();
  await expect(page.getByLabel('属性侧栏')).toContainText('将以只读代理执行');
  await page.getByRole('button', { name: '删除节点' }).click();
  await page.getByRole('button', { name: '确认删除' }).click();
  await expect(page.locator('[data-step-key="agent-1"]')).toHaveCount(0);

  // The connect mode wires the edge intake → design; the status bar counts the dependency.
  await page.getByLabel('连线模式开关').click();
  await page.locator('[data-step-key="intake-1"]').click();
  await page.locator('[data-step-key="design-1"]').click();
  await expect(page.getByLabel('状态条')).toContainText('依赖 1 条');

  // Save: the revision advances and the save state says so.
  await page.getByRole('button', { name: '保存草稿' }).click();
  await expect(page.getByLabel('状态条')).toContainText(/已保存 \d{2}:\d{2}:\d{2}/);
  await expect(page.getByLabel('状态条')).toContainText('修订 r2');

  // Preview: the read-only drawer shows the topological order of the saved bytes and nothing else.
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await expect(page.getByLabel('预览抽屉')).toBeVisible();
  await expect(page.getByText('只读预览 · 与发布同一校验 · 零副作用')).toBeVisible();
  await expect(page.getByLabel('拓扑推进序')).toContainText('intake-1');
  await expect(page.getByLabel('拓扑推进序')).toContainText('design-1');
  await expect(page.getByText('模拟推进为推演呈现，不产生真实运行')).toBeVisible();
  await page.getByLabel('预览抽屉').getByRole('button', { name: 'Close' }).click();

  // Publish through the Popconfirm; the pointer moves and the success says the start face can use it.
  // (antd inserts a space in two-character button text, so the confirm's name is matched loosely.)
  const publishResponse = page.waitForResponse(response =>
    response.url().endsWith('/publish') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '发布', exact: true }).click();
  await page.getByRole('button', { name: /^发\s*布$/ }).last().click();
  const published = await publishResponse;
  expect(published.status(), await published.text()).toBe(200);
  await expect(page.getByText(/已发布.*designer-flow v1/)).toBeVisible({ timeout: 15_000 });

  // D3: the published canonical bytes carry the steps alone — no layout fields ever travel.
  const pointerResponse = await fetch(`http://127.0.0.1:4000/api/workflows/designer/published/${PUBLISH_NAME}`);
  expect(pointerResponse.status).toBe(200);
  const pointer = (await pointerResponse.json()) as { definition: { schema_json: string } };
  const canonical = JSON.parse(pointer.definition.schema_json) as Record<string, unknown>;
  assertNoLayout(canonical);

  // The start face: the published workflow is selectable, starts by name, and the run shows up.
  await page.getByRole('menuitem', { name: '工作流中心' }).first().click();
  await expect(page).toHaveURL(/\/workflows$/);
  // The antd Select carries the aria-label on the container and the inner combobox alike; the
  // container div is the click target that opens the dropdown. The virtual list renders the option
  // roles in a hidden accessibility copy and the visible entries as plain generics — the option role
  // proves the entry is there, the visible-text locator (last in DOM) is what actually clicks.
  await page.locator('div[aria-label="选择已发布工作流"]').click();
  await expect(page.getByRole('option', { name: new RegExp(`${PUBLISH_NAME}（当前 v\\d+）`) })).toHaveCount(1);
  await page.getByText(new RegExp(`^${PUBLISH_NAME}（当前 v\\d+）$`)).last().click();
  await page.getByLabel('执行工作项 ID').fill('e1e1e1e1-0000-4000-8000-000000000001');
  // The start button's accessible name is its aria-label (the visible label swaps with the choice).
  await page.getByRole('button', { name: '启动工作流运行' }).click();
  const runRow = page.getByLabel('工作流运行列表').getByRole('row').filter({ hasText: WORKFLOW_NAME_PATTERN });
  await expect(runRow.first()).toBeVisible({ timeout: 15_000 });
  await expect(runRow.first()).toContainText('待执行');
});

/** The canonical document must not know the canvas: no layout key anywhere in the published bytes. */
function assertNoLayout(document: Record<string, unknown>): void {
  expect(Object.keys(document)).toEqual(['steps']);
  for (const step of document.steps as Array<Record<string, unknown>>) {
    expect(Object.keys(step).every(key => ['key', 'kind', 'dependsOn', 'timeoutMs', 'payload'].includes(key))).toBe(true);
  }
}
