import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ExecutionEventEnvelope, WorkbenchDatabase } from '@hulane/workbench-database';
import { actorGuard, beforeGuard } from './query-guards.js';

const DEFAULT_PAGE = 200;
const MAX_PAGE = 1_000;
/** How many events one poll of the stream reads at once. */
const STREAM_PAGE = 500;
/** How often new events are polled for while a stream is open. */
const STREAM_POLL_MS = 500;
/** How often a keep-alive comment line is written while nothing else is. */
const STREAM_HEARTBEAT_MS = 15_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface EventQuery { after: number; limit: number; present: boolean }

/** Reads `after` and `limit` from the query. Anything out of shape is refused before any stream is opened. */
function queryOf(request: FastifyRequest): EventQuery | null {
  const raw = request.query as { after?: string; limit?: string };
  const after = raw.after === undefined ? 0 : Number(raw.after);
  const limit = raw.limit === undefined ? DEFAULT_PAGE : Number(raw.limit);
  if (!Number.isSafeInteger(after) || after < 0) return null;
  if (!Number.isSafeInteger(limit) || limit < 1) return null;
  return { after, limit: Math.min(limit, MAX_PAGE), present: raw.after !== undefined || raw.limit !== undefined };
}

/** One frame line's value: a newline smuggled in would split the frame, so it is folded away. */
const lineValue = (value: string): string => value.replace(/[\r\n]+/g, ' ');

/** The nameable kind of an error (`EPIPE`, `SQLITE_BUSY`), or `unknown` when it has none. */
const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
};

/**
 * The one-line reason of an error, safe to log: newlines folded, and any absolute path value folded away —
 * a log line names the failure, it never echoes a credential or a local path.
 */
