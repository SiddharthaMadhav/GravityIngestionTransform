import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { isValidDate, parseInstant } from '../domain/normalise.js';

// Only the envelope is checked here; a problem in it refuses the whole request.
// Rows stay `unknown` and are judged one by one, so one bad row cannot fail a batch.
const v1Page = z.object({
  schema_version: z.literal('1').optional(), // v1 exports do not send it
  snapshot_date: z.string().refine(isValidDate, 'must be a YYYY-MM-DD date'),
  data: z.array(z.unknown()),
});
const v2Page = z.object({
  schema_version: z.literal('2'),
  exported_at: z.string().refine((v) => parseInstant(v).ok, 'must be a timestamp with a timezone'),
  members: z.array(z.unknown()),
});

export const payloadSchema = z.object({
  member_pages: z.array(z.discriminatedUnion('schema_version', [v1Page, v2Page])).default([]),
  claims: z.object({ data: z.array(z.unknown()) }).default({ data: [] }),
});

export type IngestPayload = z.infer<typeof payloadSchema>;

export const hasV1Pages = (payload: IngestPayload) =>
  payload.member_pages.some((p) => p.schema_version !== '2');

const DATA_DIR = fileURLToPath(new URL('../../data', import.meta.url));

/** The files supplied with the brief, in the same shape as a posted payload. */
export async function loadBundled({ v1Enabled = true } = {}): Promise<IngestPayload> {
  const read = async (file: string): Promise<unknown> =>
    JSON.parse(await readFile(path.join(DATA_DIR, file), 'utf8'));
  const v1Files = (await readdir(DATA_DIR)).filter((f) => /^members_page_\d+\.json$/.test(f)).sort();
  const files = [...(v1Enabled ? v1Files : []), 'members_v2_overlap.json'];
  return payloadSchema.parse({
    member_pages: await Promise.all(files.map(read)),
    claims: await read('recent_claims.json'),
  });
}
