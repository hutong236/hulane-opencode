import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApiError, CONFIG_REFUSAL_MESSAGES, createConfigDraft, decodeConfigScan, discardConfigDraft,
  getConfigBackups, getConfigDiff, getConfigDraft, getMcpProbe, getConfigScan, restoreConfiguration,
  saveConfiguration, type ConfigScanView,
} from '../src/api/client.ts';
import {
  PROTECTED_TAG_HINT, PANEL_ACTIONS, alertTypeOf, applyMcpDisabled, artifactGroups, backupRows,
  diffRows, draftDisabledOf, formatDiffValue, globalSourceRows, mcpRows, parseDraftText, protectionLine,
  reduceConfigPanel, reduceDraftEditor, type ConfigPanelState, type DraftEditorEvent, type DraftEditorState,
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
        type: 'agents', state: 'listed', skipped: [{ name: 'bad name.md', reason: 'invalid_name' }],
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
        type: 'commands', state: 'listed', skipped: [],
        entries: [{
          name: 'review', kind: 'command', form: 'file', mode: '', description: 'Review',
          frontmatter: 'parsed', permissions: [], highRisk: false,
        }],
      },
      {
        type: 'skills', state: 'listed', skipped: [],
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

  const rows = mcpRows(scan, null);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].baseline, 'ok', 'the protected entry carries the baseline verdict');
  assert.equal(rows[1].baseline, 'external');
  assert.equal(rows[1].shape, '未声明命令');
  assert.equal(rows[1].host.kind, 'not_probed', 'no probe was read yet');

  const globalRows = globalSourceRows(scan);
  assert.deepEqual(globalRows.map(row => row.state), ['parsed', 'absent', 'listed', 'listed']);
  assert.equal(globalRows[0].detail, 'mcp.servers 条目：1');
});

test('the panel action surface has no write action: reading is the only thing it can do', () => {
  // CP3 (REQ-35) adds the liveness probe — a read — and nothing else: no process action exists.
  assert.deepEqual([...PANEL_ACTIONS], ['rescan', 'probe-liveness']);
});

/* -------------------------- WB-026 CP2 additions (REQ-34) -------------------------- */

const draftPayload = (): Record<string, unknown> => ({
  projectId: PROJECT_ID,
  revision: 2,
  content: { model: 'anthropic/haiku-4' },
  baselineSha256: 'b'.repeat(64),
  createdAt: '2026-12-09T10:00:00.000Z',
  updatedAt: '2026-12-09T10:05:00.000Z',
  persistence: 'in_process_restart_discards',
});

const diffPayload = (): Record<string, unknown> => ({
  baselineSha256: 'b'.repeat(64),
  currentSha256: 'c'.repeat(64),
  conflict: false,
  changes: [
    { op: 'updated', path: '/model', before: 'anthropic/claude-sonnet-4', after: 'anthropic/haiku-4' },
    { op: 'added', path: '/sandbox', after: { enabled: true } },
    { op: 'removed', path: '/mcp/servers/weather', before: { type: 'remote' } },
  ],
  summary: { added: 1, updated: 1, removed: 1 },
  protection: { evaluable: true, refusalReasons: [] },
});

const backupsPayload = (): Record<string, unknown> => ({
  backups: [
    { file: 'opencode.json.hulane-opencode.bak.1733740000000', timestamp: 1733740000000, sha256: 'd'.repeat(64) },
    { file: 'opencode.json.hulane-opencode.bak.1733730000000', timestamp: 1733730000000, sha256: 'e'.repeat(64) },
  ],
  currentSha256: 'f'.repeat(64),
});

type DraftEvent = Parameters<typeof reduceDraftEditor>[1];

function feedDraft(state: DraftEditorState, ...events: DraftEvent[]): DraftEditorState {
  return events.reduce(reduceDraftEditor, state);
}

