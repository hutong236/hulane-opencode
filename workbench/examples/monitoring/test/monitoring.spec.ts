import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMonitoringApp } from '../src/app.js';
import { seedAlerts, seedEvents } from '../src/seed.js';

test('seeded events and alerts are deterministic and every reader gets its own copy', () => {
  const first = seedEvents();
  const second = seedEvents();
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  first[0].message = 'mutated';
  assert.equal(seedEvents()[0].message, 'asset inventory refreshed');
  assert.deepEqual(seedAlerts().map(alert => alert.id), ['alert-002', 'alert-003']);
  // REQ-001 v2: dev and prod both occur, so a filtered query really narrows the list.
  assert.deepEqual(first.map(event => event.environment), ['dev', 'prod', 'prod', 'dev']);
  assert.deepEqual(seedAlerts().map(alert => alert.environment), ['prod', 'prod']);
});

test('health, schema and filters answer from the fixed fixture', async () => {
  const app = buildMonitoringApp();
  try {
    assert.deepEqual((await app.inject({ method: 'GET', url: '/health' })).json(),
      { status: 'ok', service: 'example-monitoring', contract: 'REQ-001' });
    const schema = await app.inject({ method: 'GET', url: '/api/schema' });
    assert.equal(schema.statusCode, 200);
    assert.equal(schema.json().version, 2);
    assert.deepEqual(schema.json().event.properties.environment.enum, ['dev', 'test', 'prod']);
    const all = await app.inject({ method: 'GET', url: '/api/events' });
    assert.deepEqual(all.json().events.map((event: { id: string }) => event.id),
      ['evt-001', 'evt-002', 'evt-003', 'evt-004']);
    const critical = await app.inject({ method: 'GET', url: '/api/events?level=critical' });
    assert.deepEqual(critical.json().events.map((event: { id: string }) => event.id), ['evt-003']);
    const automation = await app.inject({ method: 'GET', url: '/api/events?source=automation' });
    assert.deepEqual(automation.json().events.map((event: { id: string }) => event.id), ['evt-002', 'evt-003']);
    assert.deepEqual((await app.inject({ method: 'GET', url: '/api/alerts' })).json().alerts.map(
      (alert: { id: string }) => alert.id), ['alert-002', 'alert-003']);
    // REQ-001 v2: the environment filter narrows exactly.
    const prod = await app.inject({ method: 'GET', url: '/api/events?environment=prod' });
    assert.deepEqual(prod.json().events.map((event: { id: string }) => event.id), ['evt-002', 'evt-003']);
    const prodCritical = await app.inject({ method: 'GET', url: '/api/events?environment=prod&level=critical' });
    assert.deepEqual(prodCritical.json().events.map((event: { id: string }) => event.id), ['evt-003']);
    assert.equal((await app.inject({ method: 'GET', url: '/api/events/evt-003' })).json().environment, 'prod');
    assert.deepEqual((await app.inject({ method: 'GET', url: '/api/alerts?environment=prod' })).json().alerts.map(
      (alert: { id: string }) => alert.id), ['alert-002', 'alert-003']);
    assert.deepEqual((await app.inject({ method: 'GET', url: '/api/alerts?environment=dev' })).json(),
      { alerts: [] });
  } finally {
    await app.close();
  }
});

test('unknown filters, malformed ids and missing events are refused', async () => {
  const app = buildMonitoringApp();
  try {
    const level = await app.inject({ method: 'GET', url: '/api/events?level=debug' });
    assert.deepEqual({ status: level.statusCode, body: level.json() },
      { status: 400, body: { error: 'Unknown event level' } });
    assert.equal((await app.inject({ method: 'GET', url: '/api/events?source=prod' })).statusCode, 400);
    assert.equal((await app.inject({ method: 'GET', url: '/api/events/evt-1' })).statusCode, 400);
    assert.equal((await app.inject({ method: 'GET', url: '/api/events/evt-999' })).statusCode, 404);
    assert.deepEqual((await app.inject({ method: 'GET', url: '/api/events?source=cmdb&level=critical' })).json(),
      { events: [] });
    // REQ-001 v2: an unknown environment is a 400 on both lists.
    const environment = await app.inject({ method: 'GET', url: '/api/events?environment=staging' });
    assert.deepEqual({ status: environment.statusCode, body: environment.json() },
      { status: 400, body: { error: 'Unknown environment' } });
    assert.equal((await app.inject({ method: 'GET', url: '/api/alerts?environment=staging' })).statusCode, 400);
  } finally {
    await app.close();
  }
});
