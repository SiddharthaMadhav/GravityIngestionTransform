// Helpers for reading untrusted source rows, shared by the v1 and v2 mappers.
import { canonicalJson, parseInstant } from '../domain/normalise.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export type Row = Record<string, unknown>;

export function asRow(value: unknown): Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
}

export function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** Postgres cannot store NUL or half of a surrogate pair, so one would fail the batch. */
export function hasUnstorableText(raw: unknown): boolean {
  return /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f])/.test(canonicalJson(raw));
}

/** A reason code such as "last_contact_at_in_future", or null when the timestamp is usable. */
export function timestampRejection(field: string, value: unknown, now: Date): string | null {
  const parsed = parseInstant(value);
  if (!parsed.ok) return `${field}_${parsed.reason}`;
  return parsed.instant.getTime() > now.getTime() + DAY_MS ? `${field}_in_future` : null;
}

export function isGapList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((g) => typeof g === 'string');
}

/** True when the timestamp falls on a later UTC day than the snapshot. */
export function isAfterSnapshot(timestamp: unknown, snapshotDate: string): boolean {
  const parsed = parseInstant(timestamp);
  return parsed.ok && parsed.instant.getTime() >= Date.parse(snapshotDate) + DAY_MS;
}

/** Any value counts as a death, even one that is not a valid date. */
export function reportsDeath(value: unknown): boolean {
  return value !== null && value !== undefined && value !== '';
}
