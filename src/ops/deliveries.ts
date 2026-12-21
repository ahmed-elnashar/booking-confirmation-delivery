import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { afterChange, describeZodError, maskGuest } from '../bookings/routes';
import { maskContact } from '../contacts';
import type { Delivery, Store } from '../types';
import { streamEvents, type EventBuffer } from './events';

export interface OpsDeliveryRoutesOptions {
  store: Store;
  now: () => number;
  /** Empty means these routes are off. */
  opsToken: string;
  /** Where the simulated devices live. Only the detail view and the demo device control use it. */
  guestBaseUrl: string;
  fetchImpl: typeof fetch;
  events: EventBuffer;
}

/** The device is only asked for its view, so a slow simulator must not hold the detail view up. */
export const DEVICE_TIMEOUT_MS = 1000;
export const LIST_ALL_DEFAULT = 50;
export const LIST_ALL_MAX = 200;

/** The few fields we read from the simulator's device view. Its inbox holds codes and is never passed on. */
const deviceViewSchema = z.object({
  mode: z.string(),
  received: z.number(),
  displayed: z.number(),
  inbox: z.array(z.object({ messageId: z.string(), receivedCount: z.number() })).optional(),
});

const deviceModeBody = z.object({
  guest: z.string().trim().min(1, 'must not be empty').max(254, 'must be at most 254 characters'),
  mode: z.enum(['online', 'offline']),
});

function listLimit(value: unknown): number {
  const n = typeof value === 'string' ? Number.parseInt(value, 10) : NaN;
  if (!Number.isFinite(n) || n < 1) return LIST_ALL_DEFAULT;
  return Math.min(n, LIST_ALL_MAX);
}

/** A resend reads, then writes. A send that starts between the two makes it read again, this many times at most. */
export const MAX_RESEND_TRIES = 3;

/**
 * Constant time, and the length of the token does not leak either: both sides are hashed first, so
 * timingSafeEqual always compares 32 bytes and never throws on a length mismatch.
 */
export function opsTokenMatches(expected: string, given: string | undefined): boolean {
  if (expected === '' || given === undefined) return false;
  const left = createHash('sha256').update(expected).digest();
  const right = createHash('sha256').update(given).digest();
  return timingSafeEqual(left, right);
}

/** Only when the delivery has one, so a delivery without a channel keeps the keys it had. */
function withChannel(d: Delivery) {
  return d.channel ? { channel: d.channel } : {};
}

/** One list item. Built field by field: a Delivery holds the confirmation code and the full contact. */
function deliveryItem(d: Delivery, at: number) {
  const last = d.history.at(-1);
  return {
    messageId: d.messageId,
    reservationId: d.reservationId,
    guest: maskContact(d),
    ...withChannel(d),
    state: d.state,
    attempts: d.attempts,
    stuck: d.stuck,
    createdAt: d.createdAt,
    // Never negative, even if the clock moved back since the booking was made.
    ageSeconds: Math.max(0, Math.floor((at - Date.parse(d.createdAt)) / 1000)),
    // While a send is open the next try depends on the ack or the lease, not on a planned time.
    nextAttemptAt: d.state === 'IN_FLIGHT' ? null : new Date(d.nextAttemptAt).toISOString(),
    lastAttempt: last
      ? {
          attempt: last.attempt,
          sentAt: last.sentAt,
          outcome: last.outcome,
          httpStatus: last.httpStatus,
          error: last.error,
        }
      : null,
  };
}

/**
 * Registered as its own plugin so the token hook covers only these routes: `/health` and `/metrics`
 * live in the parent plugin and stay open.
 */