test('every refusal reason has a fixed message and the reasons stay in sync with the API set', () => {
  const expected = ['no_draft', 'draft_exists', 'draft_revision_conflict', 'baseline_conflict',
    'format_invalid_content', 'format_invalid_request', 'format_jsonc_conflict', 'format_invalid_existing',
    'format_invalid_backup', 'backup_not_found', 'repository_unavailable', 'protected_mcp_deleted',
    'protected_mcp_disabled', 'protected_mcp_modified', 'protected_deny_deleted', 'protected_deny_added',
    'protected_shell_ask_deleted', 'protected_shell_ask_added', 'protected_policy_weakened',
    'protected_policy_modified', 'protected_deny_not_last'];
  for (const reason of expected) {
    assert.ok(Object.hasOwn(CONFIG_REFUSAL_MESSAGES, reason), `${reason} has a message`);
    assert.ok(CONFIG_REFUSAL_MESSAGES[reason as keyof typeof CONFIG_REFUSAL_MESSAGES].length > 5);
  }
  assert.equal(Object.keys(CONFIG_REFUSAL_MESSAGES).length, expected.length);
});

test('the draft decoders accept the contract shape and refuse broken answers', async () => {
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ draft: draftPayload() }), { status: 200 });
    const draft = await getConfigDraft(PROJECT_ID);
    assert.equal(draft.revision, 2);
    assert.equal(draft.persistence, 'in_process_restart_discards');
    assert.equal(draft.content.model, 'anthropic/haiku-4');

    globalThis.fetch = async () => new Response(JSON.stringify({ draft: { ...draftPayload(), revision: 0 } }),
      { status: 200 });
    await assert.rejects(getConfigDraft(PROJECT_ID), /结构不正确/);
    globalThis.fetch = async () => new Response(JSON.stringify({ draft: draftPayload(), extra: 'no' }), { status: 200 });
    const strict = await getConfigDraft(PROJECT_ID);
    assert.equal(JSON.stringify(strict).includes('extra'), false, 'unknown fields are dropped');

    globalThis.fetch = async () => new Response(JSON.stringify({ diff: diffPayload() }), { status: 200 });
    const diff = await getConfigDiff(PROJECT_ID);
    assert.equal(diff.conflict, false);
    assert.deepEqual(diff.summary, { added: 1, updated: 1, removed: 1 });
    assert.equal(diff.changes[1].before, undefined, 'an added change has no before value');

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ diff: { ...diffPayload(), conflict: 'yes' } }), { status: 200 });
    await assert.rejects(getConfigDiff(PROJECT_ID), /结构不正确/);

    // A summary that disagrees with the changes is refused as a whole.
    globalThis.fetch = async () => new Response(JSON.stringify({
      diff: { ...diffPayload(), summary: { added: 2, updated: 1, removed: 1 } },
    }), { status: 200 });
    await assert.rejects(getConfigDiff(PROJECT_ID), /结构不正确/);

    globalThis.fetch = async () => new Response(JSON.stringify(backupsPayload()), { status: 200 });
    const backups = await getConfigBackups(PROJECT_ID);
    assert.equal(backups.backups.length, 2);
    assert.ok(backups.backups[0].timestamp > backups.backups[1].timestamp, 'newest first');
    globalThis.fetch = async () => new Response(JSON.stringify({
      backups: [{ file: 'other.txt', timestamp: 1, sha256: 'd'.repeat(64) }], currentSha256: 'f'.repeat(64),
    }), { status: 200 });
    await assert.rejects(getConfigBackups(PROJECT_ID), /结构不正确/);
  } finally { globalThis.fetch = oldFetch; }
});

