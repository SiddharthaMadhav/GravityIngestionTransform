import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { findKey, type Auth, type Role } from '../db/api-keys.js';
import { HttpError } from './errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    auth: Auth | null;
  }
}

/**
 * Checks the bearer key before the body is read. The tenant comes only from the
 * key; nothing in the request can choose or change it. Admins may do anything an
 * agent can.
 */
export function requireRole(pool: pg.Pool, role: Role) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const key = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    req.auth = key ? await findKey(pool, key) : null;
    if (!req.auth) {
      reply.header('www-authenticate', 'Bearer');
      throw new HttpError(401, 'unauthorized', 'A valid API key is required.');
    }
    if (role === 'admin' && req.auth.role !== 'admin') {
      throw new HttpError(403, 'forbidden', 'This key does not have the admin role.');
    }
  };
}

export function authOf(req: FastifyRequest): Auth {
  if (!req.auth) throw new Error('route is missing requireRole');
  return req.auth;
}
