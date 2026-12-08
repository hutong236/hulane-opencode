import { ENVIRONMENTS } from './seed.js';

/** API contract of the v2 sandbox job and run. REQ-001 is closed: runs name their environment. */
export const JOB_SCHEMA = {
  $id: 'https://example.invalid/automation/job.v2.json',
  type: 'object',
  additionalProperties: false,
  required: ['id', 'name', 'command', 'environment'],
  properties: {
    id: { type: 'string', pattern: '^job-[0-9]{3}$' },
    name: { type: 'string', minLength: 1, maxLength: 80 },
    command: { type: 'string', minLength: 1, maxLength: 120 },
    environment: { type: 'string', enum: [...ENVIRONMENTS] },
  },
} as const;

export const RUN_REQUEST_SCHEMA = {
  $id: 'https://example.invalid/automation/run-request.v2.json',
  type: 'object',
  additionalProperties: false,
  required: ['jobId', 'environment'],
  properties: {
    jobId: { type: 'string', pattern: '^job-[0-9]{3}$' },
    environment: { type: 'string', enum: [...ENVIRONMENTS] },
  },
} as const;

export const RUN_SCHEMA = {
  $id: 'https://example.invalid/automation/run.v2.json',
  type: 'object',
  additionalProperties: false,
  required: ['runId', 'jobId', 'status', 'output', 'environment'],
  properties: {
    runId: { type: 'string', pattern: '^run-[0-9]{4}$' },
    jobId: { type: 'string', pattern: '^job-[0-9]{3}$' },
    status: { type: 'string', enum: ['succeeded'] },
    output: { type: 'string' },
    environment: { type: 'string', enum: [...ENVIRONMENTS] },
  },
} as const;