test('the CP2 requests map refusals to ApiError with the fixed Chinese message and reason', async () => {
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(
      JSON.stringify({ error: 'x', reason: 'protected_mcp_deleted' }), { status: 400 });
    const refused = await saveConfiguration(PROJECT_ID).then(() => null, (error: unknown) => error);
    assert.ok(refused instanceof ApiError);
    assert.equal((refused as ApiError).status, 400);
    assert.equal((refused as ApiError).reason, 'protected_mcp_deleted');
    assert.equal((refused as ApiError).message, CONFIG_REFUSAL_MESSAGES.protected_mcp_deleted);

    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'x', reason: 'baseline_conflict' }),
      { status: 409 });
    const conflict = await restoreConfiguration(PROJECT_ID, {
      timestamp: 1, expectedContentSha256: 'f'.repeat(64),
    }).then(() => null, (error: unknown) => error);
    assert.ok(conflict instanceof ApiError);
    assert.equal((conflict as ApiError).message, CONFIG_REFUSAL_MESSAGES.baseline_conflict);

    // An unknown reason keeps the generic status message.
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'x', reason: 'something_new' }),
      { status: 400 });
    await assert.rejects(saveConfiguration(PROJECT_ID), /HTTP 400/);

    // A 404 draft read is the no_draft message, and a discard refuses the same way.
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'x' }), { status: 404 });
    const missing = await getConfigDraft(PROJECT_ID).then(() => null, (error: unknown) => error);
    assert.ok(missing instanceof ApiError);
    assert.equal((missing as ApiError).message, CONFIG_REFUSAL_MESSAGES.no_draft);
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'x', reason: 'no_draft' }), { status: 404 });
    await assert.rejects(discardConfigDraft(PROJECT_ID), (error: unknown) =>
      error instanceof ApiError && error.reason === 'no_draft');

    // The happy paths decode: create returns the draft; save returns the write-back contract.
    globalThis.fetch = async () => new Response(JSON.stringify({ draft: draftPayload() }), { status: 201 });
    const created = await createConfigDraft(PROJECT_ID, { model: 'x' });
    assert.equal(created.revision, 2);
    globalThis.fetch = async () => new Response(JSON.stringify({
      saved: true, contentSha256: 'a'.repeat(64),
      backupFile: 'opencode.json.hulane-opencode.bak.1733740000000', draftDiscarded: true,
    }), { status: 200 });
    const saved = await saveConfiguration(PROJECT_ID);
    assert.equal(saved.saved, true);
    assert.equal(saved.draftDiscarded, true);
    globalThis.fetch = async () => new Response(JSON.stringify({
      saved: true, contentSha256: 'a'.repeat(64), backupFile: 'not-a-backup.txt', draftDiscarded: true,
    }), { status: 200 });
    await assert.rejects(saveConfiguration(PROJECT_ID), /结构不正确/);
  } finally { globalThis.fetch = oldFetch; }
});

test('the draft editor state machine moves draft/dirty/conflict/refused as the API does', () => {
  assert.deepEqual(feedDraft({ status: 'idle', text: '' }, { type: 'reset' }), { status: 'idle', text: '' });
  // While idle the typed text is the create-button input.
  const typed = feedDraft({ status: 'idle', text: '' }, { type: 'edit', text: '{ "model": "x" }' });
  assert.deepEqual(typed, { status: 'idle', text: '{ "model": "x" }' });
  const created = feedDraft(typed, { type: 'created', text: '{\n  "model": "x"\n}', revision: 1 });
  assert.equal(created.status, 'draft');
  if (created.status !== 'draft') throw new Error('unreachable');
  const dirty = feedDraft(created, { type: 'edit', text: '{ "model": "y" }' });
  assert.equal(dirty.status, 'dirty');
  // Editing back to the clean text returns to draft, not dirty.
  const backToClean = feedDraft(dirty, { type: 'edit', text: '{\n  "model": "x"\n}' });
  assert.equal(backToClean.status, 'draft');
  const conflict = feedDraft(dirty, { type: 'conflict', message: '基线冲突', reason: 'baseline_conflict' });
  assert.equal(conflict.status, 'conflict');
  if (conflict.status !== 'conflict') throw new Error('unreachable');
  assert.equal(conflict.message, '基线冲突');
  assert.equal(conflict.reason, 'baseline_conflict');
  // Editing out of a conflict returns to dirty with the same clean text.
  const recovered = feedDraft(conflict, { type: 'edit', text: '{ "model": "z" }' });
  assert.equal(recovered.status, 'dirty');
  if (recovered.status !== 'dirty') throw new Error('unreachable');
  assert.equal(recovered.cleanText, '{\n  "model": "x"\n}');
  const refused = feedDraft(recovered, { type: 'refused', message: '保护键拒绝', reason: 'protected_mcp_deleted' });
  assert.equal(refused.status, 'refused');
  // Saving to the server clears dirty and bumps the revision.
  const savedToServer = feedDraft(refused, { type: 'saved_to_server', text: '{ "model": "z" }', revision: 3 });
  assert.deepEqual(savedToServer, { status: 'draft', text: '{ "model": "z" }',
    cleanText: '{ "model": "z" }', revision: 3 });
  assert.deepEqual(feedDraft(savedToServer, { type: 'discarded' }), { status: 'idle', text: '' });
  // A conflict event without a draft is ignored instead of inventing one.
  assert.deepEqual(feedDraft({ status: 'idle', text: '' },
    { type: 'conflict', message: 'x', reason: 'baseline_conflict' }), { status: 'idle', text: '' });
});

