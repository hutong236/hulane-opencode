export const EVENT_SOURCES = ['cmdb', 'automation', 'monitoring'] as const;
export type EventSource = (typeof EVENT_SOURCES)[number];

export const EVENT_LEVELS = ['info', 'warning', 'critical'] as const;
export type EventLevel = (typeof EVENT_LEVELS)[number];

export const ENVIRONMENTS = ['dev', 'test', 'prod'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export interface MonitorEvent {
  id: string;
  source: EventSource;
  level: EventLevel;
  message: string;
  at: string;
  environment: Environment;
}

export interface MonitorAlert {
  id: string;
  eventId: string;
  level: EventLevel;
  status: 'open';
  environment: Environment;
}

/**
 * Fixed fake events with fixed timestamps. REQ-001 v2: every event and alert carries its environment — `dev`
 * and `prod` both occur, so an environment-filtered query really narrows the list.
 */
const SEED_EVENTS: readonly MonitorEvent[] = [
  { id: 'evt-001', source: 'cmdb', level: 'info', message: 'asset inventory refreshed', at: '2026-01-01T00:00:00.000Z', environment: 'dev' },
  { id: 'evt-002', source: 'automation', level: 'warning', message: 'deploy-web simulated slow step', at: '2026-01-01T00:01:00.000Z', environment: 'prod' },
  { id: 'evt-003', source: 'automation', level: 'critical', message: 'rotate-logs simulated failure', at: '2026-01-01T00:02:00.000Z', environment: 'prod' },
  { id: 'evt-004', source: 'monitoring', level: 'info', message: 'monitor heartbeat', at: '2026-01-01T00:03:00.000Z', environment: 'dev' },
];

const SEED_ALERTS: readonly MonitorAlert[] = [
  { id: 'alert-002', eventId: 'evt-002', level: 'warning', status: 'open', environment: 'prod' },
  { id: 'alert-003', eventId: 'evt-003', level: 'critical', status: 'open', environment: 'prod' },
];

/** Fresh copies per application instance, so two fixtures can never share mutable rows. */
export function seedEvents(): MonitorEvent[] {
  return SEED_EVENTS.map(event => ({ ...event }));
}

export function seedAlerts(): MonitorAlert[] {
  return SEED_ALERTS.map(alert => ({ ...alert }));
}
