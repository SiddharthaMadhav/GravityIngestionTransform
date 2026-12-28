import { z } from 'zod';

// Unset and empty both mean "none". Short keys are refused: they are stored
// as a fast hash, which is safe only when the key is long and random.
const apiKey = z.preprocess((v) => (v === '' ? undefined : v), z.string().min(32).optional());

const flag = (fallback: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(fallback)
    .transform((v) => v === 'true');

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  SEED_ON_START: flag('false'),
  INGEST_V1_ENABLED: flag('true'),
  HARBORVIEW_AGENT_KEY: apiKey,
  HARBORVIEW_ADMIN_KEY: apiKey,
  TENANT2_AGENT_KEY: apiKey,
});

export type Config = z.infer<typeof schema>;

/** Names the bad variables but never prints their values, which may be secrets. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => i.path.join('.')))];
    throw new Error(`Missing or invalid environment variables: ${names.join(', ')}`);
  }
  const { HARBORVIEW_AGENT_KEY: a, HARBORVIEW_ADMIN_KEY: b, TENANT2_AGENT_KEY: c } = parsed.data;
  const keys = [a, b, c].filter((k) => k !== undefined);
  if (new Set(keys).size !== keys.length) throw new Error('Each API key must be different');
  return parsed.data;
}