const reasonOf = (error: unknown): string =>
  lineValue(error instanceof Error ? error.message : 'unknown error').replace(/(?:\/[^\s'"`]+)+/g, '<path>');

function frameOf(event: ExecutionEventEnvelope): string {
  // The `id` is the cursor a reconnecting reader sends back as Last-Event-ID; `event` names the kind a page
  // renders by; `data` is the whole envelope, payload included. The kind and the source are folded to one
  // line each: neither carries a newline today, and one that ever did would otherwise corrupt the framing.
  const framed = { ...event, event_type: lineValue(event.event_type), source: lineValue(event.source) };
  return `id: ${event.seq}\nevent: ${framed.event_type}\ndata: ${JSON.stringify(framed)}\n\n`;
}

/**
 * The execution event streams of WB-014: one per workflow run and one per job. A request that names `after` or
 * `limit` reads a JSON replay page (`seq` ascending); anything else opens an SSE stream — the backlog after the
 * reader's `Last-Event-ID` cursor first, then new events as they are appended, with comment-line heartbeats
 * while nothing happens. A run or job that does not exist is the usual 404, never a stream.
 */
export function registerExecutionEventRoutes(app: FastifyInstance, database: () => WorkbenchDatabase): void {
  const streamOf = (
    reply: FastifyReply, cursorStart: number,
    read: (after: number, limit: number) => ExecutionEventEnvelope[],
  ): void => {
    // From here the answer is the stream. The route owns the response: Fastify is not to write to it any more.
    reply.hijack();
    // The reader going away is what ends the stream; a request's own `close` says only that its body was read.
    let open = true;
    // A stop is more than forgetting the timers: the answer was hijacked, so nobody else closes it. A stop
    // that only cleared the timers left the socket hanging — no frames, no heartbeats, no end — with the
    // reader waiting forever. So a stop also ends the answer itself: skipped when it already ended or the
    // socket is gone (the usual reader hang-up), with the end's own error routed into its callback, since a
    // connection that is dying under us must not turn the stop into a crash.
    const stop = (): void => {
      open = false;
      clearInterval(poll);
      clearInterval(heartbeat);
      reply.raw.off('close', stop);
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end(() => undefined);
    };
    reply.raw.on('close', stop);
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    // The head goes out with the first bytes, not with the first event: a reader that waits for the answer and
    // a stream that waits for something to tell would otherwise hold each other off.
    reply.raw.write(': connected\n\n');
    let cursor = cursorStart;
    // First the backlog: everything the stream already holds after the reader's cursor, in `seq` order.
    while (open && !reply.raw.destroyed) {
      const page = read(cursor, STREAM_PAGE);
      if (page.length === 0) break;
      for (const event of page) {
        reply.raw.write(frameOf(event));
        cursor = event.seq;
      }
    }
    // Then the live tail: whatever is appended from now on, until the reader hangs up.
    const poll = setInterval(() => {
      try {
        if (!open || reply.raw.destroyed) { stop(); return; }
        for (const event of read(cursor, STREAM_PAGE)) {
          reply.raw.write(frameOf(event));
          cursor = event.seq;
        }
      } catch (error) {
        // The stream is over either way, but why it is over is not to be swallowed: the kind and the reason
        // go to the request's log, and neither a credential nor a local path travels with them.
        reply.log.warn({ code: codeOf(error), reason: reasonOf(error) },
          'execution event stream stopped: a stream read or write failed');
        stop();
      }
    }, STREAM_POLL_MS);
    const heartbeat = setInterval(() => {
      if (open && !reply.raw.destroyed) reply.raw.write(': heartbeat\n\n');
    }, STREAM_HEARTBEAT_MS);
  };

  const cursorFrom = (request: FastifyRequest): number => {
    const header = request.headers['last-event-id'];
    const value = Number(Array.isArray(header) ? header[0] : header);
    // A cursor the reader never sent, or one that is not a number, reads the stream from its beginning.
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  };

  app.get<{ Params: { runId: string }; Querystring: { after?: string; limit?: string } }>(
    '/api/runs/:runId/events', async (request, reply) => {
      const runId = request.params.runId;
      const run = UUID.test(runId) ? database().workflows.findRun(runId) : null;
      if (run === null) return reply.code(404).send({ error: 'Workflow run not found' });
      const query = queryOf(request);
      if (query === null) return reply.code(400).send({ error: 'Invalid event query' });
      if (query.present) {
        const events = database().executionEvents.eventsOfRun(runId, query.after, query.limit);
        return { events, total: database().executionEvents.countOfRun(runId) };
      }
      streamOf(reply, cursorFrom(request),
        (after, limit) => database().executionEvents.eventsOfRun(runId, after, limit));
    },
  );

  app.get<{ Params: { jobId: string }; Querystring: { after?: string; limit?: string } }>(
    '/api/jobs/:jobId/events', async (request, reply) => {
      const jobId = request.params.jobId;
      const job = UUID.test(jobId) ? database().jobs.find(jobId) : null;
      if (job === null) return reply.code(404).send({ error: 'Job not found' });
      const query = queryOf(request);
      if (query === null) return reply.code(400).send({ error: 'Invalid event query' });
      if (query.present) {
        const events = database().executionEvents.eventsOfJob(jobId, query.after, query.limit);
        return { events, total: database().executionEvents.countOfJob(jobId) };
      }
      streamOf(reply, cursorFrom(request),
        (after, limit) => database().executionEvents.eventsOfJob(jobId, after, limit));
    },
  );

  // REQ-47: the batch cleanup channel — everything that occurred before `before` leaves the store, the
  // count comes back. There is deliberately no single-event delete (a one-row removal would punch a seq
  // hole into a stream the SSE contract replays without gaps), and an emptied stream renumbers from 1 on
  // its next append — a reconnecting reader resumes from cursor 0.
  app.delete<{ Querystring: { before?: string; actor?: string } }>('/api/execution-events',
    async (request, reply) => {
      const query = request.query as { before?: string; actor?: string };
      if (actorGuard(query.actor) === null) {
        return reply.code(400).send({ error: 'Invalid execution event request' });
      }
      const before = beforeGuard(query.before);
      if (before === null) return reply.code(400).send({ error: 'before is required and must be an ISO date' });
      return { deleted: database().executionEvents.purgeBefore(before) };
    });
}
