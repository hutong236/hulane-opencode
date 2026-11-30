import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';

/**
 * Real WB-010 flow on the page: a real API process, the real OpenCode CLI, a real registered repository and the real
 * page. Nothing under /api is mocked. No prompt is sent unless `WORKBENCH_REAL_MODEL_TEST=1` asks for it: a prompt is
 * run by the public model over the network, and a plain test run does not do that unasked.
 */
test.describe.configure({ mode: 'serial', timeout: 180_000 });

const run = promisify(execFile);
const CLI = process.env.OPENCODE_BIN ?? 'opencode';
/** `opencode v2.2.7` as the CLI prints it, or null when there is no such program. */
async function cliVersion(): Promise<string | null> {
  try {
    const { stdout } = await run(CLI, ['--version'], { encoding: 'utf8' });
    return stdout.replace(/\u001b\[[0-9;]*m/g, '').trim();
  } catch { return null; }
}

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const address = probe.address();
    const port = address && typeof address === 'object' ? address.port : 0;
    probe.close(() => resolve(port));
  });
});

interface ApiProcess { port: number; origin: string; stop(): Promise<void> }
let apiOutput = '';
async function startApi(workbenchRoot: string, dataDirectory: string): Promise<ApiProcess> {
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/server.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env, ...world.env, WORKBENCH_HOST: '127.0.0.1', WORKBENCH_API_PORT: String(port),
      WORKBENCH_DATA_DIR: dataDirectory,
      // A loaded runner starts the CLI slowly; a start cut short reads as a failure the page keeps showing.
      WORKBENCH_OPENCODE_START_TIMEOUT_MS: '90000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collect = (chunk: Buffer) => { apiOutput = (apiOutput + chunk.toString()).slice(-16_384); };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  process.on('exit', () => child.kill('SIGKILL'));
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null) throw new Error(`API exited during startup:\n${apiOutput}`);
    try { if ((await fetch(`${origin}/api/health`)).ok) break; } catch { /* not listening yet */ }
    if (attempt === 300) {
      child.kill('SIGKILL');
      throw new Error(`API did not become healthy:\n${apiOutput}`);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return { port, origin, stop: async () => { child.kill('SIGTERM'); await exited; } };
}

const world: { api?: ApiProcess; dataDirectory?: string; repo?: string; env?: Record<string, string> } = {};

test.beforeAll(async () => {
  const installed = await cliVersion();
  test.skip(installed !== 'opencode v2.2.7',
    `the real CLI prints ${String(installed)}; the page cases need opencode v2.2.7`);
  const workbenchRoot = dirname(test.info().config.configFile!);
  world.dataDirectory = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-oc-page-'));
  // The API process gets a home and XDG directories of its own, so that the OpenCode server it starts for a project
  // never reads or writes the developer's own OpenCode data.
  world.env = {
    HOME: join(world.dataDirectory, 'home'), XDG_DATA_HOME: join(world.dataDirectory, 'oc-data'),
    XDG_CONFIG_HOME: join(world.dataDirectory, 'oc-config'), XDG_STATE_HOME: join(world.dataDirectory, 'oc-state'),
    XDG_CACHE_HOME: join(world.dataDirectory, 'oc-cache'),
  };
  mkdirSync(world.env.HOME, { recursive: true });
  world.repo = join(world.dataDirectory, 'repo');
  mkdirSync(world.repo);
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', world.repo]);
  execFileSync('git', ['-C', world.repo, '-c', 'user.name=Workbench Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'init']);
  world.api = await startApi(workbenchRoot, world.dataDirectory);
});
test.afterAll(async () => {
  await world.api?.stop();
  if (world.dataDirectory) rmSync(world.dataDirectory, { recursive: true, force: true });
});

async function openProjects(page: Page): Promise<void> {
  const api = world.api!;
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const target = new URL(route.request().url());
    target.port = String(api.port);
    return route.continue({ url: target.href });
  });
  await page.goto('/projects');
  await expect(page.getByText('API 已连接')).toBeVisible();
}

test('the page starts a real server, opens a real read-only session, and stops the server', async ({ page }) => {
  await openProjects(page);
  await page.getByRole('textbox', { name: '仓库绝对路径' }).fill(world.repo!);
  await page.getByRole('textbox', { name: '项目标识' }).fill('ocpage');
  await page.getByRole('textbox', { name: '项目名称' }).fill('OCPage');
  await page.getByRole('button', { name: '登记仓库' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'OCPage' })).toBeVisible();

  await page.getByRole('button', { name: '打开 OCPage 的 OpenCode 会话' }).click();
  await expect(page.getByText('该项目还没有工作台管理的 OpenCode 服务')).toBeVisible();
  await page.getByRole('button', { name: '启动 OpenCode 服务' }).click();
  // A real start takes a moment. The page names whatever came of it, so a failed start fails this case at once,
  // with the state it failed in, instead of waiting out the whole timeout for a word that never comes.
  const panel = page.getByLabel('项目 OCPage 的 OpenCode 会话面板');
  await expect
    .poll(async () => panel.innerText(), { timeout: 150_000 })
    .toMatch(/运行中|连接超时|无法连接|版本不兼容|未找到 OpenCode CLI|只读 Agent 未通过验证|服务操作失败/);
  // Whatever it settled in is shown in the failure, so the next one names the state instead of a missing word.
  const settled = (await panel.innerText()).replace(/\s+/g, ' ');
  expect(settled, `the panel settled in: ${settled.slice(0, 400)}`).toContain('运行中');
  await expect(page.getByText('只读 Agent 已验证')).toBeVisible();
  await expect(page.getByText('OpenCode 2.2.7')).toBeVisible();

  // A real session: it runs the read-only agent from its first moment, and the conversation says so.
  await page.getByRole('button', { name: '新建只读会话' }).click();
  await expect(page.getByText('已切换 Agent：workbench-readonly')).toBeVisible({ timeout: 30_000 });
  const status = await (await fetch(`${world.api!.origin}/api/projects`)).json() as { projects: Array<{ id: string }> };
  const id = status.projects.at(-1)!.id;
  const sessionsResponse = await fetch(`${world.api!.origin}/api/projects/${id}/opencode/sessions`);
  const answer = await sessionsResponse.json();
  expect(sessionsResponse.status, JSON.stringify(answer)).toBe(200);
  expect((answer.sessions as Array<{ agent: string | null }>).every(session => session.agent === 'workbench-readonly'))
    .toBe(true);

  if (process.env.WORKBENCH_REAL_MODEL_TEST === '1') {
    // One real task for the public model, asked for explicitly: it reads the repository and answers.
    await page.getByLabel('任务输入').fill('Read README.md if there is one, else say: empty repository. Reply in one short line.');
    await page.getByRole('button', { name: '发送任务给只读 Agent' }).click();
    await expect(page.getByText('运行结束：succeeded', { exact: false })).toBeVisible({ timeout: 120_000 });
    await expect(page.getByLabel(/Agent 消息/).first()).toBeVisible();
  }

  // Stopping keeps the record of what ran, said to be stopped, and starting again is offered.
  await page.getByRole('button', { name: '停止 OpenCode 服务' }).click();
  await expect(page.getByText('已停止', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: '停止 OpenCode 服务' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '启动 OpenCode 服务' })).toBeEnabled();
  // Nothing was written into the project for all of this.
  expect(readdirSync(world.repo!).filter(name => name !== '.git')).toEqual([]);
  await page.keyboard.press('Escape');
});
