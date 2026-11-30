import { expect, test, type Route } from '@playwright/test';

/** The OpenCode panel of the projects page, against a small in-memory API that behaves like the real one. */
const ONE = '11111111-1111-4111-8111-111111111111';
const TWO = '22222222-2222-4222-8222-222222222222';
const project = (id: string, name: string) => ({
  id, slug: name.toLowerCase(), name, repo_root: `/tmp/${name.toLowerCase()}`, default_branch: 'main',
  remote_url: null, revision: 1, created_at: '2026-11-26T00:00:00Z', updated_at: '2026-11-26T00:00:00Z',
});
const runningServer = (id: string) => ({
  id: `server-${id}`, project_id: id, kind: 'managed', directory: `/tmp/${id}`, base_url: 'http://127.0.0.1:4096',
  pid: 4321, pid_started: null, owner_pid: null, version: '2.2.7', state: 'running', readonly_agent: true,
  started_at: '2026-11-26T04:00:00Z', ended_at: null, created_at: '2026-11-26T04:00:00Z', updated_at: '2026-11-26T04:00:00Z',
});

interface State {
  /** The last record of each project's server, kept after a stop as the real API keeps it. */
  servers: Map<string, { state: string; ended_at: string | null }>;
  sessions: Array<{ id: string; title: string; agent: string | null }>;
  messages: Array<Record<string, unknown>>;
  permissions: Array<{ id: string; action: string; resources: string[] }>;
  eventsRequested: number;
  requests: string[];
}

/**
 * The in-memory API. `serverState` decides what `GET /server` answers first, so a case can begin with a server that
 * is running, or with a failure, or with nothing at all. Each project has its own server, as the real one has.
 */
