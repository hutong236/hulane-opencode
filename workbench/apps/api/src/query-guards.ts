/**
 * The shared request guards of the REQ-47 delete/purge routes. One definition for the three shapes every
 * endpoint re-asks — the required `?actor=`, the required ISO `before`, and the comma-separated name lists —
 * so the 400 answers cannot drift apart between the eight resources. Routes keep their own UUID and
 * existence conventions; only these parameter shapes are shared.
 */

/** The required `?actor=` query value: 1–100 characters after trim; null when absent or out of shape. */
export function actorGuard(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 100 ? value : null;
}

/**
 * The required ISO date parameter, normalized to the canonical ISO string the `created_at` / `occurred_at`
 * columns store — so the SQL comparison is a plain string less-than no matter what shape the caller sent
 * (`2026-01-01`, an offset form, a full timestamp). Null when absent, malformed, or unparsable.
 */
export function beforeGuard(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 100) return null;
  const parsed = new Date(value);
  if (parsed.toString() === 'Invalid Date' || Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

/**
 * A comma-separated name list; null when absent, empty after splitting, or carrying a name outside
 * `allowed`. A repeat collapses, so `rejected,revoked,rejected` is the two-name set.
 */
export function nameListGuard(value: unknown, allowed: readonly string[]): string[] | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const names = value.split(',').map(name => name.trim()).filter(name => name !== '');
  if (names.length === 0 || names.some(name => !allowed.includes(name))) return null;
  return [...new Set(names)];
}
