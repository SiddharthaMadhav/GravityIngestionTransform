import { createHmac, timingSafeEqual } from 'node:crypto';

export const SESSION_MS = 15 * 60 * 1000;

// The __Host- prefix makes browsers insist on Secure and Path=/, and stops another
// subdomain from setting this cookie.
const NAME = '__Host-admin_session';
const ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Strict';

const sign = (payload: string, secret: string) =>
  createHmac('sha256', secret).update(payload).digest('base64url');

/** The cookie holds a key ID and an expiry time, never the key itself. */
export function sessionCookie(keyId: string, secret: string, now: Date): string {
  const payload = `${keyId}.${now.getTime() + SESSION_MS}`;
  return `${NAME}=${payload}.${sign(payload, secret)}; Max-Age=${SESSION_MS / 1000}; ${ATTRIBUTES}`;
}

export const CLEAR_COOKIE = `${NAME}=; Max-Age=0; ${ATTRIBUTES}`;

/** Returns the key ID when the cookie is genuine and has not expired. */
export function readSession(header: string | undefined, secret: string, now: Date): string | null {
  const cookie = (header ?? '').split(/;\s*/).find((c) => c.startsWith(`${NAME}=`));
  const [keyId, expires, signature] = cookie?.slice(NAME.length + 1).split('.') ?? [];
  if (!keyId || !expires || !signature) return null;

  const expected = Buffer.from(sign(`${keyId}.${expires}`, secret));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  return Number(expires) > now.getTime() ? keyId : null;
}