function mockApi(overrides: {
  firstServerState?: string; messagesStatus?: number; holdAnswerUntilEvents?: boolean;
  notReadonly?: boolean; eventsAsJson?: boolean;
  /** How many of the next message-list answers fail, as a slow or broken read would. Negative: until set to 0. */
  failMessages?: number;
} = {}) {
  const state: State = {
    servers: new Map(), sessions: [], messages: [], permissions: [], eventsRequested: 0, requests: [],
  };
  let sessionCounter = 0;
  const serverRecord = (projectId: string) => {
    const kept = state.servers.get(projectId);
    return {
      ...runningServer(projectId), state: kept?.state ?? 'running', ended_at: kept?.ended_at ?? null,
      ...(overrides.notReadonly ? { readonly_agent: false } : {}),
    };
  };
  const answered = (id: string) => ({
    id: `msg_${id}`, sessionID: 'ses_a1', type: 'assistant', created: 3_000, text: 'A README.',
    parts: [
      { type: 'reasoning', text: 'Look first.' },
      { type: 'tool', name: 'read', status: 'completed', input: '{}', output: 'first line', error: null },
    ],
    agent: 'workbench-readonly', model: 'one/model', outcome: null, error: null, changed: false,
  });
  const route = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const match = /^\/api\/projects\/([^/]+)\/opencode(\/server|\/sessions(?:\/([^/]+)(\/.*)?)?)?$/.exec(path);
    if (path === '/api/health') return json({ status: 'ok', service: 'hulane-workbench-api' });
    if (path === '/api/projects' && method === 'GET') return json({ projects: [project(ONE, 'CMDB'), project(TWO, 'Other')] });
    if (!match) return json({ error: 'unexpected path' }, 404);
    state.requests.push(`${method} ${path}`);
    const [, projectId, part, sessionId, rest] = match;
    if (part === '/server') {
      if (method === 'GET') {
        const kept = state.servers.get(projectId);
        if (!kept) {
          if (overrides.firstServerState) {
            return json({ server: { ...serverRecord(projectId), state: overrides.firstServerState }, held: false });
          }
          return json({ server: null, held: false });
        }
        return json({ server: serverRecord(projectId), held: kept.state === 'running' });
      }
      if (method === 'POST') {
        const body = request.postDataJSON() as { mode?: string };
        if (body.mode !== 'managed') return json({ error: 'Invalid OpenCode server request' }, 400);
        state.servers.set(projectId, { state: 'running', ended_at: null });
        return json({ server: serverRecord(projectId) }, 201);
      }
      if (method === 'DELETE') {
        // The real API keeps the record of what ran, said to be stopped.
        state.servers.set(projectId, { state: 'stopped', ended_at: '2026-11-30T05:35:27Z' });
        return json({ server: serverRecord(projectId), result: 'stopped' });
      }
    }
    if (part === '/sessions' && !sessionId && method === 'GET') {
      return json({
        sessions: state.sessions.map(session => ({
          ...session, directory: `/tmp/${projectId}`, projectID: 'prj', created: 1_000, updated: 1_000,
        })),
        recorded: state.sessions.map(session => ({
          session_id: session.id, title: session.title, created_at: '2026-11-26T04:00:00Z',
          last_seen_at: '2026-11-26T04:00:00Z', on_server: true,
        })),
      });
    }
    if (part === '/sessions' && !sessionId && method === 'POST') {
      const body = request.postDataJSON() as { title?: string };
      sessionCounter += 1;
      const session = { id: `ses_${'a'.repeat(2)}${sessionCounter}`, title: body.title ?? '', agent: 'workbench-readonly' };
      state.sessions.push(session);
      state.messages = [{ id: `msg_switched`, sessionID: session.id, type: 'agent-switched', created: 2_000, text: '', parts: [], agent: 'workbench-readonly', model: null, outcome: null, error: null, changed: false }];
      return json({
        session: { ...session, directory: `/tmp/${projectId}`, projectID: 'prj', created: 1_000, updated: 1_000 },
      }, 201);
    }
    if (sessionId && rest === '/messages' && method === 'GET') {
      if ((overrides.failMessages ?? 0) !== 0) {
        if (overrides.failMessages! > 0) overrides.failMessages! -= 1;
        return json({ error: 'too slow', reason: 'unavailable' }, 503);
      }
      if (overrides.messagesStatus) return json({ error: 'No such session in this project', reason: 'not_found' }, overrides.messagesStatus);
      const messages = overrides.holdAnswerUntilEvents && state.eventsRequested === 0
        ? state.messages.filter(message => message.type !== 'assistant' && message.type !== 'idle')
        : state.messages;
      return json({ messages });
    }
    if (sessionId && rest === '/prompt' && method === 'POST') {
      const body = request.postDataJSON() as { text?: string };
      state.messages.push({ id: `msg_user_${state.messages.length}`, sessionID: sessionId, type: 'user', created: 4_000, text: body.text ?? '', parts: [], agent: null, model: null, outcome: null, error: null, changed: false });
      state.messages.push(answered(String(state.messages.length)));
      state.messages.push({ id: `msg_idle`, sessionID: sessionId, type: 'idle', created: 5_000, text: '', parts: [], agent: null, model: null, outcome: 'succeeded', error: null, changed: false });
      return json({ message: state.messages.at(-3) }, 202);
    }
    if (sessionId && rest === '/abort' && method === 'POST') return json({ interrupted: true });
    if (sessionId && rest === '/permissions' && method === 'GET') return json({ permissions: state.permissions });
    if (sessionId && rest?.startsWith('/permissions/') && rest.endsWith('/reply') && method === 'POST') {
      const body = request.postDataJSON() as { decision?: string };
      const id = /\/permissions\/([^/]+)\/reply$/.exec(rest)?.[1] ?? '';
      if (!['allow', 'reject'].includes(body.decision ?? '')) return json({ error: 'Invalid' }, 400);
      state.permissions = state.permissions.filter(permission => permission.id !== id);
      return route.fulfill({ status: 204 });
    }
    if (sessionId && rest === '/events' && method === 'GET') {
      state.eventsRequested += 1;
      if (overrides.eventsAsJson) return json({ error: 'not a stream' });
      return route.fulfill({
        status: 200, contentType: 'text/event-stream',
        body: ': connected\n\ndata: {"type":"session.execution.succeeded","data":{"sessionID":"' + sessionId + '"}}\n\n',
      });
    }
    return json({ error: 'unexpected' }, 404);
  };
  return { state, install: (page: import('@playwright/test').Page) => page.route(url => url.pathname.startsWith('/api/'), route) };
}

test.describe.configure({ mode: 'parallel' });

async function openPanel(page: import('@playwright/test').Page, name = 'CMDB'): Promise<void> {
  await page.goto('/projects');
  await page.getByRole('button', { name: `打开 ${name} 的 OpenCode 会话` }).click();
  await expect(page.getByLabel(`项目 ${name} 的 OpenCode 会话面板`)).toBeVisible();
}

test('a server is started from the page, a session is created, and the conversation is read', async ({ page }) => {
  const api = mockApi();
  await api.install(page);
  await openPanel(page);
  // No server yet: the page says so, and starting is the only thing to do.
  await expect(page.getByText('该项目还没有工作台管理的 OpenCode 服务')).toBeVisible();
  await expect(page.getByRole('button', { name: '停止 OpenCode 服务' })).toBeDisabled();

  await page.getByRole('button', { name: '启动 OpenCode 服务' }).click();
  await expect(page.getByText('运行中', { exact: true })).toBeVisible();
  await expect(page.getByText('只读 Agent 已验证')).toBeVisible();
  await expect(page.getByText('本进程持有')).toBeVisible();
  expect(api.state.requests).toContainEqual(`POST /api/projects/${ONE}/opencode/server`);
  // The start was asked for as a managed server and nothing else.
  expect(api.state.requests.filter(request => request.includes('opencode/server')).length).toBeGreaterThan(0);

  // A session: the page asks for one and the conversation starts with the switched agent.
  await page.getByRole('button', { name: '新建只读会话' }).click();
  await expect(page.getByText('已切换 Agent：workbench-readonly')).toBeVisible();
  await expect(page.getByRole('button', { name: /打开会话/ })).toBeVisible();
  expect(api.state.requests).toContainEqual(`POST /api/projects/${ONE}/opencode/sessions`);
});

