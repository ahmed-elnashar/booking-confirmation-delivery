import { describe, expect, it } from 'vitest';
import { opsTokenMatches } from '../../src/ops/deliveries';
import { MemoryStore } from '../../src/store/memory-store';
import type { Delivery, DeliveryAttempt, Store } from '../../src/types';
import { addDelivery } from '../unit/delivery-fixtures';
import { makeApp } from './helpers';

const TOKEN = 'ops-secret-token';
const NOW = Date.parse('2026-12-20T10:01:00.500Z');
const LEASE_MS = 3000;

const LIST_KEYS = [
  'ageSeconds',
  'attempts',
  'createdAt',
  'guest',
  'lastAttempt',
  'messageId',
  'nextAttemptAt',
  'reservationId',
  'stuck',
  'state',
].sort();

function opsApp(options: { store?: Store; now?: () => number; token?: string } = {}) {
  return makeApp({
    store: options.store,
    now: options.now ?? (() => NOW),
    config: { opsToken: options.token ?? TOKEN },
  });
}

// The token null sends no header. Not undefined: that would pick the default and send the right token.
function list(app: ReturnType<typeof makeApp>['app'], query = '', token: string | null = TOKEN) {
  return app.inject({
    method: 'GET',
    url: `/ops/deliveries${query}`,
    headers: token === null ? {} : { 'x-ops-token': token },
  });
}

function resend(app: ReturnType<typeof makeApp>['app'], messageId: string, token: string | null = TOKEN) {
  return app.inject({
    method: 'POST',
    url: `/ops/deliveries/${encodeURIComponent(messageId)}/resend`,
    headers: token === null ? {} : { 'x-ops-token': token },
  });
}

/** A store that fails the test if any method is called. */
function trapStore(): Store {
  return new Proxy({} as Store, {
    get(_target, name) {
      return () => {
        throw new Error(`store.${String(name)} must not be called`);
      };
    },
  });
}

function attempt(n: number, overrides: Partial<DeliveryAttempt> = {}): DeliveryAttempt {
  return {
    attempt: n,
    sentAt: `2026-12-20T10:00:0${n}.000Z`,
    outcome: 'rejected',
    httpStatus: 503,
    latencyMs: 12,
    error: null,
    ...overrides,
  };
}

