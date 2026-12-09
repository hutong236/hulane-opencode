import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApiError, decodeConfigScan, getConfigScan, type ConfigScanView,
} from '../src/api/client.ts';
import {
  PANEL_ACTIONS, alertTypeOf, artifactGroups, globalSourceRows, mcpRows,
  reduceConfigPanel, type ConfigPanelState,
} from '../src/components/config-management.ts';

const PROJECT_ID = '12345678-1234-4234-8234-123456789abc';

/** A complete scan answer, exactly the shape the API emits for an installed project. */
function scanPayload(): Record<string, unknown> {
  return {
    projectId: PROJECT_ID,
    project: {
      config: { state: 'parsed', jsoncPresent: false },
      artifacts: [
        {
          type: 'agents', state: 'listed',
          entries: [
            {
              name: 'hulane-coder', kind: 'agent', form: 'file', mode: 'subagent',
              description: 'Coder', frontmatter: 'parsed',
              permissions: [
                { action: '*', resource: '*', effect: 'deny' },
                { action: 'shell', resource: '*', effect: 'ask' },
              ],
              highRisk: false,
            },
            {
              name: 'risky-helper', kind: 'agent', form: 'file', mode: 'subagent',
              description: 'Risky', frontmatter: 'parsed',
              permissions: [{ action: 'shell', resource: '*', effect: 'allow' }],
              highRisk: true,
            },
          ],
        },
        {
          type: 'commands', state: 'listed',
          entries: [{
            name: 'review', kind: 'command', form: 'file', mode: '', description: 'Review',
            frontmatter: 'parsed', permissions: [], highRisk: false,
          }],
        },
        {
          type: 'skills', state: 'listed',
          entries: [{ name: 'deploy-kit', kind: 'skill', form: 'directory', mode: '', description: '',
            frontmatter: 'none', permissions: [], highRisk: false }],
        },
      ],
      mcpServers: [
        {
          name: 'hulane-control', type: 'local', disabled: false, remote: false, url: false,
          command: { present: true, form: 'argv', program: 'node', argc: 2 }, protectedEntry: true,
        },
        {
          name: 'weather', type: 'remote', disabled: false, remote: true, url: true,
          command: { present: false, form: 'other', program: null, argc: null }, protectedEntry: false,
        },
      ],
      protection: {
        mcpDeny: true, denyLast: true, weakened: false, shellAsk: true, status: 'ok', hulaneControl: 'ok',
      },
    },
    global: {
      scopeBasis: 'injected', rootPresent: true,
      sources: [
        { type: 'config', state: 'parsed', mcpServerCount: 1 },
        { type: 'agents', state: 'absent', count: 0 },
        { type: 'commands', state: 'listed', count: 1 },
        { type: 'skills', state: 'listed', count: 2 },
      ],
    },
    catalog: {
      configVersion: 'a'.repeat(64),
      config: { state: 'parsed', jsoncPresent: false, schema: null, defaultModel: 'anthropic/sonnet', defaultAgent: null },
      auth: { state: 'parsed', providers: ['anthropic'] },
      providers: [{
        id: 'anthropic', name: 'anthropic', auth: 'configured', available: true,
        models: [{ key: 'anthropic/sonnet', name: 'Sonnet', available: true }],
      }],
      agents: [{
        id: 'hulane-coder', name: 'hulane-coder', source: 'hulane', mode: 'subagent',
        description: 'Coder', model: null, installed: true, configured: false, available: true, reason: null,
      }],
    },
    hulane: {
      status: 'ready',
      installer: { version: '0.1.0-dev', installedVersion: '0.1.0-dev', available: true },
      artifacts: {
        agents: { expected: [], installed: [], missing: [], outdated: [], extra: [] },
        commands: { expected: [], installed: [], missing: [], outdated: [], extra: [] },
        skills: { expected: [], installed: [], missing: [], outdated: [], extra: [] },
      },
      config: {
        plugin: { configured: true, current: true },
        mcp: { present: true, matches: true, disabled: false },
        permissions: { shellAsk: true, mcpDeny: true, denyLast: true, weakened: false },
      },
    },
    checks: [
      { code: 'cfg.protection.ok', level: 'ok', message: '基线完整。' },
      { code: 'cfg.mcp.remote_entry', level: 'warning', message: 'weather 为 remote 类型。' },
    ],
    declarations: {
      mode: 'read_only', mcpConnection: 'config_derived', globalScope: 'calibrated',
      credentials: 'names_only', notice: '只读扫描声明。',
    },
  };
}

test('the scan decoder accepts a complete answer and keeps the read-only declarations', () => {
  const scan = decodeConfigScan(scanPayload()) as ConfigScanView;
  assert.equal(scan.projectId, PROJECT_ID);
  assert.equal(scan.project.artifacts.length, 3);
  assert.equal(scan.project.mcpServers[0].protectedEntry, true);
  assert.equal(scan.project.protection.status, 'ok');
  assert.equal(scan.global.rootPresent, true);
  assert.deepEqual(scan.declarations, {
    mode: 'read_only', mcpConnection: 'config_derived', globalScope: 'calibrated',
    credentials: 'names_only', notice: '只读扫描声明。',
  });
  // Unknown fields the API must never send are dropped, never rendered.
  const leaky = scanPayload();
  (leaky.project as Record<string, unknown>).leakedSecret = 'sk-should-never-render';
  assert.equal(JSON.stringify(decodeConfigScan(leaky)).includes('sk-should-never-render'), false);
});

