import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from 'fastify';
import { ackRoutes } from './acks/routes';
import { bookingRoutes } from './bookings/routes';
import { CODE_PATTERN, generateCode as defaultGenerateCode } from './codes';
import { consoleRoutes } from './console/routes';
import { deviceRoutes } from './devices/routes';
import { createEventBuffer, teeLogStream, type EventBuffer } from './ops/events';
import { opsRoutes } from './ops/routes';
import type { Config, Store } from './types';

export interface ServerDeps {
  config: Config;
  store: Store;
  generateCode?: () => string;
  now?: () => number;
  logger?: boolean;
  /** Feeds the console's live log. Every log line becomes one event. */
  events?: EventBuffer;
  /** Where log lines go. stdout by default; tests pass their own. */
  logWrite?: (line: string) => void;
  /** Used to ask the simulated device for its view (ops console only). */
  fetchImpl?: typeof fetch;
}

/**
 * The request URL as it may appear in logs. `GET /a2b34` carries a confirmation code in its path,
 * and codes must never reach a log line, so any single segment that looks like a code is hidden.
 * No real route has such a path (a test checks it), so nothing useful is lost. The guest contact
 * in the path of the "device is online" call is hidden the same way.
 */
export function redactUrl(url: string): string {
  // A client may send the absolute form (`GET http://host/a2b34`). The router accepts it, so drop
  // the origin before looking at the path.
  const target = url.replace(/^https?:\/\/[^/?#]*/i, '');
  const queryStart = target.indexOf('?');
  const pathname = queryStart === -1 ? target : target.slice(0, queryStart);
  let segment = pathname.slice(1);
  // The router also accepts a percent-encoded code, and a trailing slash is one typo away.
  if (segment.endsWith('/')) segment = segment.slice(0, -1);
  try {
    segment = decodeURIComponent(segment);
  } catch {
    // Not valid encoding, so it cannot reach the code route.
  }
  if (!segment.includes('/') && CODE_PATTERN.test(segment.toLowerCase())) return '/[code]';
  // `POST /devices/<guest contact>/online` carries an email or a phone number in its path. A log line
  // and the console's live log must not hold a guest contact either.
  if (/^\/devices\/[^/]+\/online\/?$/i.test(pathname)) return '/devices/[guest]/online';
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

const CLIENT_ERROR_NAMES: Record<number, string> = {
  400: 'invalid_request',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
};

export function buildServer(deps: ServerDeps): FastifyInstance {
  const events = deps.events ?? createEventBuffer();
  const logWrite = deps.logWrite ?? ((line: string) => void process.stdout.write(line));
  // One stream for the request logs and for the dispatcher, which logs through app.log: stdout gets
  // every line unchanged, and the console's live log gets a whitelisted copy.
  const stream = teeLogStream(events, redactUrl, logWrite);
  const app = Fastify({
    logger: (deps.logger ?? true) ? { serializers: { req: serializeRequest }, stream } : false,
    // A guest may be 254 characters, and URL-encoded up to 12 per character. The default of 100 would
    // answer 414 to POST /devices/:guest/online for a long but valid contact.
    routerOptions: { maxParamLength: 4096 },
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    // One error shape on purpose, `{ error, message }`, but the real status is kept so a client can
    // tell bad JSON (400) from a body that is too large (413) or a wrong content type (415).
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      return reply
        .code(status)
        .send({ error: CLIENT_ERROR_NAMES[status] ?? 'invalid_request', message: error.message });
    }
    request.log.error({ err: error }, 'unhandled error');
    return reply.code(500).send({ error: 'internal_error' });
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ error: 'not_found', message: 'Unknown route' });
  });

  const now = deps.now ?? Date.now;
  app.register(bookingRoutes, {
    store: deps.store,
    generateCode: deps.generateCode ?? (() => defaultGenerateCode()),
    now,
    lookupMissLimit: deps.config.lookupMissLimit,
    lookupMissWindowMs: deps.config.lookupMissWindowMs,
  });
  app.register(ackRoutes, { store: deps.store, ackSecret: deps.config.ackSecret, now });
  app.register(deviceRoutes, { store: deps.store, webhookSecret: deps.config.webhookSecret, now });
  app.register(opsRoutes, {
    store: deps.store,
    now,
    opsToken: deps.config.opsToken,
    guestBaseUrl: deps.config.guestBaseUrl,
    fetchImpl: deps.fetchImpl ?? fetch,
    events,
  });
  app.register(consoleRoutes);

  return app;
}