describe('ops token', () => {
  it('answers 503 ops_disabled on both routes when OPS_TOKEN is not set', async () => {
    const { app } = opsApp({ store: trapStore(), token: '' });
    for (const response of [await list(app, '', 'anything'), await resend(app, 'msg-1', 'anything')]) {
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: 'ops_disabled', message: expect.any(String) });
    }
    // An empty header must not match an empty token.
    expect((await list(app, '', '')).statusCode).toBe(503);
  });

  it('answers 401 for a missing, wrong or other-length token, without reading the store', async () => {
    const { app } = opsApp({ store: trapStore() });
    const tokens = [null, '', 'ops-secret-tokem', 'x', `${TOKEN}-and-more`, TOKEN.toUpperCase()];
    for (const token of tokens) {
      for (const response of [await list(app, '', token), await resend(app, 'msg-1', token)]) {
        expect(response.statusCode, `token ${JSON.stringify(token)}`).toBe(401);
        expect(response.json()).toEqual({ error: 'invalid_ops_token', message: expect.any(String) });
        expect(response.body).not.toContain(TOKEN);
      }
    }
    // Control: with the right token the trap does go off, so the 401s above really skipped the store.
    expect((await list(app)).statusCode).toBe(500);
  });

  it('answers 401 for a resend with a JSON body and no token, before the body is parsed', async () => {
    const { app } = opsApp({ store: trapStore() });
    const response = await app.inject({
      method: 'POST',
      url: '/ops/deliveries/msg-1/resend',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(response.statusCode).toBe(401);
  });

  it('opsTokenMatches compares exactly and never throws on another length', () => {
    expect(opsTokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(opsTokenMatches(TOKEN, 'short')).toBe(false);
    expect(opsTokenMatches(TOKEN, `${TOKEN}x`)).toBe(false);
    expect(opsTokenMatches(TOKEN, undefined)).toBe(false);
    expect(opsTokenMatches('', '')).toBe(false);
  });
});

describe('GET /health and GET /metrics stay open', () => {
  for (const token of ['', TOKEN]) {
    it(`answer without a header when OPS_TOKEN is ${token === '' ? 'not set' : 'set'}`, async () => {
      const { app } = opsApp({ token });
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({ status: 'ok' });
      const metrics = await app.inject({ method: 'GET', url: '/metrics' });
      expect(metrics.statusCode).toBe(200);
      expect(metrics.json()).toMatchObject({ pending: 0, inFlight: 0 });
    });
  }
});

describe('GET /ops/deliveries', () => {
  it('is an empty list on an empty store', async () => {
    const { app } = opsApp();
    const response = await list(app);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ deliveries: [] });
  });

  async function mixedStore() {
    const store = new MemoryStore();
    // Inserted out of age order, so the test sees the sort and not the insertion order.
    const inFlight = await addDelivery(store, 1, {
      guest: 'bob@example.com',
      state: 'IN_FLIGHT',
      attempts: 2,
      nextAttemptAt: NOW - 500,
      leaseUntil: NOW + 2000,
      createdAt: '2026-12-20T10:00:30.000Z',
      history: [attempt(1)],
    });
    const delivered = await addDelivery(store, 2, {
      guest: 'carla@example.com',
      state: 'DELIVERED',
      attempts: 12,
      stuck: true,
      createdAt: '2026-12-20T09:00:00.000Z',
      deliveredAt: '2026-12-20T09:05:00.000Z',
      history: [attempt(1, { outcome: 'accepted', httpStatus: 200 })],
    });
    const stuck = await addDelivery(store, 3, {
      guest: 'ana@example.com',
      state: 'PENDING',
      attempts: 11,
      stuck: true,
      nextAttemptAt: NOW + 7000,
      createdAt: '2026-12-20T10:00:00.000Z',
      history: [attempt(1), attempt(2, { outcome: 'network_error', httpStatus: null, error: 'ECONNREFUSED' })],
    });
    const fresh = await addDelivery(store, 4, {
      guest: 'dan-phone-5551234',
      state: 'PENDING',
      attempts: 0,
      nextAttemptAt: NOW,
      createdAt: '2026-12-20T10:01:00.000Z',
    });
    // Made "in the future" (the clock moved back): its age is 0, not negative.
    const future = await addDelivery(store, 5, {
      guest: 'eve@example.com',
      state: 'PENDING',
      createdAt: '2026-12-20T10:05:00.000Z',
      nextAttemptAt: NOW,
    });
    return { store, inFlight, delivered, stuck, fresh, future };
  }

  it('lists the open deliveries oldest first, masked, with exactly the documented keys', async () => {
    const { store, inFlight, delivered, stuck, fresh, future } = await mixedStore();
    const { app } = opsApp({ store });
    const response = await list(app);
    expect(response.statusCode).toBe(200);
    const { deliveries } = response.json() as { deliveries: Record<string, unknown>[] };

    expect(deliveries.map((d) => d.messageId)).toEqual([
      stuck.messageId,
      inFlight.messageId,
      fresh.messageId,
      future.messageId,
    ]);
    for (const item of deliveries) expect(Object.keys(item).sort()).toEqual(LIST_KEYS);

    expect(deliveries[0]).toEqual({
      messageId: stuck.messageId,
      reservationId: stuck.reservationId,
      guest: 'a***@example.com',
      state: 'PENDING',
      attempts: 11,
      stuck: true,
      createdAt: '2026-12-20T10:00:00.000Z',
      ageSeconds: 60,
      nextAttemptAt: new Date(NOW + 7000).toISOString(),
      // The last history entry, without latencyMs.
      lastAttempt: {
        attempt: 2,
        sentAt: '2026-12-20T10:00:02.000Z',
        outcome: 'network_error',
        httpStatus: null,
        error: 'ECONNREFUSED',
      },
    });
    expect(deliveries[1]).toMatchObject({
      guest: 'b***@example.com',
      state: 'IN_FLIGHT',
      ageSeconds: 30,
      nextAttemptAt: null,
      lastAttempt: { attempt: 1, outcome: 'rejected', httpStatus: 503, error: null },
    });
    expect(deliveries[2]).toMatchObject({
      guest: 'd***',
      ageSeconds: 0,
      nextAttemptAt: new Date(NOW).toISOString(),
      lastAttempt: null,
    });
    expect(deliveries[3]).toMatchObject({ ageSeconds: 0 });

    expect(response.body).not.toContain('confirmationCode');
    for (const d of [inFlight, delivered, stuck, fresh, future]) {
      expect(response.body).not.toContain(d.confirmationCode);
      expect(response.body).not.toContain(d.guest);
    }
    expect(response.body).not.toContain(delivered.messageId);
  });

  it('keeps only the stuck ones with ?stuck=true and ignores any other value', async () => {
    const { store, stuck } = await mixedStore();
    const { app } = opsApp({ store });

    const filtered = (await list(app, '?stuck=true')).json() as { deliveries: { messageId: string }[] };
    // The delivered one is flagged stuck too, but it is not open.
    expect(filtered.deliveries.map((d) => d.messageId)).toEqual([stuck.messageId]);

    for (const query of ['?stuck=false', '?stuck=1', '?stuck=TRUE', '?stuck=', '?stuck=true&stuck=true', '?other=1']) {
      const response = await list(app, query);
      expect(response.statusCode).toBe(200);
      expect((response.json() as { deliveries: unknown[] }).deliveries).toHaveLength(4);
    }
  });
});

