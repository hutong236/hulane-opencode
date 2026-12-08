import Fastify, { type FastifyInstance } from 'fastify';
import { ASSET_INPUT_SCHEMA, ASSET_SCHEMA } from './schema.js';
import {
  ASSET_KINDS, ENVIRONMENTS, seedAssets, type Asset, type AssetKind, type Environment,
} from './seed.js';

const SERVICE = 'example-cmdb';

function isAssetKind(value: string): value is AssetKind {
  return (ASSET_KINDS as readonly string[]).includes(value);
}

function isEnvironment(value: string): value is Environment {
  return (ENVIRONMENTS as readonly string[]).includes(value);
}

/**
 * In-process sandbox API. It reads only the fixed seed plus assets written through `POST /api/assets`, binds
 * nowhere and needs no credentials, so tests can call it with `inject()` and two instances never share state.
 */
export function buildCmdbApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  let assets: Asset[] = seedAssets();

  app.get('/health', async () => ({ status: 'ok', service: SERVICE, contract: 'REQ-001' }));

  app.get('/api/schema', async () => ({
    service: SERVICE, version: 2, asset: ASSET_SCHEMA, assetInput: ASSET_INPUT_SCHEMA,
  }));

  app.get<{ Querystring: { kind?: unknown } }>('/api/assets', async (request, reply) => {
    const kind = request.query.kind;
    if (kind !== undefined && (typeof kind !== 'string' || !isAssetKind(kind))) {
      return reply.code(400).send({ error: 'Unknown asset kind' });
    }
    return { assets: kind === undefined ? assets : assets.filter(asset => asset.kind === kind) };
  });

  app.get<{ Params: { id: string } }>('/api/assets/:id', async (request, reply) => {
    const id = request.params.id;
    if (!/^asset-[0-9]{3}$/.test(id)) return reply.code(400).send({ error: 'Invalid asset ID' });
    const asset = assets.find(candidate => candidate.id === id);
    if (!asset) return reply.code(404).send({ error: 'Asset not found' });
    return asset;
  });

  // REQ-001 AC1: the write path. The environment is required and only dev/test/prod are accepted; the id is
  // handed out by the service, so a caller cannot collide with or overwrite an existing asset.
  app.post<{ Body: unknown }>('/api/assets', async (request, reply) => {
    const body = request.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Invalid asset' });
    }
    const row = body as Record<string, unknown>;
    if (typeof row.name !== 'string' || !row.name.trim() || row.name.length > 80 ||
        typeof row.owner !== 'string' || !row.owner.trim() || row.owner.length > 60 ||
        typeof row.kind !== 'string' || !isAssetKind(row.kind)) {
      return reply.code(400).send({ error: 'Invalid asset' });
    }
    if (typeof row.environment !== 'string' || !isEnvironment(row.environment)) {
      return reply.code(400).send({ error: 'Unknown environment' });
    }
    const asset: Asset = {
      id: `asset-${String(assets.length + 1).padStart(3, '0')}`,
      name: row.name,
      kind: row.kind,
      owner: row.owner,
      environment: row.environment,
    };
    assets.push(asset);
    return reply.code(201).send(asset);
  });

  // Fixture rebuild: the reset is repeatable and cannot touch anything outside this process.
  app.post('/api/fixtures/reset', async () => {
    assets = seedAssets();
    return { reset: true, service: SERVICE };
  });

  return app;
}
