import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Logger } from 'pino';
import { adminRoutes } from './admin.js';
import { handleError, handleNotFound } from './errors.js';
import { healthRoutes } from './health.js';
import { memberRoutes } from './members.js';

export function buildApp(deps: { pool: pg.Pool; logger: Logger; now?: () => Date }): FastifyInstance {
  const app = Fastify({
    loggerInstance: deps.logger as FastifyBaseLogger,
    // Fastify's own request log prints the raw URL. The hook below replaces it.
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'request_id',
    }),
    // Our own ID, not one from a header, so a caller cannot write into the logs.
    genReqId: () => randomUUID(),
    frameworkErrors: handleError,
  });

  app.decorateRequest('auth', null);
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
  });
  app.addHook('onResponse', async (req, reply) => {
    req.log.info(
      {
        tenant_id: req.auth?.tenantId,
        method: req.method,
        route: req.routeOptions.url ?? 'unmatched',
        status: reply.statusCode,
        duration_ms: Math.round(reply.elapsedTime),
      },
      'request',
    );
  });

  app.setErrorHandler(handleError);
  app.setNotFoundHandler(handleNotFound);
  healthRoutes(app, deps.pool);
  // Each register() is its own scope, so its role check covers only its own routes.
  app.register(async (scope) => memberRoutes(scope, deps.pool));
  app.register(async (scope) => adminRoutes(scope, deps.pool, deps.now ?? (() => new Date())));
  return app;
}
