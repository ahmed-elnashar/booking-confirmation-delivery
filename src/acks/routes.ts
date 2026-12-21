import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { describeZodError } from '../bookings/routes';
import { ackTokenAttempt } from '../shared/signing';
import { IGNORED_ACKS_LIMIT, type Store } from '../types';

export interface AckRoutesOptions {
  store: Store;
  ackSecret: string;
  now: () => number;
}

// A missing ackToken is "token is wrong or missing" (401), not a bad body, so it is optional here.
const ackBody = z.object({
  messageId: z.string().min(1).max(128),
  ackToken: z.string().optional(),
});

export const ackRoutes: FastifyPluginAsync<AckRoutesOptions> = async (app, { store, ackSecret, now }) => {
  app.post('/acks', async (request, reply) => {
    const parsed = ackBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', message: describeZodError(parsed.error) });
    }
    const { messageId, ackToken } = parsed.data;

    // The token check needs no store call, so a caller without a token learns nothing, not even
    // whether the message exists.
    const n = ackTokenAttempt(ackSecret, messageId, ackToken);
    if (n === null) {
      return reply.code(401).send({ error: 'invalid_ack_token' });
    }

    const delivery = await store.getDelivery(messageId);
    if (!delivery) return reply.code(404).send({ error: 'not_found' });

    const logIgnored = (sendsToOldContacts: number) =>
      request.log.info(
        { reservationId: delivery.reservationId, messageId, attempt: n, sendsToOldContacts },
        'ack from an old contact ignored',
      );

    const base = delivery.sendsToOldContacts ?? 0;
    const oldContact = base > 0 && n <= base;
    if (oldContact && (delivery.ignoredAcks ?? 0) >= IGNORED_ACKS_LIMIT) {
      logIgnored(base);
      return reply.code(204).send();
    }

    let ignored = false;
    let currentBase = base;
    const delivered = await store.updateDelivery(messageId, { states: ['PENDING', 'IN_FLIGHT'] }, (current) => {
      currentBase = current.sendsToOldContacts ?? 0;
      if (currentBase > 0 && n <= currentBase) {
        ignored = true;
        return { ignoredAcks: Math.min(IGNORED_ACKS_LIMIT, (current.ignoredAcks ?? 0) + 1) };
      }
      return {
        state: 'DELIVERED',
        deliveredAt: new Date(now()).toISOString(),
        leaseUntil: null,
        stuck: false,
        wokenAt: null,
      };
    });
    if (ignored) {
      logIgnored(currentBase);
      return reply.code(204).send();
    }
    // Null means it was already DELIVERED (deliveries are never deleted): a repeat ack, same answer.
    if (delivered) {
      request.log.info(
        { reservationId: delivered.reservationId, messageId, attempts: delivered.attempts },
        'confirmation delivered',
      );
      return reply.code(204).send();
    }
    // One thing is worth a log line here: the ack is for a send made before the last contact
    // change. Nothing is written and nothing is counted, the delivery is complete. A contact cannot
    // change after DELIVERED, so the first read is exact if it already said DELIVERED. If the
    // delivery was completed between that read and the write, read it once more.
    const complete = delivery.state === 'DELIVERED' ? delivery : await store.getDelivery(messageId);
    const finalBase = complete?.sendsToOldContacts ?? 0;
    if (finalBase > 0 && n <= finalBase) {
      request.log.info(
        { reservationId: delivery.reservationId, messageId, attempt: n, sendsToOldContacts: finalBase },
        'ack for a send before the last contact change, after the delivery was complete',
      );
    }
    return reply.code(204).send();
  });
};