export const opsDeliveryRoutes: FastifyPluginAsync<OpsDeliveryRoutesOptions> = async (
  app,
  { store, now, opsToken, guestBaseUrl, fetchImpl, events },
) => {
  // loadConfig already strips a trailing slash, but a config built in code (as in the tests) may not.
  const baseUrl = guestBaseUrl.replace(/\/+$/, '');
  const deviceUrl = (guest: string) => `${baseUrl}/devices/${encodeURIComponent(guest)}`;

  /** What the guest's device says about one message. Null when the simulator cannot be reached. */
  async function deviceFor(d: Delivery) {
    try {
      const response = await fetchImpl(deviceUrl(d.guest), { signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS) });
      if (!response.ok) return null;
      const parsed = deviceViewSchema.safeParse(await response.json());
      if (!parsed.success) return null;
      const view = parsed.data;
      if (view.inbox === undefined) return { mode: view.mode, received: view.received, displayed: view.displayed };
      // The device shows a message once, however often it got it, so displayed is 0 or 1.
      const item = view.inbox.find((i) => i.messageId === d.messageId);
      return { mode: view.mode, received: item?.receivedCount ?? 0, displayed: item ? 1 : 0 };
    } catch {
      return null;
    }
  }

  // Ended in preClose, not onClose: Fastify closes the HTTP server before the onClose hooks run, and
  // that close waits for every open connection, so a stream would hold the shutdown up.
  const openStreams = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const end of [...openStreams]) end();
  });

  // onRequest runs before the body is parsed and before any handler, so a caller without the token
  // gets no store read and learns nothing, not even whether a message exists.
  app.addHook('onRequest', async (request, reply) => {
    if (opsToken === '') {
      return reply.code(503).send({ error: 'ops_disabled', message: 'Ops routes are off: OPS_TOKEN is not set' });
    }
    const header = request.headers['x-ops-token'];
    // A repeated header is not a valid token.
    if (!opsTokenMatches(opsToken, typeof header === 'string' ? header : undefined)) {
      return reply.code(401).send({ error: 'invalid_ops_token', message: 'Missing or wrong x-ops-token header' });
    }
  });

  app.get<{ Querystring: { stuck?: unknown; all?: unknown; limit?: unknown } }>('/ops/deliveries', async (request) => {
    // Only the exact string "true" filters. A repeated parameter arrives as an array and is ignored.
    const onlyStuck = request.query.stuck === 'true';
    const all = request.query.all === 'true';
    const at = now();
    const matching = (await store.listDeliveries()).filter(
      (d) => (all || d.state !== 'DELIVERED') && (!onlyStuck || d.stuck),
    );
    // Sort is stable, so deliveries made in the same millisecond keep the store order.
    const deliveries = all
      ? // The console wants what just happened, so newest first and capped.
        matching
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
          .slice(0, listLimit(request.query.limit))
      : matching.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    return { deliveries: deliveries.map((d) => deliveryItem(d, at)) };
  });

  app.get<{ Params: { messageId: string } }>('/ops/deliveries/:messageId', async (request, reply) => {
    const d = await store.getDelivery(request.params.messageId);
    if (!d) return reply.code(404).send({ error: 'not_found', message: 'Unknown messageId' });
    // Field by field: the Delivery holds the confirmation code and the full contact.
    return {
      messageId: d.messageId,
      reservationId: d.reservationId,
      guest: maskContact(d),
      ...withChannel(d),
      state: d.state,
      attempts: d.attempts,
      stuck: d.stuck,
      ...afterChange(d),
      nextAttemptAt: d.state === 'PENDING' ? new Date(d.nextAttemptAt).toISOString() : null,
      leaseUntil: d.leaseUntil === null ? null : new Date(d.leaseUntil).toISOString(),
      createdAt: d.createdAt,
      deliveredAt: d.deliveredAt,
      history: d.history.map((h) => ({
        attempt: h.attempt,
        sentAt: h.sentAt,
        outcome: h.outcome,
        httpStatus: h.httpStatus,
        latencyMs: h.latencyMs,
        error: h.error,
      })),
      device: await deviceFor(d),
    };
  });

  // Exists only because the device is simulated: it lets the console show a retry and a recovery.
  // A real guest device has no switch the server could flip.
  app.post('/ops/devices/mode', async (request, reply) => {
    const parsed = deviceModeBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', message: describeZodError(parsed.error) });
    }
    const { guest, mode } = parsed.data;
    try {
      const response = await fetchImpl(`${deviceUrl(guest)}/mode`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode }),
        signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS),
      });
      if (!response.ok) return reply.code(502).send({ error: 'device_unreachable' });
    } catch {
      return reply.code(502).send({ error: 'device_unreachable' });
    }
    return { guest: maskGuest(guest), mode };
  });

  app.get('/ops/events', async (_request, reply) => {
    const end = streamEvents(reply, events, () => openStreams.delete(end));
    openStreams.add(end);
  });

  app.post<{ Params: { messageId: string } }>('/ops/deliveries/:messageId/resend', async (request, reply) => {
    const { messageId } = request.params;
    for (let tries = 1; ; tries++) {
      const current = await store.getDelivery(messageId);
      if (!current) return reply.code(404).send({ error: 'not_found', message: 'Unknown messageId' });
      if (current.state === 'DELIVERED') {
        return reply.code(409).send({ error: 'already_delivered', message: 'This delivery is already delivered' });
      }
      // IN_FLIGHT: the lease retries it on its own. The last case only happens if a send started
      // between our read and our write on every try: the dispatcher is sending it right now anyway.
      if (current.state === 'IN_FLIGHT' || tries > MAX_RESEND_TRIES) {
        request.log.info(
          { messageId, reservationId: current.reservationId, state: current.state, resent: false },
          'manual resend',
        );
        return reply.code(202).send({ messageId, state: current.state, resent: false });
      }

      // Compare-and-set: only a delivery that is still PENDING is moved. It keeps its messageId, code,
      // attempts, stuck and history, so the device drops the repeat and the alert stays.
      // Math.min: a delivery that is already overdue keeps its place in the line.
      const updated = await store.updateDelivery(messageId, { states: ['PENDING'] }, (pending) => ({
        nextAttemptAt: Math.min(pending.nextAttemptAt, now()),
      }));
      if (updated) {
        request.log.info(
          { messageId, reservationId: updated.reservationId, state: updated.state, resent: true },
          'manual resend',
        );
        return reply.code(202).send({ messageId, state: updated.state, resent: true });
      }
      // Lost the race: it was claimed or acked in between. Read it again and answer by its new state.
    }
  });
};
