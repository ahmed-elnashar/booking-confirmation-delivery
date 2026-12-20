import type { FastifyPluginAsync } from 'fastify';
import { verifyBody } from '../shared/signing';
import type { Store } from '../types';

export interface DeviceRoutesOptions {
  store: Store;
  webhookSecret: string;
  now: () => number;
}

/** The `guest` field of a JSON body, or null if the body is not JSON or has no string guest. */
function guestOf(rawBody: string): string | null {
  try {
    const parsed = JSON.parse(rawBody) as { guest?: unknown } | null;
    return typeof parsed?.guest === 'string' ? parsed.guest : null;
  } catch {
    return null;
  }
}

export const deviceRoutes: FastifyPluginAsync<DeviceRoutesOptions> = async (app, { store, webhookSecret, now }) => {
  // The signature is over the exact bytes the device sent, so keep the body as a string. Fastify
  // scopes a parser to the plugin that adds it: the other routes keep the normal JSON parser.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));

  /**
   * The device is back: its PENDING deliveries become due now instead of waiting out the backoff. A
   * delivery with a send open is marked, so that if this send fails the retry skips the backoff too.
   */
  app.post<{ Params: { guest: string } }>('/devices/:guest/online', async (request, reply) => {
    const { guest } = request.params;
    const rawBody = typeof request.body === 'string' ? request.body : '';
    const signatureHeader = request.headers['x-signature'];
    const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
    // The guest check stops a signed call of one guest from being replayed for another guest.
    if (!verifyBody(webhookSecret, rawBody, signature) || guestOf(rawBody) !== guest) {
      return reply.code(401).send({ error: 'invalid_signature' });
    }

    const at = now();
    // The guest is compared exactly: it is the same string the device was addressed with.
    // Only deliveries that are still waiting out a backoff. One that is already due would be written
    // back unchanged, and every store write saves the whole file.
    const ofGuest = (await store.listDeliveries()).filter((d) => d.guest === guest);
    const pending = ofGuest.filter((d) => d.state === 'PENDING' && d.nextAttemptAt > at);
    for (const delivery of pending) {
      // Compare-and-set, so a delivery that was claimed or acked in the meantime is left alone. Math.min
      // keeps an already overdue delivery at its place in the claim order.
      await store.updateDelivery(delivery.messageId, { states: ['PENDING'] }, (current) => ({
        nextAttemptAt: Math.min(current.nextAttemptAt, at),
      }));
    }
    // An already marked send keeps its mark, so a repeated call costs no write here either.
    const open = ofGuest.filter((d) => d.state === 'IN_FLIGHT' && typeof d.wokenAt !== 'number');
    for (const delivery of open) {
      // Matching on attempts puts the mark on the send that was open when the device called, never on
      // a later one.
      await store.updateDelivery(delivery.messageId, { states: ['IN_FLIGHT'], attempts: delivery.attempts }, () => ({
        wokenAt: at,
      }));
    }
    return reply.code(204).send();
  });
};
