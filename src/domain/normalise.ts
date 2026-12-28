import { createHash } from 'node:crypto';

export function isValidMbrId(value: unknown): value is string {
  return typeof value === 'string' && /^SYN-M-\d{6}$/.test(value);
}

/** True for a real calendar date written as YYYY-MM-DD (so not 2026-02-30). */
export function isValidDate(value: unknown): value is string {
  const m = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (month < 1 || month > 12) return false;
  // Day 0 of the next month is the last day of this one.
  return day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export type InstantResult =
  | { ok: true; instant: Date }
  | { ok: false; reason: 'unparseable' | 'missing_timezone' };

const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(Z|[+-](?:0\d|1[0-4]):[0-5]\d)?$/;

/**
 * Parses an ISO 8601 timestamp to an instant. A timestamp without an offset is
 * refused: JavaScript would silently read it in the server's own timezone.
 */
export function parseInstant(value: unknown): InstantResult {
  const m = typeof value === 'string' ? TIMESTAMP.exec(value) : null;
  if (!m || !isValidDate(m[1])) return { ok: false, reason: 'unparseable' };
  if (!m[2]) return { ok: false, reason: 'missing_timezone' };
  return { ok: true, instant: new Date(m[0]) };
}

/** Returns a US number as +1XXXXXXXXXX, or null when it cannot be dialled. */
export function normalisePhone(value: string | null): string | null {
  if (value === null || !/^[\d\s().+-]+$/.test(value)) return null;
  const digits = value.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  // Area code and exchange never start with 0 or 1.
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) ? `+1${digits}` : null;
}

/** "Engström K." becomes "engstrom-k". Null when there is nothing to build from. */
export function careManagerId(name: string | null): string | null {
  const slug = (name ?? '')
    .normalize('NFC') // "ö" can arrive as one character or two; make them equal
    .normalize('NFD')
    .replace(/\p{M}/gu, '') // then drop the accents
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || null;
}

/** JSON with object keys sorted at every level. Array order is kept. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
}

export function contentHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
