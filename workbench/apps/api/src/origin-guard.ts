import type { FastifyInstance } from 'fastify';

/**
 * The loopback origin/host guard (REQ-32, Gate A approved). The Workbench API serves the local
 * machine only, so a browser page from anywhere but this machine's loopback must never be able to
 * drive a state-changing route, and a resolved-elsewhere Host header (DNS rebinding) must never
 * reach a handler.
 *
 * The hook is registered before every route and rejects in `onRequest` — before body parsing, any
 * handler or any database access — so a 403 has zero side effects by construction.
 *
 * Compatibility contract: a request without an Origin header is let through unchanged. That is what
 * every app.inject() test and every non-browser client (curl, scripts) relies on, and it is safe —
 * a cross-site browser request always carries Origin on unsafe methods. GET/HEAD/OPTIONS are
 * exempt from the Origin check (they may be navigations and carry no CSRF authority).
 */
export interface OriginGuardOptions {
  /**
   * Exact-match allowlist for the Origin header (lower-case, compared after trimming). When
   * provided it replaces the default loopback-same-site pattern, which is the options seam tests
   * inject a narrow set through (the config-scan globalRoot precedent). When omitted, an Origin is
   * accepted exactly when it is a loopback form: http://127.0.0.1[:port], http://localhost[:port]
   * or http://[::1][:port] — which covers the Workbench web dev server / vite proxy origins on
   * port 3000 and the API's own port 4000.
   */
  allowedOrigins?: readonly string[];
}

/** Methods that can change state; only these are subject to the Origin check. */
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Hosts a request may name, with or without a port. Anything else is a rebinding attempt. */
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)(?::(\d{1,5}))?$/;

/** Origins a browser page may come from: the http loopback forms, port optional. */
const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|::1)(?::(\d{1,5}))?$/;

const validPort = (port?: string) => port === undefined || (Number(port) >= 1 && Number(port) <= 65535);

/** True when the Host header names this machine (loopback, with or without port). */
export function isLoopbackHost(host: string): boolean {
  const match = LOOPBACK_HOST.exec(host.trim().toLowerCase());
  return match !== null && validPort(match[1]);
}

/** True when the Origin header is a loopback same-site form (any loopback port). */
export function isLoopbackOrigin(origin: string): boolean {
  const match = LOOPBACK_ORIGIN.exec(origin.trim().toLowerCase());
  return match !== null && validPort(match[1]);
}

/** Register the guard as an onRequest hook that runs before every route, handler and parse. */
export function registerOriginGuard(app: FastifyInstance, options: OriginGuardOptions = {}): void {
  const allowedOrigins = options.allowedOrigins;
  app.addHook('onRequest', async (request, reply) => {
    // DNS rebinding: a browser that resolved an attacker's name to 127.0.0.1 still sends that name
    // in Host. A missing Host (HTTP/1.0) carries no rebinding authority and is left to the protocol
    // layer; the value itself is never echoed back.
    const host = request.headers.host;
    if (host !== undefined && !isLoopbackHost(host)) {
      return reply.code(403).send({ error: 'Untrusted Host header' });
    }
    const origin = request.headers.origin;
    if (origin === undefined || !UNSAFE_METHODS.has(request.method)) return;
    const allowed = allowedOrigins !== undefined
      ? allowedOrigins.includes(origin.trim().toLowerCase())
      : isLoopbackOrigin(origin);
    if (!allowed) return reply.code(403).send({ error: 'Cross-site origin rejected' });
  });
}
