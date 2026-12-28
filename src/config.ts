import { z } from 'zod';

// Unset and empty both mean "none". Short values are refused: the hashing and signing
// used here are safe only when the secret is long and random.
const secret = z.preprocess((v) => (v === '' ? undefined : v), z.string().min(32).optional());

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  SEED_ON_START: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  HARBORVIEW_AGENT_KEY: secret,
  HARBORVIEW_ADMIN_KEY: secret,
  TENANT2_AGENT_KEY: secret,
  SESSION_SECRET: secret,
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
