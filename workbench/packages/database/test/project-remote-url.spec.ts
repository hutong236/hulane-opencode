import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import { WorkbenchDatabase, applyMigrations, BASE_MIGRATIONS } from '../src/index.ts';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const directory = (prefix: string) => mkdtempSync(join(realpathSync(tmpdir()), prefix));
const LEGACY_ID = '11111111-1111-4111-8111-111111111111';

test('every shipped migration keeps its published checksum', () => {
  // Editing an applied migration makes every existing database refuse to start with "Migration history mismatch".
  // One dropped letter in an index name slipped through review once before this list existed.
  assert.deepEqual(BASE_MIGRATIONS.map(migration => [migration.version, migration.name, sha256(migration.sql)]), [
    [1, 'workbench_initial_schema', 'd6210700ab7384286754f5529cd7da5a69cd028180d185f13838dc404c4da3ad'],
    [2, 'project_remote_url', '58805dfe62ef81978f83a2ca49f562a6e4176d767ce7c0ea91ce6b34d29f44b6'],
    [3, 'project_tags', '061eb74850dd0fc5663f9cc6d924fcdab4440de388161cc2741b2bdce056745d'],
    [4, 'requirement_version_authors_and_immutability', 'afc91313e7d8512fed1f38fcf173b18af49437589a05a75ccb2db9df7bf29f97'],
    [5, 'opencode_servers', '722ef24cd56c56c1571c60a2a552f792c3a90588d63b94e7ac071838495abc9f'],
    [6, 'opencode_sessions', 'e88012eba1209f0ea5979af20afe497957afb9d7d8d1a59a4467e860280bea52'],
    [7, 'impact_analysis', '9475aeea5fa6b4ecc4dfba6e029991239a02e37aeeccec53d6a4c5da0966c813'],
    [8, 'requirement_subtasks', 'ee85e12e06da289d394e4c9250740ec4b2ba191dc6fc113f78ec62d983d01859'],
    [9, 'work_item_sync', '02710148a055646c57bbfac6e5bfb658714d19d251303f6747b865141135274c'],
    [10, 'job_queue', 'e27613c7ef4c568f99354afaa0db40f0726e96f14ad32e656e616161ecf2f0ac'],
    [11, 'workflow_engine', '830c2947ccd5edf9cd36b795e4efa749e9d5665339663f9bc9c2c764fa5b8f4c'],
    [12, 'execution_event_streams', '8c57c0a4356acc3208154a222ebfd2066e7984272e4b0cb801f8f7611f88d68c'],
    [13, 'approval_center', '466cc128f01c585c804d852cc3bafdbd89714b6f190ac283f16d4bff8531fba5'],
    [14, 'cross_project_task_dag', 'fa461c5738ea0636b39510b712f74cbcd7b3fe7bd66de5775f57a3a0f0f360aa'],
    [15, 'work_item_workspaces', '4add8a2768602c2108f01f217a8f1270ea018489e5a27f876903d7a85d5c67b4'],
    [16, 'cross_project_scheduler', '8f5ab303b8dceeca13ea1f7af3eb680c1f15518f1662e40ecef7224677a00889'],
    [17, 'crash_recovery', '6a305509cf4ca0064854d64f6e71d296ef683f510e737aeccf55ecd153047069'],
    [18, 'test_runs', '877878c8c07444e2bdc1267d3fe59afb2323a11e618915add5b0ac89da28f797'],
    [19, 'requirement_acceptance', '09b64ad78b71bb3f16a1eabddb9d19dada919c0200015ba29e048038037e43b4'],
    [20, 'workflow_designer', '0d105ea8a773fa02c9d276c807d4b5995814231bb3a2a82d1f6e4f080ddc9e77'],
    [21, 'workflow_publish_draft_deleted', '750bffac98f367283f01e998b5c2d81617ec7c2bab7636e91a6dac832b2b9281'],
    [22, 'config_write_audit', '902282a41ac409256e3b96dd9da96af37ca67125c5b0ed0aa67af6d602cb3f00'],
    // REQ-49: the v23 trigger drops that make the requirement domain deletable.
    [23, 'requirement_domain_deletable', '9e4b9f341111bd2d6ee8290d427217a912b1ea23dd62718640853169f73b2f82'],
    // REQ-51: the v24 trigger drops that retire the last two audit-table trigger pairs.
    [24, 'audit_tables_deletable', '7e18bd8ee18e366a53d480bf45692a556b9229194f1e31b1d306eb9bc136e45c'],
  ]);
});

test('a project keeps its default branch and its remote, or no remote at all', () => {
  const dir = directory('wb-remote-url-');
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const withRemote = database.projects.create({
      slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb', defaultBranch: 'trunk', remoteUrl: 'https://github.com/example/cmdb.git',
    });
    assert.equal(withRemote.default_branch, 'trunk');
    assert.equal(withRemote.remote_url, 'https://github.com/example/cmdb.git');
    assert.equal(database.projects.find(withRemote.id)?.remote_url, 'https://github.com/example/cmdb.git');
    // Left out and null both mean "no origin"; the branch still falls back to main.
    for (const input of [{ slug: 'plain', name: 'Plain', repoRoot: '/tmp/plain' },
      { slug: 'none', name: 'None', repoRoot: '/tmp/none', remoteUrl: null }]) {
      const project = database.projects.create(input);
      assert.equal(project.remote_url, null);
      assert.equal(project.default_branch, 'main');
    }
    // Renaming, listing and finding all carry the column through. Rows created in the same millisecond share a
    // created_at, so the list order falls back to the random id: compare without depending on it.
    database.projects.updateName(withRemote.id, withRemote.revision, 'CMDB Core');
    assert.deepEqual(database.projects.list().map(project => [project.name, project.remote_url]).sort(), [
      ['CMDB Core', 'https://github.com/example/cmdb.git'], ['Plain', null], ['None', null],
    ].sort());
    assert.equal(database.projects.find(withRemote.id)?.name, 'CMDB Core');
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a database from the release before the remote column keeps its projects and gains the column on the next start', () => {
  const dir = directory('wb-remote-upgrade-');
  const file = join(dir, 'workbench.sqlite');
  // A database as the previous release left it: the first migration only and a project registered without a remote.
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 1));
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,default_branch,created_at,updated_at)
      VALUES (?, 'legacy', 'Legacy', '/tmp/legacy', 'main', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`).run(LEGACY_ID);
    assert.equal(old.pragma('user_version', { simple: true }), 1);
  } finally { old.close(); }

  const upgraded = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const legacy = upgraded.projects.find(LEGACY_ID);
    assert.equal(legacy?.name, 'Legacy');
    assert.equal(legacy?.default_branch, 'main', 'a stored default branch is not rewritten by the upgrade');
    assert.equal(legacy?.remote_url, null, 'a project from before the column has no recorded remote');
    assert.deepEqual(upgraded.connection.prepare('SELECT version, sha256 FROM schema_migrations ORDER BY version').all(),
      BASE_MIGRATIONS.map(migration => ({ version: migration.version, sha256: sha256(migration.sql) })));
    assert.equal(upgraded.projects.create({ slug: 'new', name: 'New', repoRoot: '/tmp/new', remoteUrl: 'git@example.com:new.git' }).remote_url,
      'git@example.com:new.git');
    // Starting again on the upgraded file changes nothing.
    assert.equal(applyMigrations(upgraded.connection), BASE_MIGRATIONS.length);
    assert.equal(upgraded.projects.list().length, 2);
  } finally {
    upgraded.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
