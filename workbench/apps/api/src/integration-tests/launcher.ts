import type { FastifyInstance } from 'fastify';
import { buildCmdbApp } from '../../../../examples/cmdb/src/app.js';
import { ASSET_SCHEMA, ASSET_INPUT_SCHEMA } from '../../../../examples/cmdb/src/schema.js';
import { buildAutomationApp } from '../../../../examples/automation/src/app.js';
import { JOB_SCHEMA, RUN_REQUEST_SCHEMA, RUN_SCHEMA } from '../../../../examples/automation/src/schema.js';
import { buildMonitoringApp } from '../../../../examples/monitoring/src/app.js';
import { ALERT_SCHEMA, EVENT_SCHEMA } from '../../../../examples/monitoring/src/schema.js';
import type { IntegrationService } from './suites/req-001.js';

/**
 * The launcher (D3): it starts the three example services in-process on real HTTP, each on an ephemeral
 * 127.0.0.1 port, so a run drives actual sockets instead of inject() shortcuts. Every start is followed by a
 * fixture reset, every close is awaited — zero residue, and two runs can never share state. The failure
 * injection seam lives here: `strip-environment` removes the `environment` field from every JSON response on
 * the wire (a Fastify onSend hook on this run's instances only), `corrupt-schema` mutates the schema constants
 * before the apps are built (and restores them afterwards), so the same suite must fail and name the service.
 * Neither mode touches disk, credentials or anything outside this process.
 */

export type InjectionMode = 'none' | 'strip-environment' | 'corrupt-schema';

export const INJECTION_MODES: readonly InjectionMode[] =
  ['none', 'strip-environment', 'corrupt-schema'];

export type LaunchableService = Exclude<IntegrationService, 'cross-service'>;

export interface ServiceHandle {
  service: LaunchableService;
  baseUrl: string;
  close(): Promise<void>;
}

export interface LaunchedServices {
  services: Partial<Record<LaunchableService, ServiceHandle>>;
  /** The services that could not be started or did not answer their health check, with the reason. */
  unavailable: Partial<Record<LaunchableService, string>>;
  close(): Promise<void>;
}

/** A single service that failed to come up never takes the whole run down: the run names it and moves on. */
export class ServiceStartError extends Error {
  constructor(readonly service: LaunchableService, message: string) {
    super(`${service} unavailable: ${message}`);
    this.name = 'ServiceStartError';
  }
}

const EXAMPLE_BUILDERS = {
  cmdb: buildCmdbApp,
  automation: buildAutomationApp,
  monitoring: buildMonitoringApp,
} as const;

/** The schema constants `corrupt-schema` mutates; every one is restored after the run. */
const SCHEMA_CONSTANTS: Array<{ schema: { properties?: Record<string, unknown> }; key: string; corrupt(): void }> = [
  { schema: ASSET_SCHEMA as unknown as { properties: Record<string, unknown> }, key: 'cmdb.asset',
    corrupt: () => { (ASSET_SCHEMA.properties.environment as unknown as { enum: string[] }).enum = ['dev', 'test', 'prod', 'staging']; } },
  { schema: ASSET_INPUT_SCHEMA as unknown as { properties: Record<string, unknown> }, key: 'cmdb.assetInput',
    corrupt: () => { (ASSET_INPUT_SCHEMA.properties.environment as unknown as { enum: string[] }).enum = ['dev', 'test', 'prod', 'staging']; } },
  { schema: JOB_SCHEMA as unknown as { properties: Record<string, unknown> }, key: 'automation.job',
    corrupt: () => { (JOB_SCHEMA.properties.environment as unknown as { enum: string[] }).enum = ['dev', 'test', 'prod', 'staging']; } },
  { schema: RUN_REQUEST_SCHEMA as unknown as { properties: Record<string, unknown> }, key: 'automation.runRequest',
    corrupt: () => { (RUN_REQUEST_SCHEMA.properties.environment as unknown as { enum: string[] }).enum = ['dev', 'test', 'prod', 'staging']; } },
  { schema: RUN_SCHEMA as unknown as { properties: Record<string, unknown> }, key: 'automation.run',
    corrupt: () => { (RUN_SCHEMA.properties.environment as unknown as { enum: string[] }).enum = ['dev', 'test', 'prod', 'staging']; } },
  { schema: EVENT_SCHEMA as unknown as { properties: Record<string, unknown> }, key: 'monitoring.event',
    corrupt: () => { (EVENT_SCHEMA.properties.environment as unknown as { enum: string[] }).enum = ['dev', 'test', 'prod', 'staging']; } },
  { schema: ALERT_SCHEMA as unknown as { properties: Record<string, unknown> }, key: 'monitoring.alert',
    corrupt: () => { (ALERT_SCHEMA.properties.environment as unknown as { enum: string[] }).enum = ['dev', 'test', 'prod', 'staging']; } },
];