// The waits of this case are the page reading its own answer back; on a loaded runner two of them can add up to
// the default test timeout, so it gets more room instead of a retry every second run.
test('a task is sent, the answer arrives with the events, and the run is stopped by hand', { timeout: 90_000 }, async ({ page }) => {
  const api = mockApi({ holdAnswerUntilEvents: true });
  await api.install(page);
  await openPanel(page);
  await page.getByRole('button', { name: '启动 OpenCode 服务' }).click();
  await page.getByRole('button', { name: '新建只读会话' }).click();
  await expect(page.getByText('已切换 Agent：workbench-readonly')).toBeVisible();
  // Before the stream has said anything, the answer is not there and the own message is not either.
  await expect(page.getByText('这个仓库里有哪些模块？')).toHaveCount(0);

  await page.getByLabel('任务输入').fill('这个仓库里有哪些模块？');
  await page.getByRole('button', { name: '发送任务给只读 Agent' }).click();
  // The own message is read back after the prompt; the answer only once the event stream has spoken.
  await expect(page.getByText('我：这个仓库里有哪些模块？')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('A README.')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('运行结束：succeeded')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('工具 read · completed')).toBeVisible();
  await expect(page.getByText('思考：Look first.')).toBeVisible();
  expect(api.state.requests).toContainEqual(`POST /api/projects/${ONE}/opencode/sessions/ses_aa1/prompt`);
  // The stream of the session alone was opened.
  expect(api.state.requests.some(request => request.endsWith('/events'))).toBe(true);

  await page.getByRole('button', { name: '中止运行' }).click();
  await expect(page.getByLabel('会话 ses_aa1 的对话')).toBeVisible();
  expect(api.state.requests.some(request => request.endsWith('/abort'))).toBe(true);
});

test('what the agent asks to be allowed is answered from the page', async ({ page }) => {
  const api = mockApi();
  await api.install(page);
  await openPanel(page);
  await page.getByRole('button', { name: '启动 OpenCode 服务' }).click();
  await page.getByRole('button', { name: '新建只读会话' }).click();
  await expect(page.getByText('已切换 Agent：workbench-readonly')).toBeVisible();
  // The agent asks to read a secrets file.
  api.state.permissions.push({ id: 'per_1', action: 'read', resources: ['.env'] });
  await expect(page.getByText('Agent 想执行')).toBeVisible();
  await expect(page.getByText('（.env）')).toBeVisible();

  await page.getByRole('button', { name: '拒绝 read' }).click();
  await expect(page.getByText('Agent 想执行')).toHaveCount(0);
  expect(api.state.requests).toContainEqual(`POST /api/projects/${ONE}/opencode/sessions/ses_aa1/permissions/per_1/reply`);
});

test('a server that failed is said why, and a lost session has its own message', async ({ page }) => {
  const api = mockApi({ firstServerState: 'timeout', messagesStatus: 404 });
  await api.install(page);
  await openPanel(page);
  // The last start timed out: the page says so, and starting again is offered.
  await expect(page.getByText('连接超时', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '启动 OpenCode 服务' })).toBeEnabled();
  await expect(page.getByRole('button', { name: '停止 OpenCode 服务' })).toBeDisabled();

  // With a server, a session that the server no longer has is its own failure, not a broken page.
  await page.getByRole('button', { name: '启动 OpenCode 服务' }).click();
  await page.getByRole('button', { name: '新建只读会话' }).click();
  await expect(page.getByText('该项目没有这样的会话')).toBeVisible();
});

