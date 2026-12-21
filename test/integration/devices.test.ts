import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { signBody } from '../../src/shared/signing';
import { MemoryStore } from '../../src/store/memory-store';
import { addDelivery } from '../unit/delivery-fixtures';
import { makeApp, postBooking, testConfig } from './helpers';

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

const bodyFor = (guest: string) => JSON.stringify({ guest, sentAt: new Date(NOW).toISOString() });

/** The call as the device makes it. Every part can be overridden to break it. */
const online = (app: FastifyInstance, guest: string, options: { body?: string; signature?: string | null } = {}) => {
  const body = options.body ?? bodyFor(guest);
  const signature = options.signature === undefined ? signBody(testConfig.webhookSecret, body) : options.signature;
  return app.inject({
    method: 'POST',
    url: `/devices/${encodeURIComponent(guest)}/online`,
    headers: { 'content-type': 'application/json', ...(signature !== null ? { 'x-signature': signature } : {}) },
    payload: body,
  });
};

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

  it('marks every IN_FLIGHT delivery of that guest with wokenAt, and no other delivery', async () => {
    const { app, store } = await setup();
    await addDelivery(store, 1, { guest: 'ana@example.com', state: 'IN_FLIGHT', attempts: 2, leaseUntil: LATER });
    await addDelivery(store, 2, { guest: 'bob@example.com', state: 'IN_FLIGHT', attempts: 1, leaseUntil: LATER });
    await addDelivery(store, 3, { guest: 'ana@example.com', state: 'DELIVERED' });
    await addDelivery(store, 4, { guest: 'ana@example.com', nextAttemptAt: LATER });

    expect((await online(app, 'ana@example.com')).statusCode).toBe(204);

    const byId = new Map((await store.listDeliveries()).map((d) => [d.messageId, d]));
    expect(byId.get('msg-1')).toMatchObject({ state: 'IN_FLIGHT', attempts: 2, leaseUntil: LATER, wokenAt: NOW });
    expect(byId.get('msg-2')!.wokenAt ?? null).toBeNull();
    expect(byId.get('msg-3')!.wokenAt ?? null).toBeNull();
    expect(byId.get('msg-4')).toMatchObject({ state: 'PENDING', nextAttemptAt: NOW });
    expect(byId.get('msg-4')!.wokenAt ?? null).toBeNull();
  });

  it('does not mark a newer send that started between the read and the write', async () => {
    // A new claim lands right after the route listed the deliveries: the send it saw is over.
    class RacyStore extends MemoryStore {
      override async listDeliveries() {
        const listed = await super.listDeliveries();
        await this.updateDelivery('msg-1', { states: ['IN_FLIGHT'] }, (d) => ({ attempts: d.attempts + 1 }));
        return listed;
      }
    }
    const store = new RacyStore();
    const { app } = makeApp({ store, now: () => NOW });
    apps.push(app);
    await addDelivery(store, 1, { guest: 'ana@example.com', state: 'IN_FLIGHT', attempts: 1, leaseUntil: LATER });

    expect((await online(app, 'ana@example.com')).statusCode).toBe(204);

    const d = (await store.getDelivery('msg-1'))!;
    expect(d.attempts).toBe(2);
    expect(d.wokenAt ?? null).toBeNull();
  });

  it('an "I am online" call whose contact changed between the list and the write changes nothing', async () => {
    class RacyStore extends MemoryStore {
      override async listDeliveries() {
        const listed = await super.listDeliveries();
        return listed.map((delivery) => ({ ...delivery, guest: 'ana@example.com' }));
      }
    }
    const store = new RacyStore();
    const { app } = makeApp({ store, now: () => NOW });
    apps.push(app);
    await addDelivery(store, 1, { guest: 'new@example.com', nextAttemptAt: LATER });

    expect((await online(app, 'ana@example.com')).statusCode).toBe(204);
    expect(await store.getDelivery('msg-1')).toMatchObject({ guest: 'new@example.com', nextAttemptAt: LATER });
  });

  it('still counts when the open send fails between the read and the write: the retry is due now', async () => {
    // The route listed the delivery as IN_FLIGHT. Before its write, the send fails and the dispatcher
    // puts the delivery back to PENDING with a backoff.
    class RacyStore extends MemoryStore {
      override async listDeliveries() {
        const listed = await super.listDeliveries();
        await this.updateDelivery('msg-1', { states: ['IN_FLIGHT'] }, () => ({
          state: 'PENDING',
          leaseUntil: null,
          nextAttemptAt: LATER,
        }));
        return listed;
      }
    }
    const store = new RacyStore();
    const { app } = makeApp({ store, now: () => NOW });
    apps.push(app);
    await addDelivery(store, 1, { guest: 'ana@example.com', state: 'IN_FLIGHT', attempts: 1, leaseUntil: LATER });

    expect((await online(app, 'ana@example.com')).statusCode).toBe(204);

    const d = (await store.getDelivery('msg-1'))!;
    expect(d).toMatchObject({ state: 'PENDING', attempts: 1, nextAttemptAt: NOW });
    expect(d.wokenAt ?? null).toBeNull();
  });

  it('marks a send that started between the read and the write of a waiting delivery', async () => {
    // The route listed the delivery as PENDING with a backoff. Before its write, the dispatcher claims it.
    class RacyStore extends MemoryStore {
      override async listDeliveries() {
        const listed = await super.listDeliveries();
        await this.updateDelivery('msg-1', { states: ['PENDING'] }, (d) => ({
          state: 'IN_FLIGHT',
          attempts: d.attempts + 1,
          leaseUntil: LATER,
        }));
        return listed;
      }
    }
    const store = new RacyStore();
    const { app } = makeApp({ store, now: () => NOW });
    apps.push(app);
    await addDelivery(store, 1, { guest: 'ana@example.com', attempts: 1, nextAttemptAt: LATER });

    expect((await online(app, 'ana@example.com')).statusCode).toBe(204);

    expect(await store.getDelivery('msg-1')).toMatchObject({ state: 'IN_FLIGHT', attempts: 2, wokenAt: NOW });
  });

  it('writes nothing for deliveries that are already due, so a repeated call costs no store write', async () => {
    const { app, store } = await setup();
    await addDelivery(store, 1, { guest: 'ana@example.com', nextAttemptAt: NOW - 10 });
    await addDelivery(store, 2, { guest: 'ana@example.com', nextAttemptAt: LATER });
    const updated: string[] = [];
    const update = store.updateDelivery.bind(store);
    store.updateDelivery = (messageId, expect, patch) => {
      updated.push(messageId);
      return update(messageId, expect, patch);
    };

    expect((await online(app, 'ana@example.com')).statusCode).toBe(204);
    expect((await online(app, 'ana@example.com')).statusCode).toBe(204);

    // Only the delivery that was waiting, and only on the first call.
    expect(updated).toEqual(['msg-2']);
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

  it.each([
    ['the signature is missing', { signature: null }],
    [
      'the signature is made with another secret',
      { signature: signBody('not-the-secret', bodyFor('ana@example.com')) },
    ],
    [
      'the body was changed after signing',
      {
        body: JSON.stringify({ guest: 'ana@example.com', sentAt: '2027-01-01T00:00:00.000Z' }),
        signature: signBody(testConfig.webhookSecret, bodyFor('ana@example.com')),
      },
    ],
    // A real call of bob, replayed against ana's path.
    [
      'the signed guest is another guest',
      { body: bodyFor('bob@example.com'), signature: signBody(testConfig.webhookSecret, bodyFor('bob@example.com')) },
    ],
    ['the signed body is not JSON', { body: 'not json', signature: signBody(testConfig.webhookSecret, 'not json') }],
  ])('401 and nothing changes when %s', async (_name, options) => {
    const { app, store } = await setup();
    await addDelivery(store, 1, { guest: 'ana@example.com', nextAttemptAt: LATER });
    await addDelivery(store, 2, { guest: 'ana@example.com', state: 'IN_FLIGHT', attempts: 1, leaseUntil: LATER });
    const before = await store.listDeliveries();

    const res = await online(app, 'ana@example.com', options);

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'invalid_signature' });
    expect(await store.listDeliveries()).toEqual(before);
  });

  it('the raw-body parser stays inside this route: POST /bookings still parses JSON', async () => {
    const { app } = await setup();
    const res = await postBooking(app, { reservationId: 'R1', guest: 'ana@example.com' });
    expect(res.statusCode).toBe(202);
    const bad = await app.inject({
      method: 'POST',
      url: '/bookings',
      headers: { 'content-type': 'application/json' },
      payload: '{ not json',
    });
    expect(bad.statusCode).toBe(400);
  });
});
