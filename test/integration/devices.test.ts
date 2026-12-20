import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '../../src/store/memory-store';
import { addDelivery } from '../unit/delivery-fixtures';
import { makeApp } from './helpers';

const NOW = Date.parse('2026-12-20T17:00:00.000Z');
const LATER = NOW + 60_000;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function setup() {
  const store = new MemoryStore();
  const { app } = makeApp({ store, now: () => NOW });
  apps.push(app);
  return { app, store };
}

const online = (app: FastifyInstance, guest: string) =>
  app.inject({ method: 'POST', url: `/devices/${encodeURIComponent(guest)}/online` });

describe('POST /devices/:guest/online', () => {
  it('makes every PENDING delivery of that guest due now, and leaves everything else alone', async () => {
    const { app, store } = await setup();
    await addDelivery(store, 1, { guest: 'ana@example.com', nextAttemptAt: LATER, attempts: 2 });
    await addDelivery(store, 2, { guest: 'ana@example.com', nextAttemptAt: LATER + 5, attempts: 3 });
    await addDelivery(store, 3, {
      guest: 'ana@example.com',
      state: 'IN_FLIGHT',
      leaseUntil: LATER,
      nextAttemptAt: LATER,
    });
    await addDelivery(store, 4, { guest: 'ana@example.com', state: 'DELIVERED', nextAttemptAt: LATER });
    await addDelivery(store, 5, { guest: 'bob@example.com', nextAttemptAt: LATER });
    // Already overdue: keeps its earlier time, so it stays first in the claim order.
    await addDelivery(store, 6, { guest: 'ana@example.com', nextAttemptAt: NOW - 10 });

    const res = await online(app, 'ana@example.com');

    expect(res.statusCode).toBe(204);
    const byId = new Map((await store.listDeliveries()).map((d) => [d.messageId, d]));
    expect(byId.get('msg-1')).toMatchObject({ state: 'PENDING', nextAttemptAt: NOW, attempts: 2 });
    expect(byId.get('msg-2')).toMatchObject({ state: 'PENDING', nextAttemptAt: NOW, attempts: 3 });
    expect(byId.get('msg-3')).toMatchObject({ state: 'IN_FLIGHT', nextAttemptAt: LATER });
    expect(byId.get('msg-4')).toMatchObject({ state: 'DELIVERED', nextAttemptAt: LATER });
    expect(byId.get('msg-5')).toMatchObject({ state: 'PENDING', nextAttemptAt: LATER });
    expect(byId.get('msg-6')).toMatchObject({ nextAttemptAt: NOW - 10 });
  });

  it('an unknown guest still gives 204', async () => {
    const { app } = await setup();
    expect((await online(app, 'nobody@example.com')).statusCode).toBe(204);
  });

  it('works for a 254-character guest with characters that need URL encoding', async () => {
    const { app, store } = await setup();
    const guest = `${'é+/ '.repeat(62)}a@bcde`;
    expect(guest).toHaveLength(254);
    await addDelivery(store, 1, { guest, nextAttemptAt: LATER });

    const res = await online(app, guest);

    expect(res.statusCode).toBe(204);
    expect((await store.getDelivery('msg-1'))!.nextAttemptAt).toBe(NOW);
  });
});