describe('POST /ops/deliveries/:messageId/resend', () => {
  /** The fields a resend must never touch. */
  function untouched(d: Delivery) {
    return {
      messageId: d.messageId,
      confirmationCode: d.confirmationCode,
      attempts: d.attempts,
      stuck: d.stuck,
      history: d.history,
    };
  }

  it('makes a PENDING delivery due now, and only changes nextAttemptAt', async () => {
    const store = new MemoryStore();
    const before = await addDelivery(store, 1, {
      state: 'PENDING',
      attempts: 11,
      stuck: true,
      nextAttemptAt: NOW + 20_000,
      history: [attempt(1)],
    });
    expect(await store.claimDue(NOW, 10, LEASE_MS)).toEqual([]);

    const { app } = opsApp({ store });
    const response = await resend(app, before.messageId);
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ messageId: before.messageId, state: 'PENDING', resent: true });
    expect(response.body).not.toContain(before.confirmationCode);

    const after = await store.getDelivery(before.messageId);
    expect(after).toEqual({ ...before, nextAttemptAt: NOW });
    expect(untouched(after!)).toEqual(untouched(before));

    const claimed = await store.claimDue(NOW, 10, LEASE_MS);
    expect(claimed.map((d) => d.messageId)).toEqual([before.messageId]);
  });

  it('is safe to call twice: 202 both times and one due delivery', async () => {
    const store = new MemoryStore();
    const before = await addDelivery(store, 1, { attempts: 3, nextAttemptAt: NOW + 20_000 });
    const { app } = opsApp({ store });

    for (let i = 0; i < 2; i++) {
      const response = await resend(app, before.messageId);
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({ messageId: before.messageId, state: 'PENDING', resent: true });
    }
    expect(untouched((await store.getDelivery(before.messageId))!)).toEqual(untouched(before));
    expect(await store.claimDue(NOW, 10, LEASE_MS)).toHaveLength(1);
    expect(await store.listDeliveries()).toHaveLength(1);
  });

  it('answers 202 resent false for IN_FLIGHT and changes nothing', async () => {
    const store = new MemoryStore();
    const before = await addDelivery(store, 1, {
      state: 'IN_FLIGHT',
      attempts: 1,
      nextAttemptAt: NOW - 100,
      leaseUntil: NOW + 2000,
    });
    const { app } = opsApp({ store });
    const response = await resend(app, before.messageId);
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ messageId: before.messageId, state: 'IN_FLIGHT', resent: false });
    expect(await store.getDelivery(before.messageId)).toEqual(before);
  });

  it('answers 409 for DELIVERED and changes nothing', async () => {
    const store = new MemoryStore();
    const before = await addDelivery(store, 1, {
      state: 'DELIVERED',
      attempts: 1,
      deliveredAt: '2026-12-20T10:00:05.000Z',
      nextAttemptAt: NOW + 20_000,
    });
    const { app } = opsApp({ store });
    const response = await resend(app, before.messageId);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'already_delivered', message: expect.any(String) });
    expect(await store.getDelivery(before.messageId)).toEqual(before);
  });

  it('answers 404 for an unknown messageId', async () => {
    const { app } = opsApp();
    const response = await resend(app, 'no-such-message');
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found', message: expect.any(String) });
  });

  /**
   * A MemoryStore that runs `before` right before the resend's compare-and-set and `after` right after
   * it, like a dispatcher racing the resend.
   */
  class RacingStore extends MemoryStore {
    races = 0;
    constructor(
      private readonly before: (store: MemoryStore) => Promise<void>,
      private readonly after: (store: MemoryStore) => Promise<void> = async () => {},
    ) {
      super();
    }
    override async updateDelivery(...args: Parameters<MemoryStore['updateDelivery']>) {
      this.races += 1;
      await this.before(this);
      const result = await super.updateDelivery(...args);
      await this.after(this);
      return result;
    }
  }

  it('answers by the new state when the delivery is claimed between the read and the write', async () => {
    const store = new RacingStore(async (s) => {
      await s.claimDue(NOW, 10, LEASE_MS);
    });
    const before = await addDelivery(store, 1, { attempts: 4, nextAttemptAt: NOW - 1 });
    const { app } = opsApp({ store });
    const response = await resend(app, before.messageId);
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ messageId: before.messageId, state: 'IN_FLIGHT', resent: false });
    // Only the claim changed it.
    expect(await store.getDelivery(before.messageId)).toMatchObject({ state: 'IN_FLIGHT', attempts: 5 });
  });

  it('answers 409 when the delivery is acked between the read and the write', async () => {
    const store = new RacingStore(async (s) => {
      await MemoryStore.prototype.updateDelivery.call(s, 'msg-1', { states: ['PENDING', 'IN_FLIGHT'] }, () => ({
        state: 'DELIVERED',
        deliveredAt: new Date(NOW).toISOString(),
      }));
    });
    await addDelivery(store, 1, { nextAttemptAt: NOW + 20_000 });
    const { app } = opsApp({ store });
    const response = await resend(app, 'msg-1');
    expect(response.statusCode).toBe(409);
    expect(await store.getDelivery('msg-1')).toMatchObject({ state: 'DELIVERED', nextAttemptAt: NOW + 20_000 });
  });

  it('gives up after a few lost races with 202 resent false and the state it saw', async () => {
    // Every compare-and-set loses: claimed just before it, and failed back to PENDING just after it.
    const store = new RacingStore(
      async (s) => {
        await s.claimDue(NOW + 60_000, 10, LEASE_MS);
      },
      async (s) => {
        await MemoryStore.prototype.updateDelivery.call(s, 'msg-1', { states: ['IN_FLIGHT'] }, (d) => ({
          state: 'PENDING',
          leaseUntil: null,
          nextAttemptAt: d.nextAttemptAt + 1000,
        }));
      },
    );
    await addDelivery(store, 1, { nextAttemptAt: NOW + 20_000 });
    const { app } = opsApp({ store });
    const response = await resend(app, 'msg-1');
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ messageId: 'msg-1', state: 'PENDING', resent: false });
    expect(store.races).toBe(3);
    // Three racing sends happened, the resend itself wrote nothing.
    expect(await store.getDelivery('msg-1')).toMatchObject({ attempts: 3, nextAttemptAt: NOW + 23_000 });
  });
});