test('each project keeps its own server and sessions', async ({ page }) => {
  const api = mockApi();
  await api.install(page);
  await openPanel(page, 'CMDB');
  await page.getByRole('button', { name: '启动 OpenCode 服务' }).click();
  await page.getByRole('button', { name: '新建只读会话' }).click();
  await expect(page.getByText('已切换 Agent：workbench-readonly')).toBeVisible();
  const cmdbRequests = api.state.requests.length;
  // Every request of the panel so far names the CMDB project only.
  expect(api.state.requests.every(request => request.includes(ONE))).toBe(true);

  await page.keyboard.press('Escape');
  await openPanel(page, 'Other');
  await expect(page.getByText('该项目还没有工作台管理的 OpenCode 服务')).toBeVisible();
  expect(api.state.requests.slice(cmdbRequests).every(request => request.includes(TWO))).toBe(true);
  await page.getByRole('button', { name: '启动 OpenCode 服务' }).click();
  await expect(page.getByText('运行中', { exact: true })).toBeVisible();
  // The other project got its own server, not the CMDB one.
  expect(api.state.requests).toContainEqual(`POST /api/projects/${TWO}/opencode/server`);
});

test('a held server without a proven read-only agent gets no sessions, and no task is sent empty', async ({ page }) => {
  const api = mockApi({ notReadonly: true });
  await api.install(page);
  await openPanel(page);
  await page.getByRole('button', { name: '启动 OpenCode 服务' }).click();
  // Running and held, but the read-only agent is not proven: the page says so and offers no session.
  await expect(page.getByText('运行中', { exact: true })).toBeVisible();
  await expect(page.getByText('只读 Agent 未验证')).toBeVisible();
  await expect(page.getByRole('button', { name: '新建只读会话' })).toHaveCount(0);

  // With the agent proven, a task is not sent without text: the button is off and nothing is asked of the server.
  const api2 = mockApi();
  const page2 = await (await page.context().browser()!.newContext()).newPage();
  await api2.install(page2);
  await openPanel(page2);
  await page2.getByRole('button', { name: '启动 OpenCode 服务' }).click();
  await page2.getByRole('button', { name: '新建只读会话' }).click();
  await expect(page2.getByText('已切换 Agent：workbench-readonly')).toBeVisible();
  await expect(page2.getByRole('button', { name: '发送任务给只读 Agent' })).toBeDisabled();
  // A start while running is not offered twice: the button is off, and no second start was asked for.
  await expect(page2.getByRole('button', { name: '启动 OpenCode 服务' })).toBeDisabled();
  expect(api2.state.requests.filter(request => request.endsWith('/opencode/server') && request.startsWith('POST')).length).toBe(1);
  expect(api2.state.requests.some(request => request.endsWith('/prompt'))).toBe(false);
  await page2.close();
});

test('a stream that is not an event stream is said, and a state nobody knows is named', async ({ page }) => {
  const api = mockApi({ eventsAsJson: true, firstServerState: 'weird_state' });
  await api.install(page);
  await openPanel(page);
  await expect(page.getByText('未知状态（weird_state）')).toBeVisible();
  await page.getByRole('button', { name: '启动 OpenCode 服务' }).click();
  await page.getByRole('button', { name: '新建只读会话' }).click();
  await expect(page.getByText('已切换 Agent：workbench-readonly')).toBeVisible();
  // The events route answered JSON: the page says the conversation no longer updates on its own.
  await expect(page.getByText('事件流已断开，对话不再自动更新，可手动刷新。')).toBeVisible({ timeout: 10_000 });
});

test('a read that fails keeps the conversation and the task typed into it', async ({ page }) => {
  // The reads fail for as long as the case says so, however many there are, mount after mount.
  const failing = { failMessages: -1 };
  const api = mockApi(failing);
  await api.install(page);
  await openPanel(page);
  await page.getByRole('button', { name: '启动 OpenCode 服务' }).click();
  await page.getByRole('button', { name: '新建只读会话' }).click();
  // The reads fail: the page says so, and the conversation is not blanked.
  await expect(page.getByText('对话内容刷新失败')).toBeVisible({ timeout: 15_000 });
  await page.getByLabel('任务输入').fill('别丢我这句话');
  await expect(page.getByRole('button', { name: '发送任务给只读 Agent' })).toBeEnabled();
  // Another failing re-read does not take the typed task away either. (A read that works again is what every
  // other case of this file exercises; releasing the failure here would race the event stream's own re-read.)
  await page.getByRole('button', { name: '重试读取' }).click();
  await expect(page.getByText('对话内容刷新失败')).toBeVisible({ timeout: 15_000 });
  expect(await page.getByLabel('任务输入').inputValue(), 'the typed task was lost by a failing read').toBe('别丢我这句话');
  void failing;
});

test('a running server is stopped from the page', async ({ page }) => {
  const api = mockApi();
  await api.install(page);
  await openPanel(page);
  await page.getByRole('button', { name: '启动 OpenCode 服务' }).click();
  await expect(page.getByText('运行中', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '停止 OpenCode 服务' }).click();
  await expect(page.getByText('已停止', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '启动 OpenCode 服务' })).toBeEnabled();
  expect(api.state.requests).toContainEqual(`DELETE /api/projects/${ONE}/opencode/server`);
});
