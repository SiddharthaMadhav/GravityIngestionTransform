import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { isValidDate } from '../domain/normalise.js';

// Only the envelope is checked here; a problem in it refuses the whole request.
// Rows stay `unknown` and are judged one by one, so one bad row cannot fail a batch.
export const payloadSchema = z.object({
  member_pages: z
    .array(
      z.object({
        snapshot_date: z.string().refine(isValidDate, 'must be a YYYY-MM-DD date'),
        data: z.array(z.unknown()),
      }),
    )
    .default([]),
  claims: z.object({ data: z.array(z.unknown()) }).default({ data: [] }),
});

export type IngestPayload = z.infer<typeof payloadSchema>;

const DATA_DIR = fileURLToPath(new URL('../../data', import.meta.url));

/** The files supplied with the brief, in the same shape as a posted payload. */
export async function loadBundled(): Promise<IngestPayload> {
  const read = async (file: string): Promise<unknown> =>
    JSON.parse(await readFile(path.join(DATA_DIR, file), 'utf8'));
  const pages = (await readdir(DATA_DIR)).filter((f) => /^members_page_\d+\.json$/.test(f)).sort();
  return payloadSchema.parse({
    member_pages: await Promise.all(pages.map(read)),
    claims: await read('recent_claims.json'),
  });
}
