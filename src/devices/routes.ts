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
    // Only deliveries this call can help: one still waiting out a backoff, or one with a send open
    // that is not marked yet. Anything else would be written back unchanged, and with the file store
    // every write saves the whole file. So a repeated call costs no write.
    const seen = (await store.listDeliveries()).filter(
      (d) =>
        d.guest === guest &&
        ((d.state === 'PENDING' && d.nextAttemptAt > at) || (d.state === 'IN_FLIGHT' && typeof d.wokenAt !== 'number')),
    );
    for (const delivery of seen) {
      // One compare-and-set for both states, and the callback decides on the state it finds, not on
      // the one that was listed. A send can fail (or a delivery can be claimed) between the list and
      // this write, and the call must still count: the device said it is reachable now.
      await store.updateDelivery(delivery.messageId, { states: ['PENDING', 'IN_FLIGHT'] }, (current) => {
        // The contact can change after the list; an old contact must not touch the new delivery.
        if (current.guest !== guest) return {};
        // Math.min keeps an already overdue delivery at its place in the claim order.
        if (current.state === 'PENDING') return { nextAttemptAt: Math.min(current.nextAttemptAt, at) };
        // A send is open: mark it. Not if it is a newer send than the one listed as open, because
        // then the listed one already failed, backed off and was sent again without this call.
        const newerSend = delivery.state === 'IN_FLIGHT' && current.attempts !== delivery.attempts;
        return newerSend ? {} : { wokenAt: at };
      });
    }
    return reply.code(204).send();
  });
};
