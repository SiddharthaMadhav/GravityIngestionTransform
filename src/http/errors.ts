import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function send(req: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message, request_id: req.id } });
}

export function handleError(err: FastifyError | HttpError, req: FastifyRequest, reply: FastifyReply) {
  if (err instanceof HttpError) return send(req, reply, err.statusCode, err.code, err.message);

  // Errors raised by Fastify itself (bad JSON, body too large, bad URL). Their
  // messages can quote the input, so the client gets fixed text.
  const status = err.statusCode ?? 500;
  if (status === 413) return send(req, reply, 413, 'payload_too_large', 'The request body is too large.');
  if (status >= 400 && status < 500) {
    return send(req, reply, status, 'bad_request', 'The request could not be processed.');
  }
  req.log.error({ err }, 'request failed');
  return send(req, reply, 500, 'internal_error', 'Something went wrong.');
}

export function handleNotFound(req: FastifyRequest, reply: FastifyReply) {
  return send(req, reply, 404, 'not_found', 'Not found.');
}
