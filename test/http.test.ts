import pg from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { captureLogs } from './helpers.js';

const logs = captureLogs();
let app: FastifyInstance;

beforeAll(() => {
  // Port 1 refuses connections: this is the "database is down" case.
  const pool = new pg.Pool({ connectionString: 'postgres://u:p@127.0.0.1:1/x' });
  app = buildApp({ pool, logger: createLogger(logs.stream) });
  app.post('/test/echo', async () => ({}));
  app.get('/test/boom/:id', async (req) => {
    throw new Error(`failed for ${(req.params as { id: string }).id}`);
  });
});
afterAll(() => app.close());

test('healthz is 200 even when the database is down', async () => {
  const res = await app.inject('/healthz');
  expect(res.statusCode).toBe(200);
});

test('readyz is 503 when the database is down', async () => {
  const res = await app.inject('/readyz');
  expect(res.statusCode).toBe(503);
  expect(res.json().error).toEqual({
    code: 'not_ready',
    message: expect.any(String),
    request_id: expect.any(String),
  });
});

test.each([
  ['unknown route', { method: 'GET', url: '/nope/SYN-M-000123' }, 404],
  ['undecodable URL', { method: 'GET', url: '/test/boom/SYN-M-000123%zz' }, 400],
  ['invalid JSON', { method: 'POST', url: '/test/echo', headers: { 'content-type': 'application/json' }, payload: '{"mbr_id": SYN-M-000123' }, 400],
  ['unexpected error', { method: 'GET', url: '/test/boom/SYN-M-000123?q=SYN-M-000123' }, 500],
] as const)('%s: standard error shape, input neither echoed nor logged', async (_name, request, status) => {
  const res = await app.inject({ ...request });
  expect(res.statusCode).toBe(status);
  expect(res.json().error.request_id).toEqual(expect.any(String));
  expect(res.body).not.toContain('SYN-M');
  expect(logs.text()).not.toContain('SYN-M');
});

test('requests are logged by route template', () => {
  expect(logs.text()).toContain('"route":"/test/boom/:id"');
});

test('the request_id in an error response can be found in the logs', async () => {
  const res = await app.inject('/test/boom/1');
  expect(logs.text()).toContain(`"request_id":"${res.json().error.request_id}"`);
});
