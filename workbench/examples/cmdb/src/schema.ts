import { ASSET_KINDS, ENVIRONMENTS } from './seed.js';

/**
 * API contract of the v2 sandbox asset. REQ-001 is closed: every asset carries an `environment` drawn from
 * `dev`/`test`/`prod`, and a write with an unknown one is refused.
 */
export const ASSET_SCHEMA = {
  $id: 'https://example.invalid/cmdb/asset.v2.json',
  type: 'object',
  additionalProperties: false,
  required: ['id', 'name', 'kind', 'owner', 'environment'],
  properties: {
    id: { type: 'string', pattern: '^asset-[0-9]{3}$' },
    name: { type: 'string', minLength: 1, maxLength: 80 },
    kind: { type: 'string', enum: [...ASSET_KINDS] },
    owner: { type: 'string', minLength: 1, maxLength: 60 },
    environment: { type: 'string', enum: [...ENVIRONMENTS] },
  },
} as const;

/** The write request of `POST /api/assets`: the caller names everything but the id, which the service hands out. */
export const ASSET_INPUT_SCHEMA = {
  $id: 'https://example.invalid/cmdb/asset-input.v2.json',
  type: 'object',
  additionalProperties: false,
  required: ['name', 'kind', 'owner', 'environment'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 80 },
    kind: { type: 'string', enum: [...ASSET_KINDS] },
    owner: { type: 'string', minLength: 1, maxLength: 60 },
    environment: { type: 'string', enum: [...ENVIRONMENTS] },
  },
} as const;