test('diff and backup row helpers project the diff table and the restore list', () => {
  const rows = diffRows([
    { op: 'updated', path: '/model', before: 'a', after: 'b' },
    { op: 'added', path: '/x', after: { k: 1 } },
    { op: 'removed', path: '/y', before: 'old' },
  ]);
  assert.deepEqual(rows.map(row => row.opLabel), ['修改', '新增', '删除']);
  assert.equal(rows[0].before, '"a"');
  assert.equal(rows[0].after, '"b"');
  assert.equal(rows[1].before, '—');
  assert.equal(rows[2].after, '—');
  assert.equal(formatDiffValue({ long: 'x'.repeat(200) }).length, 120, 'long values are truncated');
  const backup = backupRows([
    { file: 'opencode.json.hulane-opencode.bak.1733740000000', timestamp: 1733740000000, sha256: 'd'.repeat(64) },
  ]);
  assert.equal(backup[0].timestampLabel, '2024-12-09 10:26:40 UTC');
  assert.equal(backup[0].sha256, 'd'.repeat(64), 'the row keeps the full hash; the table cell truncates');
});

test('parseDraftText accepts strict JSON objects only', () => {
  assert.equal(parseDraftText('{ "a": 1 }').valid, true);
  assert.deepEqual(parseDraftText('{ "a": 1 }').value, { a: 1 });
  assert.equal(parseDraftText('[1, 2]').valid, false, 'an array is not a draft');
  assert.equal(parseDraftText('"text"').valid, false);
  assert.equal(parseDraftText('null').valid, false);
  assert.equal(parseDraftText('{ broken').valid, false);
});

test('the protection summary line and the tag hint carry the no-override wording (C2)', () => {
  const scan = decodeConfigScan(scanPayload());
  for (const status of ['ok', 'error', 'unevaluable'] as const) {
    const line = protectionLine({ ...scan, project: { ...scan.project,
      protection: { ...scan.project.protection, status } } });
    assert.ok(line.includes('不得经普通 UI 覆盖'), `${status} line carries the hint`);
  }
  assert.ok(PROTECTED_TAG_HINT.includes('不得经普通 UI 覆盖'));
});

/* ------------------------- REQ-35 (WB-026 CP3) additions ------------------------- */

/** A probe answer exactly the shape the API emits, held with two host statuses. */
function probePayload(): Record<string, unknown> {
  return {
    probe: {
      held: true, reason: 'held',
      servers: [
        { name: 'hulane-control', status: 'connected' },
        { name: 'weather', status: 'failed' },
      ],
      declarations: {
        mode: 'read_only', hostLayer: 'opencode_mcp_list', configDerivedState: 'separate_surface',
        processEffects: 'none', commandExecution: 'none', credentials: 'none', notice: '只读探测声明。',
      },
    },
  };
}

