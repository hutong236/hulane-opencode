/**
 * The redaction layer of WB-014: every execution event's payload passes through here before it reaches the
 * database, so no credential a pipeline touches can ride an event into storage or out through the event API.
 *
 * Two independent mechanisms, and both are conservative:
 * - A key-name denylist: any value under a key that names a credential is replaced wholesale with `[redacted]`,
 *   recursively, whatever its shape. Numbers and booleans under ordinary keys are never touched.
 * - `knownSecrets` — the exact secret strings a caller knows about (e.g. the password of a server this process
 *   started): a string value that equals one of them becomes `[password]`. Only whole-value equality matches;
 *   ordinary text that merely contains a word is left alone.
 *
 * Whatever survives is capped: a payload that would serialize past 16 KiB is stored as a valid-JSON stub with a
 * `…[truncated]` marker and a preview — the event stays readable, the row stays small.
 */

/** The marker an oversized payload leaves where its body was. */
export const TRUNCATION_MARKER = '…[truncated]';
/** A serialized payload above this many characters is truncated (16 KiB). */
const MAX_PAYLOAD_CHARS = 16 * 1024;
/** How much of the original (already redacted) JSON the stub's preview keeps. */
const PREVIEW_CHARS = 4_000;

/** Keys whose entire value is a credential, after `normalizeKey`. Matched exactly or as a suffix. */
const DENIED_KEYS = new Set([
  'password', 'passwd', 'token', 'secret', 'authorization', 'auth',
  'api_key', 'apikey', 'access_token', 'refresh_token', 'env', 'env_vars', 'credentials',
]);
/** Denylist suffixes: `github_token`, `db_password`, `OPENAI_API_KEY` … all end in one of these. */
const DENIED_SUFFIXES = ['_password', '_passwd', '_token', '_secret', '_api_key', '_apikey', '_authorization'];

/**
 * Folds a key to its comparable shape: case variants collapse (`Password` → `password`), camelCase splits into
 * words (`apiKey` → `api_key`), and separators become underscores (`x-api-key` → `x_api_key`).
 */
function normalizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-z0-9]+/gi, '_')
    .toLowerCase();
}

function isDeniedKey(key: string): boolean {
  const normalized = normalizeKey(key);
  return DENIED_KEYS.has(normalized) || DENIED_SUFFIXES.some(suffix => normalized.endsWith(suffix));
}

/** `true` when the value is a plain object (redaction recurses into it), `false` for arrays and the rest. */
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Walks the structure once, replacing denied values and known secrets in place on the copy. */
function redactValue(value: unknown, knownSecrets: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map(item => redactValue(item, knownSecrets));
  if (isObject(value)) {
    const redacted: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      redacted[key] = isDeniedKey(key) ? '[redacted]' : redactValue(item, knownSecrets);
    }
    return redacted;
  }
  // Only a string can be a secret verbatim; numbers and booleans pass through untouched.
  if (typeof value === 'string' && knownSecrets.has(value)) return '[password]';
  return value;
}

export interface RedactOptions {
  /** Exact secret strings a caller knows; a string value equal to one becomes `[password]`. */
  knownSecrets?: readonly string[];
}

/**
 * Redacts one event payload and caps its size. The answer is always a JSON object the event table's
 * `json_valid` CHECK accepts, never a bare string. Oversized payloads become
 * `{ payload_truncated: '…[truncated]', original_chars, preview }` — the preview holding the head of the
 * already-redacted JSON, so nothing wide survives truncation either.
 */
export function redactPayload(payload: Record<string, unknown>, options: RedactOptions = {}): Record<string, unknown> {
  const knownSecrets = new Set(options.knownSecrets ?? []);
  const redacted = redactValue(payload, knownSecrets);
  if (!isObject(redacted)) return { payload: redacted ?? null };
  const text = JSON.stringify(redacted);
  if (text.length <= MAX_PAYLOAD_CHARS) return redacted;
  return {
    payload_truncated: TRUNCATION_MARKER,
    original_chars: text.length,
    preview: `${text.slice(0, PREVIEW_CHARS)}${TRUNCATION_MARKER}`,
  };
}
