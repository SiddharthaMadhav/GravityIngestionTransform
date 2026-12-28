import { pino, type DestinationStream, type Logger } from 'pino';

/**
 * Error messages can quote input values (Postgres does this in both `message`
 * and `detail`), so only the type, code and stack frames are logged.
 */
export function safeError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { type: typeof err };
  const code = (err as { code?: unknown }).code;
  return {
    type: err.name,
    code: typeof code === 'string' ? code : undefined,
    frames: err.stack?.split('\n').filter((line) => /^\s+at /.test(line)).map((l) => l.trim()),
  };
}

export function createLogger(destination?: DestinationStream): Logger {
  const options = {
    base: null,
    timestamp: pino.stdTimeFunctions.isoTime,
    serializers: { err: safeError },
  };
  return destination ? pino(options, destination) : pino(options);
}
