import crypto from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { CODE_PATTERN } from '../codes';
import type { Booking, Delivery, Store } from '../types';
import { createLookupLimiter } from './lookup-limit';

export const MAX_CODE_TRIES = 10;

export interface BookingRoutesOptions {
  store: Store;
  generateCode: () => string;
  now: () => number;
  /** Failed lookups one IP may make per window. 0 turns the limit off. See PROTOCOL, GET /:code. */
  lookupMissLimit: number;
  lookupMissWindowMs: number;
}

const createBookingBody = z.object({
  reservationId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'must be 1 to 64 characters of A-Z a-z 0-9 _ -'),
  guest: z.string().trim().min(1, 'must not be empty').max(254, 'must be at most 254 characters'),
});

export function describeZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

/** `ana@example.com` becomes `a***@example.com`; anything without `@` becomes its first character plus `***`. */
export function maskGuest(guest: string): string {
  // Split on the last @: the domain never contains one, a quoted local part might.
  const at = guest.lastIndexOf('@');
  const local = at === -1 ? guest : guest.slice(0, at);
  const domain = at === -1 ? '' : guest.slice(at);
  // Array.from splits by code point, so an emoji or accented first letter is not cut in half.
  const first = Array.from(local)[0] ?? '';
  return `${first}***${domain}`;
}

/**
 * Is this the same guest? Compared ignoring case, for emails and for any other contact, so a repeat
 * with other capitals (Ana@x.com, or "ana silva" for "Ana Silva") is not answered with a conflict.
 * Both sides are already trimmed.
 */
export function sameGuest(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function bookingAccepted(reservationId: string, status: 'pending_delivery' | 'delivered') {
  // Built field by field on purpose: the confirmation code must never be in this body.
  return { reservationId, status, links: { delivery: `/bookings/${reservationId}/delivery` } };
}

export const bookingRoutes: FastifyPluginAsync<BookingRoutesOptions> = async (
  app,
  { store, generateCode, now, lookupMissLimit, lookupMissWindowMs },
) => {
  // One limiter per registration, so every app (and every test app) has its own counters.
  const lookupLimiter = createLookupLimiter({ limit: lookupMissLimit, windowMs: lookupMissWindowMs, now });

  /** Answer for a reservation that already has a booking: a repeat (200) or a conflict (409). */
  async function answerExisting(reply: FastifyReply, existing: Booking, guest: string) {
    if (!sameGuest(existing.guest, guest)) {
      return reply.code(409).send({
        error: 'reservation_conflict',
        message: 'This reservation already has a booking for another guest',
      });
    }
    const delivery = await store.getDeliveryByReservation(existing.reservationId);
    const status = delivery?.state === 'DELIVERED' ? 'delivered' : 'pending_delivery';
    return reply.code(200).send(bookingAccepted(existing.reservationId, status));
  }

  app.post('/bookings', async (request, reply) => {
    const parsed = createBookingBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', message: describeZodError(parsed.error) });
    }
    const { reservationId, guest } = parsed.data;

    // Fast path for a repeat. It is not what makes the reservation unique: createBooking is.
    const existing = await store.getByReservation(reservationId);
    if (existing) return answerExisting(reply, existing, guest);

    for (let i = 0; i < MAX_CODE_TRIES; i++) {
      const at = now();
      const createdAt = new Date(at).toISOString();
      const booking: Booking = { reservationId, guest, confirmationCode: generateCode(), createdAt };
      const delivery: Delivery = {
        messageId: crypto.randomUUID(),
        reservationId,
        guest,
        confirmationCode: booking.confirmationCode,
        state: 'PENDING',
        attempts: 0,
        nextAttemptAt: at,
        leaseUntil: null,
        stuck: false,
        createdAt,
        deliveredAt: null,
        history: [],
      };

      const result = await store.createBooking(booking, delivery);
      if (result.ok) return reply.code(202).send(bookingAccepted(reservationId, 'pending_delivery'));
      // A concurrent request for the same reservation won the race: answer as for a repeat.
      if (result.reason === 'reservation_exists') return answerExisting(reply, result.booking, guest);
      // code_taken: try again with a new code.
    }

    request.log.error({ reservationId, tries: MAX_CODE_TRIES }, 'no free confirmation code');
    return reply.code(503).send({
      error: 'code_generation_failed',
      message: `No free confirmation code after ${MAX_CODE_TRIES} tries, please retry`,
    });
  });

  app.get<{ Params: { reservationId: string } }>('/bookings/:reservationId/delivery', async (request, reply) => {
    const delivery = await store.getDeliveryByReservation(request.params.reservationId);
    if (!delivery) {
      return reply.code(404).send({ error: 'not_found', message: 'Unknown reservation' });
    }
    // No confirmation code here: whoever made the booking can read this, the code is for the guest only.
    return reply.code(200).send({
      reservationId: delivery.reservationId,
      messageId: delivery.messageId,
      status: delivery.state,
      attempts: delivery.attempts,
      stuck: delivery.stuck,
      createdAt: delivery.createdAt,
      deliveredAt: delivery.deliveredAt,
      // Same format as the other times. Once delivered there is no next attempt.
      nextAttemptAt: delivery.state === 'DELIVERED' ? null : new Date(delivery.nextAttemptAt).toISOString(),
      history: delivery.history.map((h) => ({
        attempt: h.attempt,
        sentAt: h.sentAt,
        outcome: h.outcome,
        httpStatus: h.httpStatus,
        latencyMs: h.latencyMs,
        error: h.error,
      })),
    });
  });

  app.get<{ Params: { code: string } }>('/:code', async (request, reply) => {
    // Codes can be scanned, so an address with too many misses is stopped before the store is read,
    // even for a right code. The body never repeats the code that was asked for.
    const ip = request.ip;
    const retryAfter = lookupLimiter.blockedFor(ip);
    if (retryAfter > 0) {
      return reply
        .code(429)
        .header('retry-after', String(retryAfter))
        .send({ error: 'too_many_requests', message: `Too many failed lookups, retry in ${retryAfter} s` });
    }
    const code = request.params.code.toLowerCase();
    if (!CODE_PATTERN.test(code)) {
      // Not counted as a miss: a badly formed code can never be a guess that finds a booking, and a
      // browser that opens a code URL also asks for /favicon.ico, which lands here.
      return reply.code(400).send({ error: 'invalid_code', message: 'A code is 5 characters of a-z and 0-9' });
    }
    const booking = await store.getByCode(code);
    if (!booking) {
      lookupLimiter.recordMiss(ip);
      return reply.code(404).send({ error: 'not_found', message: 'Unknown confirmation code' });
    }
    const delivery = await store.getDeliveryByReservation(booking.reservationId);
    if (!delivery) {
      // Booking and delivery are written together, so this is a broken store, not a client error.
      throw new Error('booking has no delivery');
    }
    return reply.code(200).send({
      confirmationCode: booking.confirmationCode,
      reservationId: booking.reservationId,
      guest: maskGuest(booking.guest),
      createdAt: booking.createdAt,
      delivery: { status: delivery.state, attempts: delivery.attempts, deliveredAt: delivery.deliveredAt },
    });
  });
};
