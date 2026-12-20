import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { maskGuest } from '../bookings/routes';
import type { Delivery, Store } from '../types';

export interface OpsDeliveryRoutesOptions {
  store: Store;
  now: () => number;
  /** Empty means these routes are off. */
  opsToken: string;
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

/** One list item. Built field by field: a Delivery holds the confirmation code and the full contact. */
function deliveryItem(d: Delivery, at: number) {
  const last = d.history.at(-1);
  return {
    messageId: d.messageId,
    reservationId: d.reservationId,
    guest: maskGuest(d.guest),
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
  { store, now, opsToken },
) => {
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

  app.get<{ Querystring: { stuck?: unknown } }>('/ops/deliveries', async (request) => {
    // Only the exact string "true" filters. A repeated parameter arrives as an array and is ignored.
    const onlyStuck = request.query.stuck === 'true';
    const at = now();
    const deliveries = (await store.listDeliveries())
      .filter((d) => d.state !== 'DELIVERED' && (!onlyStuck || d.stuck))
      // Sort is stable, so deliveries made in the same millisecond keep the store order.
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    return { deliveries: deliveries.map((d) => deliveryItem(d, at)) };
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
