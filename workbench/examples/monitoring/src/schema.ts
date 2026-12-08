import { ENVIRONMENTS, EVENT_LEVELS, EVENT_SOURCES } from './seed.js';

/** API contract of the v2 sandbox event and alert. REQ-001 is closed: both carry and filter by `environment`. */
export const EVENT_SCHEMA = {
  $id: 'https://example.invalid/monitoring/event.v2.json',
  type: 'object',
  additionalProperties: false,
  required: ['id', 'source', 'level', 'message', 'at', 'environment'],
  properties: {
    id: { type: 'string', pattern: '^evt-[0-9]{3}$' },
    source: { type: 'string', enum: [...EVENT_SOURCES] },
    level: { type: 'string', enum: [...EVENT_LEVELS] },
    message: { type: 'string', minLength: 1, maxLength: 160 },
    at: { type: 'string', format: 'date-time' },
    environment: { type: 'string', enum: [...ENVIRONMENTS] },
  },
} as const;

export const ALERT_SCHEMA = {
  $id: 'https://example.invalid/monitoring/alert.v2.json',
  type: 'object',
  additionalProperties: false,
  required: ['id', 'eventId', 'level', 'status', 'environment'],
  properties: {
    id: { type: 'string', pattern: '^alert-[0-9]{3}$' },
    eventId: { type: 'string', pattern: '^evt-[0-9]{3}$' },
    level: { type: 'string', enum: ['warning', 'critical'] },
    status: { type: 'string', enum: ['open'] },
    environment: { type: 'string', enum: [...ENVIRONMENTS] },
  },
} as const;