/** Strips every `environment` key from a parsed value, in place, at any depth. */
function stripEnvironment(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) stripEnvironment(item);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'environment') delete (value as Record<string, unknown>).environment;
      else stripEnvironment(item);
    }
  }
}

async function listenOnEphemeralPort(app: FastifyInstance, service: LaunchableService): Promise<string> {
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
  } catch (error) {
    await app.close().catch(() => undefined);
    throw new ServiceStartError(service, error instanceof Error ? error.message : 'listen failed');
  }
  const address = app.server.address();
  if (address === null || typeof address === 'string') {
    await app.close().catch(() => undefined);
    throw new ServiceStartError(service, 'the listener has no port');
  }
  return `http://127.0.0.1:${address.port}`;
}

/**
 * Starts all three example services. One that fails to start or misses its health check is recorded under
 * `unavailable` — the run keeps going and the cases that depend on it fail with the reason, they are never
 * skipped (D3). The optional builders are the launcher's own test seam: a test can hand in a service that
 * refuses to start or hangs on its routes, to pin the failed-not-skipped and timeout behaviors against real
 * sockets. Production callers never pass them.
 */
export async function launchServices(
  injection: InjectionMode,
  builders?: Partial<Record<LaunchableService, () => FastifyInstance>>,
): Promise<LaunchedServices> {
  const services: Partial<Record<LaunchableService, ServiceHandle>> = {};
  const unavailable: Partial<Record<LaunchableService, string>> = {};
  const handles: ServiceHandle[] = [];
  const restored = new Map<unknown, unknown>();
  try {
    if (injection === 'corrupt-schema') {
      // Built-before mutation: the apps below will serve the corrupted constants. The originals come back
      // in the finally, so nothing outside this run ever sees them.
      for (const entry of SCHEMA_CONSTANTS) {
        const target = entry.schema.properties?.environment;
        if (target !== undefined) restored.set(target, { enum: (target as { enum: string[] }).enum });
        entry.corrupt();
      }
    }
    for (const service of ['cmdb', 'automation', 'monitoring'] as const) {
      // Build, boot, health-check and reset one service at a time: one that fails is recorded under
      // `unavailable` with its name, and the run keeps going without it — the other two still start.
      let app: FastifyInstance | null = null;
      try {
        app = (builders?.[service] ?? EXAMPLE_BUILDERS[service])();
        if (injection === 'strip-environment') {
          // On the wire only: the parsed JSON payload loses every environment field before it leaves.
          app.addHook('onSend', async (_request, _reply, payload) => {
            if (typeof payload !== 'string' || payload.length === 0) return payload;
            try {
              const parsed: unknown = JSON.parse(payload);
              stripEnvironment(parsed);
              return JSON.stringify(parsed);
            } catch {
              return payload;
            }
          });
        }
        const baseUrl = await listenOnEphemeralPort(app, service);
        // Boot gate: the health check must answer REQ-001 before the run drives any case.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5_000);
        let healthy = false;
        let reason = 'health check failed';
        try {
          const response = await fetch(`${baseUrl}/health`, { signal: controller.signal });
          const body = await response.json() as { status?: unknown; contract?: unknown };
          healthy = response.ok && body.status === 'ok' && body.contract === 'REQ-001';
          if (!healthy) reason = `health answered ${response.status}`;
        } catch (error) {
          reason = error instanceof Error ? `health unreachable (${error.name})` : 'health unreachable';
        } finally {
          clearTimeout(timer);
        }
        if (!healthy) throw new ServiceStartError(service, reason);
        await fetch(`${baseUrl}/api/fixtures/reset`, { method: 'POST' });
        const handle: ServiceHandle = { service, baseUrl, close: () => app!.close() };
        services[service] = handle;
        handles.push(handle);
      } catch (error) {
        await app?.close().catch(() => undefined);
        unavailable[service] = error instanceof ServiceStartError
          ? error.message.slice(service.length + 13)
          : error instanceof Error ? error.message : 'start failed';
      }
    }
  } catch (error) {
    // Anything unexpected here still closes every handle that did open.
    await Promise.all(handles.map(handle => handle.close().catch(() => undefined)));
    throw error;
  }

  return {
    services,
    unavailable,
    close: async () => {
      // Bounded close: a few client-aborted in-flight requests can hold server.close() for a long stretch
      // (observed ~68s with three), while a clean process closes in single digits of milliseconds. The close
      // itself keeps running to completion in the background — the run just stops waiting on it.
      await Promise.race([
        Promise.all(handles.map(handle => handle.close().catch(() => undefined))),
        new Promise<void>(resolve => { const timer = setTimeout(resolve, 10_000); timer.unref(); }),
      ]);
      for (const [target, original] of restored) Object.assign(target as object, original);
    },
  };
}
