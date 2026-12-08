import assert from 'node:assert/strict';
import test from 'node:test';
import { redactPayload, redactText, TRUNCATION_MARKER } from '../src/redaction.ts';

test('the denylist redacts nested keys in every spelling, and keeps numbers and booleans', () => {
  const redacted = redactPayload({
    password: 'hunter2',
    PASSWORD: 'hunter2',
    api_key: 'sk-123',
    apiKey: 'sk-456',
    'x-api-key': 'sk-789',
    Authorization: 'Bearer t',
    access_token: 'at',
    refresh_token: 'rt',
    GITHUB_TOKEN: 'ghp_x',
    db_password: 'pw',
    env: { SECRET: 's', inner: { token: 't' } },
    count: 3,
    enabled: true,
    note: 'the password of the server is not a secret here',
    nested: { deep: { user: 'alice', secret: { even: 'objects' } } },
    list: [{ token: 'in-a-list' }, { plain: 'kept' }],
  });
  assert.deepEqual(redacted, {
    password: '[redacted]', PASSWORD: '[redacted]',
    api_key: '[redacted]', apiKey: '[redacted]', 'x-api-key': '[redacted]',
    Authorization: '[redacted]', access_token: '[redacted]', refresh_token: '[redacted]',
    GITHUB_TOKEN: '[redacted]', db_password: '[redacted]',
    env: '[redacted]',
    count: 3,
    enabled: true,
    note: 'the password of the server is not a secret here',
    nested: { deep: { user: 'alice', secret: '[redacted]' } },
    list: [{ token: '[redacted]' }, { plain: 'kept' }],
  });
});

test('knownSecrets replace only whole string values with [password]', () => {
  const secret = 'opense-same-secret-9f2e';
  const redacted = redactPayload({
    a: secret,
    b: `prefix ${secret}`,
    c: 42,
    nested: { d: secret },
  }, { knownSecrets: [secret] });
  assert.deepEqual(redacted, {
    a: '[password]',
    b: `prefix ${secret}`,
    c: 42,
    nested: { d: '[password]' },
  });
});

test('a payload past 16 KiB becomes a valid-JSON stub that keeps the truncation marker', () => {
  const big = { text: 'x'.repeat(40_000), ok: true };
  const stub = redactPayload(big);
  const text = JSON.stringify(stub);
  assert.equal(typeof stub.payload_truncated, 'string');
  assert.equal(stub.payload_truncated, TRUNCATION_MARKER);
  assert.equal(stub.original_chars, JSON.stringify(big).length);
  assert.ok(String(stub.preview).endsWith(TRUNCATION_MARKER), 'the preview names the cut');
  assert.ok(text.length < 40_000, 'the stub is far smaller than the payload');
  assert.deepEqual(JSON.parse(text), stub, 'the stub is valid JSON');
  // A payload under the cap passes through unchanged.
  assert.deepEqual(redactPayload({ small: 'payload', n: 1 }), { small: 'payload', n: 1 });
});

test('plain values are returned as given; nothing leaks into a wrong shape', () => {
  assert.deepEqual(redactPayload({}), {});
  assert.deepEqual(redactPayload({ name: 'job', attempt: 2, ok: false }), { name: 'job', attempt: 2, ok: false });
});

test('redactText replaces local paths with [local-path] and caps the survivor — URLs and plain words survive', () => {
  // Absolute POSIX paths (the stderr shape a crashed tool leaves) go wholesale.
  assert.equal(redactText("ENOENT: no such file, open '/tmp/hulane-secret-xyz/repo/build.log'"),
    "ENOENT: no such file, open '[local-path]'");
  assert.equal(redactText('spawn /Users/alice/machines/node ENOENT'), 'spawn [local-path] ENOENT');
  assert.equal(redactText('at /var/folders/xy/node_modules/index.js:1:2'), 'at [local-path]:1:2');
  assert.equal(redactText('cwd=/tmp/private-worktree OK'), 'cwd=[local-path] OK');
  // Home-relative and Windows drive paths too.
  assert.equal(redactText('~/worktrees/REQ-17/src/index.ts missing'), '[local-path] missing');
  assert.equal(redactText('C:\\Users\\alice\\repo\\file.log locked'), '[local-path] locked');
  assert.equal(redactText(String.raw`\\server\share\dir\nope`), '[local-path]');
  // A https URL is not machine identity: its path segments never match the boundary.
  const url = 'flush failed: https://github.com/example/repo/issues/55 unreachable';
  assert.equal(redactText(url), url);
  // Ordinary words, flags and relative fragments stay as they were.
  assert.equal(redactText('node --version exit 0 in src/index.ts'), 'node --version exit 0 in src/index.ts');
  // The survivor is capped after redaction, so a path at the cut cannot sneak through.
  const long = `boom ${'/tmp/one/two/three/four/'.repeat(40)}end`;
  const capped = redactText(long, 120);
  assert.equal(capped.length, 120 + TRUNCATION_MARKER.length);
  assert.ok(capped.endsWith(TRUNCATION_MARKER));
  assert.ok(!capped.includes('/tmp/one/two/three/four/end'));
});