test('the scan decoder rejects broken inventories, markers and policy states', () => {
  const payload = scanPayload();
  assert.throws(() => decodeConfigScan({ ...payload, projectId: 'nope' }));
  assert.throws(() => decodeConfigScan({ ...payload, catalog: { ...payload.catalog, configVersion: 'short' } }));

  // An inventory set that is not exactly agents+commands+skills is refused.
  const missingInventory = structuredClone(payload) as Record<string, any>;
  missingInventory.project.artifacts = missingInventory.project.artifacts.slice(1);
  assert.throws(() => decodeConfigScan(missingInventory));

  // A highRisk marker that the rules do not support is refused.
  const badMarker = structuredClone(payload) as Record<string, any>;
  badMarker.project.artifacts[1].entries[0].highRisk = true;
  assert.throws(() => decodeConfigScan(badMarker));

  // A remote flag that disagrees with the type is refused.
  const badRemote = structuredClone(payload) as Record<string, any>;
  badRemote.project.mcpServers[1].remote = false;
  assert.throws(() => decodeConfigScan(badRemote));

  // A protection status that contradicts the booleans is refused.
  const badProtection = structuredClone(payload) as Record<string, any>;
  badProtection.project.protection.status = 'error';
  assert.throws(() => decodeConfigScan(badProtection));

  // A global source set that is not exactly the four sources is refused.
  const badGlobal = structuredClone(payload) as Record<string, any>;
  badGlobal.global.sources = badGlobal.global.sources.slice(1);
  assert.throws(() => decodeConfigScan(badGlobal));

  // A declaration that claims anything but read-only is refused.
  const badDeclarations = structuredClone(payload) as Record<string, any>;
  badDeclarations.declarations.mode = 'read_write';
  assert.throws(() => decodeConfigScan(badDeclarations));

  // Duplicate MCP entry names are refused.
  const duplicate = structuredClone(payload) as Record<string, any>;
  duplicate.project.mcpServers = [duplicate.project.mcpServers[0], { ...duplicate.project.mcpServers[0] }];
  assert.throws(() => decodeConfigScan(duplicate));
});

test('the scan request rejects answers that are not scans', async () => {
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ scan: { projectId: 'broken' } }), { status: 200 });
    await assert.rejects(getConfigScan(PROJECT_ID), /结构不正确/);
    globalThis.fetch = async () => new Response('not json', { status: 200 });
    await assert.rejects(getConfigScan(PROJECT_ID), /无效 JSON/);
    globalThis.fetch = async () => new Response('{"error":"Project not found"}', { status: 404 });
    await assert.rejects(getConfigScan(PROJECT_ID), (error: unknown) =>
      error instanceof ApiError && error.status === 404);
  } finally { globalThis.fetch = oldFetch; }
});

type PanelEvent = Parameters<typeof reduceConfigPanel>[1];

function feed(state: ConfigPanelState, ...events: PanelEvent[]): ConfigPanelState {
  return events.reduce(reduceConfigPanel, state);
}

test('the panel state machine moves idle→loading→ready and keeps only the newest scan', () => {
  assert.equal(feed({ status: 'idle' }, { type: 'load' }).status, 'loading');
  const ready = feed({ status: 'loading' }, { type: 'loaded', scan: decodeConfigScan(scanPayload()) });
  assert.equal(ready.status, 'ready');
  if (ready.status !== 'ready') throw new Error('unreachable');
  assert.equal(ready.scan.project.protection.status, 'ok');

  const replaced = feed(ready, { type: 'load' }, { type: 'loaded', scan: decodeConfigScan(scanPayload()) });
  assert.equal(replaced.status, 'ready');
  assert.equal(feed(ready, { type: 'failed', message: 'HTTP 409' }).status, 'error');
  assert.deepEqual(feed({ status: 'error', message: 'x' }, { type: 'reset' }), { status: 'idle' });
  // A failure never mutates a scan it was not given.
  const failed = feed(ready, { type: 'failed', message: 'broken' });
  assert.equal(failed.status, 'error');
  if (ready.status === 'ready') assert.equal(ready.scan.projectId, PROJECT_ID, 'the previous scan object is untouched');
});

test('checks map to alert levels and the group helpers project inventories and markers', () => {
  const scan = decodeConfigScan(scanPayload());
  assert.equal(alertTypeOf({ code: 'x', level: 'error', message: '' }), 'error');
  assert.equal(alertTypeOf({ code: 'x', level: 'warning', message: '' }), 'warning');
  assert.equal(alertTypeOf({ code: 'x', level: 'ok', message: '' }), 'success');

  const groups = artifactGroups(scan);
  assert.deepEqual(groups.map(group => group.key), ['skills', 'commands', 'agents']);
  assert.equal(groups[2].inventory?.entries.length, 2);

  const rows = mcpRows(scan);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].baseline, 'ok', 'the protected entry carries the baseline verdict');
  assert.equal(rows[1].baseline, 'external');
  assert.equal(rows[1].shape, '未声明命令');

  const globalRows = globalSourceRows(scan);
  assert.deepEqual(globalRows.map(row => row.state), ['parsed', 'absent', 'listed', 'listed']);
  assert.equal(globalRows[0].detail, 'mcp.servers 条目：1');
});

test('the panel action surface has no write action: reading is the only thing it can do', () => {
  assert.deepEqual([...PANEL_ACTIONS], ['rescan']);
});
