import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';
import { fixturePrefix } from './fixture-prefix.js';

/**
 * The loopback origin/host guard (REQ-32). Four quadrants: a forged Origin is rejected with zero
 * side effects; the Workbench web's own origins pass; a request without Origin passes (the contract
 * every inject() test relies on); a non-loopback Host is rejected. GET is exempt from the Origin
 * check and the allowlist is injectable through the options seam. Every test owns a throwaway
 * database and its own repositories, exactly like the registration spec.
 */

interface Fixture { app: Awaited<ReturnType<typeof buildApp>>; db: WorkbenchDatabase; temp: string; repo: (name: string) => string }

/** A throwaway database and application; `repo(name)` mints a fresh real Git root. */
function fixture(): Fixture {
  const temp = mkdtempSync(fixturePrefix('wb-origin-guard-'));
  const db = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database: db });
  return { app, db, temp, repo: (name: string) => {
    const root = join(temp, name);
    execFileSync('git', ['init', '-q', root]);
    return root;
  } };
}

async function closeFixture(fixture: Fixture) {
  await fixture.app.close();
  fixture.db.close();
  rmSync(fixture.temp, { recursive: true, force: true });
}

/** A registered-project count read back through the API — the side-effect witness of this spec. */
async function projectCount(fixture: Fixture) {
  const response = await fixture.app.inject({ method: 'GET', url: '/api/projects' });
  assert.equal(response.statusCode, 200);
  return response.json().projects.length;
}

test('a forged cross-site Origin is rejected 403 with zero side effects', async () => {
  const f = fixture();
  try {
    const before = await projectCount(f);
    const forged = await f.app.inject({
      method: 'POST', url: '/api/projects', headers: { origin: 'http://evil.example' },
      payload: { path: f.repo('one'), slug: 'forged-1', name: 'Forged' },
    });
    assert.equal(forged.statusCode, 403, forged.body);
    assert.deepEqual(forged.json(), { error: 'Cross-site origin rejected' });
    // Zero side effects: the rejection happened in onRequest, before any handler or database access.
    assert.equal(await projectCount(f), before, 'a 403 must not create anything');
    // The sandboxed-iframe "null" origin is not a loopback form and must not slip through either.
    const nullOrigin = await f.app.inject({
      method: 'POST', url: '/api/projects', headers: { origin: 'null' },
      payload: { path: f.repo('two'), slug: 'forged-2', name: 'Forged' },
    });
    assert.equal(nullOrigin.statusCode, 403, nullOrigin.body);
    assert.equal(await projectCount(f), before, 'a null origin must not create anything');
  } finally {
    await closeFixture(f);
  }
});

test('loopback same-site origins pass and the route processes normally', async () => {
  const f = fixture();
  try {
    // The vite dev server proxies /api with its headers unchanged, so the API sees the browser's
    // own Origin; the loopback pattern covers the web origins (port 3000), the API's own (4000)
    // and any other loopback port.
    const origins = ['http://127.0.0.1:3000', 'http://localhost:3000', 'http://[::1]:3000',
      'http://127.0.0.1:4000', 'http://localhost:5173'];
    for (const [index, origin] of origins.entries()) {
      const created = await f.app.inject({
        method: 'POST', url: '/api/projects', headers: { origin },
        payload: { path: f.repo(`web-${index}`), slug: `web-${index}`, name: 'Web' },
      });
      assert.equal(created.statusCode, 201, `web origin ${origin} must be processed: ${created.body}`);
    }
    assert.equal(await projectCount(f), origins.length, 'every allowed-origin registration landed');
  } finally {
    await closeFixture(f);
  }
});

test('a request without an Origin header passes on unsafe methods', async () => {
  const f = fixture();
  try {
    const created = await f.app.inject({
      method: 'POST', url: '/api/projects', payload: { path: f.repo('one'), slug: 'no-origin', name: 'Direct' },
    });
    assert.equal(created.statusCode, 201, `inject() and non-browser clients pass: ${created.body}`);
    const renamed = await f.app.inject({
      method: 'PATCH', url: `/api/projects/${created.json().id}`,
      payload: { name: 'Renamed', revision: created.json().revision },
    });
    assert.equal(renamed.statusCode, 200, renamed.body);
  } finally {
    await closeFixture(f);
  }
});

test('a non-loopback Host header is rejected 403 on every method (DNS rebinding)', async () => {
  const f = fixture();
  try {
    const rebound = await f.app.inject({
      method: 'GET', url: '/api/projects', headers: { host: 'attacker.example' },
    });
    assert.equal(rebound.statusCode, 403, rebound.body);
    assert.deepEqual(rebound.json(), { error: 'Untrusted Host header' });
    const unsafe = await f.app.inject({
      method: 'POST', url: '/api/projects', headers: { host: 'attacker.example' }, payload: {},
    });
    assert.equal(unsafe.statusCode, 403);
    // The loopback forms, with or without a port and in any case, are the only accepted shapes.
    for (const host of ['127.0.0.1', '127.0.0.1:4000', 'localhost', 'LOCALHOST:3000', '[::1]', '[::1]:4000']) {
      const ok = await f.app.inject({ method: 'GET', url: '/api/health', headers: { host } });
      assert.equal(ok.statusCode, 200, `loopback host ${host} must pass: ${ok.body}`);
    }
  } finally {
    await closeFixture(f);
  }
});

test('GET is exempt from the Origin check', async () => {
  const f = fixture();
  try {
    const read = await f.app.inject({
      method: 'GET', url: '/api/health', headers: { origin: 'http://evil.example' },
    });
    assert.equal(read.statusCode, 200, 'a cross-site GET may be navigated to; no CSRF authority');
  } finally {
    await closeFixture(f);
  }
});

test('the allowed-origin set is injectable through the options seam', async () => {
  const temp = mkdtempSync(fixturePrefix('wb-origin-guard-'));
  const db = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database: db, originGuard: { allowedOrigins: ['http://127.0.0.1:3000'] } });
  try {
    const listed = await app.inject({
      method: 'POST', url: '/api/projects/validate', headers: { origin: 'http://127.0.0.1:3000' },
      payload: { path: join(temp, 'not-a-repo') },
    });
    assert.equal(listed.statusCode, 400, `an allowed origin reaches the handler: ${listed.body}`);
    // Even a same-shape loopback origin is refused when the injected set names only the web origin.
    const unlisted = await app.inject({
      method: 'POST', url: '/api/projects/validate', headers: { origin: 'http://127.0.0.1:4000' },
      payload: { path: join(temp, 'not-a-repo') },
    });
    assert.equal(unlisted.statusCode, 403);
    assert.deepEqual(unlisted.json(), { error: 'Cross-site origin rejected' });
  } finally {
    await app.close();
    db.close();
    rmSync(temp, { recursive: true, force: true });
  }
});
