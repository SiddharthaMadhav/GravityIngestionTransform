import type { z } from 'zod';
import { HttpError } from './errors.js';

/** Validates input. The error names the fields at fault but never repeats their values. */
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const fields = new Set(result.error.issues.map((i) => i.path.join('.') || '(unknown or missing field)'));
  throw new HttpError(400, 'invalid_request', `Invalid input: ${[...fields].slice(0, 5).join(', ')}`);
}
