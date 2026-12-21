import crypto from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { CODE_PATTERN } from '../codes';
import { maskContact, parseContact, sameContact } from '../contacts';
import type { Booking, Contact, Delivery, Store } from '../types';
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

const RESERVATION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const guestField = z.string().trim().min(1, 'must not be empty').max(254, 'must be at most 254 characters');
const channelField = z.enum(['sms', 'email']);

const createBookingBody = z.object({
  reservationId: z.string().regex(RESERVATION_ID, 'must be 1 to 64 characters of A-Z a-z 0-9 _ -'),
  guest: guestField,
  // Optional only here: a body without it means what it meant before change 1.
  channel: channelField.optional(),
});

const changeContactBody = z.object({ guest: guestField, channel: channelField });

export function describeZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

/** `ana@example.com` becomes `a***@example.com`; anything without `@` becomes its first character plus `***`. */
export function maskGuest(guest: string): string {
  return maskContact({ guest });
}

/**
 * Is this the same guest? Compared ignoring case, for emails and for any other contact, so a repeat
 * with other capitals (Ana@x.com, or "ana silva" for "Ana Silva") is not answered with a conflict.
 * Both sides are already trimmed.
 */
export function sameGuest(a: string, b: string): boolean {
  return sameContact({ guest: a }, { guest: b });
}

/** The two counts of a contact change, each only when above 0. Neither holds a contact. */
export function afterChange(delivery: Delivery): { sendsToOldContacts?: number; ignoredAcks?: number } {
  const { sendsToOldContacts = 0, ignoredAcks = 0 } = delivery;
  return {
    ...(sendsToOldContacts > 0 ? { sendsToOldContacts } : {}),
    ...(ignoredAcks > 0 ? { ignoredAcks } : {}),
  };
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

  /**
   * Answer for a reservation that already has a booking: a repeat (200) or a conflict (409). It is
   * compared with the contact the booking has now, and a repeat never changes it.
   */
  async function answerExisting(reply: FastifyReply, existing: Booking, contact: Contact) {
    if (!sameContact(existing, contact)) {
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
    const { reservationId, channel } = parsed.data;
    const parsedContact = parseContact(parsed.data.guest, channel);
    if (!parsedContact.ok) return reply.code(400).send({ error: 'invalid_request', message: parsedContact.message });
    const contact = parsedContact.contact;
    const { guest } = contact;
    // Only when named: a booking without a channel keeps the record it had before change 1.
    const withChannel = channel ? { channel } : {};

    // Fast path for a repeat. It is not what makes the reservation unique: createBooking is.
    const existing = await store.getByReservation(reservationId);
    if (existing) return answerExisting(reply, existing, contact);

    for (let i = 0; i < MAX_CODE_TRIES; i++) {
      const at = now();
      const createdAt = new Date(at).toISOString();
      const booking: Booking = { reservationId, guest, ...withChannel, confirmationCode: generateCode(), createdAt };
      const delivery: Delivery = {
        messageId: crypto.randomUUID(),
        reservationId,
        guest,
        ...withChannel,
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
      if (result.reason === 'reservation_exists') return answerExisting(reply, result.booking, contact);
      // code_taken: try again with a new code.
    }

    request.log.error({ reservationId, tries: MAX_CODE_TRIES }, 'no free confirmation code');
    return reply.code(503).send({
      error: 'code_generation_failed',
      message: `No free confirmation code after ${MAX_CODE_TRIES} tries, please retry`,
    });
  });

  app.put<{ Params: { reservationId: string } }>('/bookings/:reservationId/contact', async (request, reply) => {
    const parsed = changeContactBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', message: describeZodError(parsed.error) });
    }
    const parsedContact = parseContact(parsed.data.guest, parsed.data.channel);
    if (!parsedContact.ok) return reply.code(400).send({ error: 'invalid_request', message: parsedContact.message });
    const next = parsedContact.contact;
    const { reservationId } = request.params;
    const notFound = () => reply.code(404).send({ error: 'not_found', message: 'Unknown reservation' });
    // No booking can have such an id, so the store is not asked.
    if (!RESERVATION_ID.test(reservationId)) return notFound();

    // One write decides it all: same contact, already delivered, or a change. A read before it could
    // be stale by the time of the write, because an ack or another change can land in between. So
    // this handler reads nothing else, before or after: the result holds all the answer needs.
    const result = await store.changeContact(reservationId, now(), (current) =>
      sameContact(current, next) ? null : next,
    );
    if (!result.ok) {
      if (result.reason === 'not_found') return notFound();
      return reply
        .code(409)
        .send({ error: 'already_delivered', message: 'This booking is already delivered, its contact cannot change' });
    }
    const { delivery, changed } = result;
    if (changed) {
      request.log.info(
        { reservationId, messageId: delivery.messageId, attempts: delivery.attempts },
        'contact changed',
      );
    }
    // Built field by field: the delivery holds the code and the contact.
    return reply.code(200).send({
      reservationId,
      status: delivery.state === 'DELIVERED' ? 'delivered' : 'pending_delivery',
      changed,
      links: { delivery: `/bookings/${reservationId}/delivery` },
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
      // Only above 0, so a booking whose contact never changed has the body it had before change 1.
      ...afterChange(delivery),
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
      guest: maskContact(booking),
      // Only when the booking has one, so a booking without a channel keeps today's body.
      ...(booking.channel ? { channel: booking.channel } : {}),
      createdAt: booking.createdAt,
      delivery: { status: delivery.state, attempts: delivery.attempts, deliveredAt: delivery.deliveredAt },
    });
  });
};
