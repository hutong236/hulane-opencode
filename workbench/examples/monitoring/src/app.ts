import Fastify, { type FastifyInstance } from 'fastify';
import { ALERT_SCHEMA, EVENT_SCHEMA } from './schema.js';
import {
  ENVIRONMENTS, EVENT_LEVELS, EVENT_SOURCES, seedAlerts, seedEvents,
  type Environment, type EventLevel, type EventSource, type MonitorAlert, type MonitorEvent,
} from './seed.js';

const SERVICE = 'example-monitoring';

function isEventLevel(value: string): value is EventLevel {
  return (EVENT_LEVELS as readonly string[]).includes(value);
}

function isEventSource(value: string): value is EventSource {
  return (EVENT_SOURCES as readonly string[]).includes(value);
}

function isEnvironment(value: string): value is Environment {
  return (ENVIRONMENTS as readonly string[]).includes(value);
}

/**
 * In-process sandbox API over fixed fake events; no network, no credentials, no production references.
 * REQ-001 v2: events and alerts carry an `environment`; queries filter by it exactly, and an unknown
 * environment is a 400.
 */
export function buildMonitoringApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  let events: MonitorEvent[] = seedEvents();
  let alerts: MonitorAlert[] = seedAlerts();

  app.get('/health', async () => ({ status: 'ok', service: SERVICE, contract: 'REQ-001' }));

  app.get('/api/schema', async () => ({
    service: SERVICE,
    version: 2,
    event: EVENT_SCHEMA,
    alert: ALERT_SCHEMA,
  }));

  app.get<{ Querystring: { level?: unknown; source?: unknown; environment?: unknown } }>(
    '/api/events', async (request, reply) => {
      const level = request.query.level;
      const source = request.query.source;
      const environment = request.query.environment;
      if (level !== undefined && (typeof level !== 'string' || !isEventLevel(level))) {
        return reply.code(400).send({ error: 'Unknown event level' });
      }
      if (source !== undefined && (typeof source !== 'string' || !isEventSource(source))) {
        return reply.code(400).send({ error: 'Unknown event source' });
      }
      if (environment !== undefined && (typeof environment !== 'string' || !isEnvironment(environment))) {
        return reply.code(400).send({ error: 'Unknown environment' });
      }
      const filtered = events.filter(event =>
        (level === undefined || event.level === level) &&
        (source === undefined || event.source === source) &&
        (environment === undefined || event.environment === environment));
      return { events: filtered };
    });

  app.get<{ Params: { id: string } }>('/api/events/:id', async (request, reply) => {
    const id = request.params.id;
    if (!/^evt-[0-9]{3}$/.test(id)) return reply.code(400).send({ error: 'Invalid event ID' });
    const event = events.find(candidate => candidate.id === id);
    if (!event) return reply.code(404).send({ error: 'Event not found' });
    return event;
  });

  app.get<{ Querystring: { environment?: unknown } }>('/api/alerts', async (request, reply) => {
    const environment = request.query.environment;
    if (environment !== undefined && (typeof environment !== 'string' || !isEnvironment(environment))) {
      return reply.code(400).send({ error: 'Unknown environment' });
    }
    return {
      alerts: environment === undefined ? alerts : alerts.filter(alert => alert.environment === environment),
    };
  });

  // Fixture rebuild: fresh copies of the fixed seed, still isolated to this process.
  app.post('/api/fixtures/reset', async () => {
    events = seedEvents();
    alerts = seedAlerts();
    return { reset: true, service: SERVICE };
  });

  return app;
}