test('the probe decoder accepts the contract shape, joins host statuses, and refuses broken answers', async () => {
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify(probePayload()), { status: 200 });
    const probe = await getMcpProbe(PROJECT_ID);
    assert.equal(probe.held, true);
    assert.deepEqual(probe.servers, [
      { name: 'hulane-control', status: 'connected' }, { name: 'weather', status: 'failed' },
    ]);
    assert.equal(probe.declarations.processEffects, 'none');

    // The host statuses join the rows; the entry the host does not name stays not probed.
    const scan = decodeConfigScan(scanPayload());
    scan.project.mcpServers.push({
      name: 'unprobed-entry', type: 'local', disabled: false, remote: false, url: false,
      command: { present: false, form: 'other', program: null, argc: null }, protectedEntry: false,
    } as never);
    const joined = mcpRows(scan, probe);
    assert.deepEqual(joined.map(row => row.host.kind), ['connected', 'failed', 'not_probed']);

    // Not-held and query-failed answers map to their row-level kinds, not to a host status.
    const notHeld = mcpRows(scan, { ...probe, held: false, reason: 'no_server', servers: null });
    assert.deepEqual(notHeld.map(row => row.host.kind), ['not_held', 'not_held', 'not_held']);
    const failedQuery = mcpRows(scan, { ...probe, reason: 'host_query_failed', servers: null });
    assert.deepEqual(failedQuery.map(row => row.host.kind), ['query_failed', 'query_failed', 'query_failed']);

    // A probe that does not declare the boundary is not rendered.
    for (const broken of [
      { ...probePayload(), probe: { ...probePayload().probe as Record<string, unknown>, held: 'yes' } },
      { probe: { ...probePayload().probe as Record<string, unknown>, servers: [{ name: 'x', status: 'zombie' }] } },
      { probe: { ...probePayload().probe as Record<string, unknown>,
        declarations: { ...(probePayload().probe as Record<string, unknown>).declarations,
          processEffects: 'spawns' } } },
      { probe: { ...probePayload().probe as Record<string, unknown>, servers: 'all-good' } },
    ] as unknown[]) {
      globalThis.fetch = async () => new Response(JSON.stringify(broken), { status: 200 });
      await assert.rejects(getMcpProbe(PROJECT_ID), /结构不正确/);
    }
  } finally { globalThis.fetch = oldFetch; }
});

test('the toggle helper edits exactly the named disabled flag of the draft text', () => {
  const draftText = JSON.stringify({
    model: 'keep',
    mcp: {
      servers: {
        weather: { type: 'remote', url: 'https://mcp.example.invalid/v1', disabled: false },
        other: { type: 'local', command: ['node', 'x.js'] },
      },
    },
    permissions: [{ action: 'shell', resource: '*', effect: 'ask' }],
  });
  // Disabling: only the one flag moves; every other byte of the object survives the round trip.
  const disabled = applyMcpDisabled(draftText, 'weather', true);
  assert.ok(disabled.ok);
  if (!disabled.ok) throw new Error('unreachable');
  const parsed = JSON.parse(disabled.text) as { mcp: { servers: Record<string, Record<string, unknown>> } };
  assert.equal(parsed.mcp.servers.weather.disabled, true);
  assert.equal(parsed.mcp.servers.other.disabled, undefined);
  assert.deepEqual(parsed.permissions, [{ action: 'shell', resource: '*', effect: 'ask' }]);
  assert.equal(parsed.model, 'keep');
  // The disabled state reads back for the switch.
  assert.deepEqual(draftDisabledOf(disabled.text), { weather: true, other: false });

  // Re-enabling writes false, not a deletion.
  const enabled = applyMcpDisabled(disabled.text, 'weather', false);
  assert.ok(enabled.ok);
  assert.deepEqual(draftDisabledOf((enabled as { text: string }).text), { weather: false, other: false });

  // Refusals: broken text, a missing entry, a non-object entry, and the protected entry anywhere.
  assert.equal(applyMcpDisabled('{ broken', 'weather', true).ok, false);
  assert.equal(applyMcpDisabled('[]', 'weather', true).ok, false);
  const noEntry = applyMcpDisabled(JSON.stringify({ mcp: { servers: { other: {} } } }), 'weather', true);
  assert.equal(noEntry.ok, false);
  if (!noEntry.ok) assert.ok(noEntry.message.includes('weather'));
  const badEntry = applyMcpDisabled(JSON.stringify({ mcp: { servers: { weather: 'text' } } }), 'weather', true);
  assert.equal(badEntry.ok, false);
  const protectedEntry = applyMcpDisabled(draftText, 'hulane-control', true);
  assert.equal(protectedEntry.ok, false, 'the protected entry has no toggle anywhere');
  if (!protectedEntry.ok) assert.equal(protectedEntry.message, PROTECTED_TAG_HINT);
  assert.equal(draftDisabledOf('not json'), null);
});
