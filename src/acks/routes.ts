import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { describeZodError } from '../bookings/routes';
import { verifyAckToken } from '../shared/signing';
import type { Store } from '../types';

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
    if (!verifyAckToken(ackSecret, messageId, ackToken)) {
      return reply.code(401).send({ error: 'invalid_ack_token' });
    }

    const delivery = await store.getDelivery(messageId);
    if (!delivery) return reply.code(404).send({ error: 'not_found' });

    const delivered = await store.updateDelivery(messageId, { states: ['PENDING', 'IN_FLIGHT'] }, () => ({
      state: 'DELIVERED',
      deliveredAt: new Date(now()).toISOString(),
      leaseUntil: null,
      stuck: false,
      wokenAt: null,
    }));
    // Null means it was already DELIVERED (deliveries are never deleted): a repeat ack, same answer.
    if (delivered) {
      request.log.info(
        { reservationId: delivered.reservationId, messageId, attempts: delivered.attempts },
        'confirmation delivered',
      );
    }
    return reply.code(204).send();
  });
};
