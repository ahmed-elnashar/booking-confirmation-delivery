import type { FastifyPluginAsync } from 'fastify';
import type { Store } from '../types';

export interface DeviceRoutesOptions {
  store: Store;
  now: () => number;
}

export const deviceRoutes: FastifyPluginAsync<DeviceRoutesOptions> = async (app, { store, now }) => {
  /** The device is back: its PENDING deliveries become due now instead of waiting out the backoff. */
  app.post<{ Params: { guest: string } }>('/devices/:guest/online', async (request, reply) => {
    const { guest } = request.params;
    const at = now();
    // The guest is compared exactly: it is the same string the device was addressed with.
    const pending = (await store.listDeliveries()).filter((d) => d.guest === guest && d.state === 'PENDING');
    for (const delivery of pending) {
      // Compare-and-set, so a delivery that was claimed or acked in the meantime is left alone. Math.min
      // keeps an already overdue delivery at its place in the claim order.
      await store.updateDelivery(delivery.messageId, { states: ['PENDING'] }, (current) => ({
        nextAttemptAt: Math.min(current.nextAttemptAt, at),
      }));
    }
    return reply.code(204).send();
  });
};
