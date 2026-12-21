import { readFile } from 'node:fs/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { signBody, verifyBody } from '../src/shared/signing';
import type { GuestSimConfig } from './config';
import { DeviceRegistry, type DeviceMode } from './devices';

const pageUrl = new URL('./public/index.html', import.meta.url);
const modes = ['online', 'offline', 'flaky', 'lose-ack', 'slow-ack'] as const;
const messageSchema = z.object({
  messageId: z.string().min(1),
  confirmationCode: z.string().min(1),
  reservationId: z.string().min(1),
  ackToken: z.string().min(1),
  channel: z.enum(['sms', 'email']).optional(),
  attempt: z.number().int().positive(),
  sentAt: z.string(),
});
const modeSchema = z.object({
  mode: z.enum(modes),
  dropRate: z.number().min(0).max(1).optional(),
  slowAckMs: z.number().int().min(0).optional(),
});

export function buildGuestSim(deps: {
  config: GuestSimConfig;
  fetchImpl?: typeof fetch;
  random?: () => number;
  logger?: boolean;
}): FastifyInstance {
  const app = Fastify({
    logger: deps.logger ?? true,
    // A guest may be 254 characters, and longer once URL-encoded. The default of 100 would answer 414
    // on every try, so that guest would never get the confirmation.
    routerOptions: { maxParamLength: 4096 },
  });
  const fetchImpl = deps.fetchImpl ?? fetch;
  const random = deps.random ?? Math.random;
  const registry = new DeviceRegistry();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));

  app.post<{ Params: { guest: string } }>('/devices/:guest/inbox', async (request, reply) => {
    const guest = request.params.guest;
    const device = registry.get(guest);
    if (device.mode === 'offline' || (device.mode === 'flaky' && random() < device.dropRate)) {
      return reply.code(503).send({ error: 'device_unreachable' });
    }

    const rawBody = typeof request.body === 'string' ? request.body : '';
    const signatureHeader = request.headers['x-signature'];
    const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
    if (!verifyBody(deps.config.webhookSecret, rawBody, signature)) {
      return reply.code(401).send({ error: 'invalid_signature' });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody) as unknown;
    } catch {
      return reply.code(401).send({ error: 'invalid_signature' });
    }
    const result = messageSchema.safeParse(parsed);
    if (!result.success) return reply.code(400).send({ error: 'invalid_request' });

    const message = result.data;
    const received = registry.receive(guest, message);
    reply.raw.once('finish', () => {
      if (device.mode === 'online' || device.mode === 'flaky') {
        void sendAck(guest, message.messageId, message.ackToken);
      } else if (device.mode === 'slow-ack') {
        const timer = setTimeout(() => {
          timers.delete(timer);
          void sendAck(guest, message.messageId, message.ackToken);
        }, device.slowAckMs);
        timers.add(timer);
      }
    });
    return reply.code(200).send({ received: true, duplicate: received.duplicate });
  });

  app.get('/devices', async () => ({ devices: registry.list() }));
  app.get<{ Params: { guest: string } }>('/devices/:guest', async (request) => registry.get(request.params.guest));
  app.put<{ Params: { guest: string } }>('/devices/:guest/mode', async (request, reply) => {
    let body: unknown;
    try {
      body = typeof request.body === 'string' ? (JSON.parse(request.body) as unknown) : request.body;
    } catch {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    const parsed = modeSchema.safeParse(body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const guest = request.params.guest;
    const previousMode = registry.setMode(
      guest,
      parsed.data as { mode: DeviceMode; dropRate?: number; slowAckMs?: number },
    );
    const view = registry.get(guest);
    if (previousMode === 'offline' && view.mode !== 'offline') {
      reply.raw.once('finish', () => {
        // Serialized once: the signature must be over the exact bytes that are sent.
        const body = JSON.stringify({ guest, sentAt: new Date().toISOString() });
        void fetchImpl(`${deps.config.serverBaseUrl}/devices/${encodeURIComponent(guest)}/online`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-signature': signBody(deps.config.webhookSecret, body) },
          body,
        })
          .then((response) => {
            if (!response.ok) app.log.warn({ status: response.status, guest }, 'online notification failed');
          })
          .catch((err: unknown) => app.log.warn({ err, guest }, 'online notification failed'));
      });
    }
    return reply.code(200).send(view);
  });

  // Demo page routes. The page is served from this origin, so it talks to the server through here
  // and needs no cross-origin requests.
  app.get('/', async (_request, reply) => {
    const html = await readFile(pageUrl, 'utf8');
    return reply.code(200).header('content-type', 'text/html; charset=utf-8').send(html);
  });
  // The page uses this for links that the browser opens, so it gets the public address.
  app.get('/ui-config', async () => ({ serverBaseUrl: deps.config.serverPublicUrl ?? deps.config.serverBaseUrl }));
  app.post('/demo/bookings', async (request, reply) => {
    let body: unknown;
    try {
      body = typeof request.body === 'string' ? (JSON.parse(request.body) as unknown) : request.body;
    } catch {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    try {
      const response = await fetchImpl(`${deps.config.serverBaseUrl}/bookings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      let payload: unknown = null;
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        // The server answered with something that is not JSON: pass the status on with an empty body.
      }
      return reply.code(response.status).send(payload);
    } catch (err) {
      app.log.warn({ err }, 'demo booking failed');
      return reply.code(502).send({ error: 'server_unreachable' });
    }
  });

  async function sendAck(guest: string, messageId: string, ackToken: string): Promise<void> {
    registry.countAck(guest, messageId);
    try {
      const response = await fetchImpl(`${deps.config.serverBaseUrl}/acks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messageId, ackToken }),
      });
      if (!response.ok) app.log.warn({ status: response.status, guest, messageId }, 'ack failed');
    } catch (err) {
      app.log.warn({ err, guest, messageId }, 'ack failed');
    }
  }

  app.addHook('onClose', async () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  });
  return app;
}
