import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from 'fastify';
import { bookingRoutes } from './bookings/routes';
import { CODE_PATTERN, generateCode as defaultGenerateCode } from './codes';
import type { Config, Store } from './types';

export interface ServerDeps {
  config: Config;
  store: Store;
  generateCode?: () => string;
  now?: () => number;
  logger?: boolean;
}

/**
 * The request URL as it may appear in logs. `GET /a2b34` carries a confirmation code in its path,
 * and codes must never reach a log line, so any single segment that looks like a code is hidden.
 * No real route has such a path (a test checks it), so nothing useful is lost.
 */
export function redactUrl(url: string): string {
  const queryStart = url.indexOf('?');
  const pathname = queryStart === -1 ? url : url.slice(0, queryStart);
  const segment = pathname.slice(1);
  if (!segment.includes('/') && CODE_PATTERN.test(segment.toLowerCase())) return '/[code]';
  return url;
}

function serializeRequest(request: FastifyRequest) {
  return {
    method: request.method,
    url: redactUrl(request.url),
    host: request.host,
    remoteAddress: request.ip,
  };
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({
    logger: (deps.logger ?? true) ? { serializers: { req: serializeRequest } } : false,
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status === 415) {
      return reply.code(415).send({ error: 'unsupported_media_type', message: error.message });
    }
    // One error shape on purpose: Fastify's other client errors (bad JSON, empty body, body too
    // large) are all "bad input" in the protocol.
    if (status >= 400 && status < 500) {
      return reply.code(400).send({ error: 'invalid_request', message: error.message });
    }
    request.log.error({ err: error }, 'unhandled error');
    return reply.code(500).send({ error: 'internal_error' });
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ error: 'not_found', message: 'Unknown route' });
  });

  app.register(bookingRoutes, {
    store: deps.store,
    generateCode: deps.generateCode ?? (() => defaultGenerateCode()),
    now: deps.now ?? Date.now,
  });

  return app;
}
