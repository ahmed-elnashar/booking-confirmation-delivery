import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeAckToken } from '../../src/shared/signing';
import { MemoryStore } from '../../src/store/memory-store';
import { buildServer } from '../../src/server';
import { addDelivery } from '../unit/delivery-fixtures';
import { makeApp, testConfig } from './helpers';

const NOW = Date.parse('2026-12-20T17:00:05.000Z');
const token = (messageId: string) => makeAckToken(testConfig.ackSecret, messageId);
const numbered = (messageId: string, attempt: number) => makeAckToken(testConfig.ackSecret, messageId, attempt);

const apps: FastifyInstance[] = [];
async function setup() {
  const store = new MemoryStore();
  const { app } = makeApp({ store, now: () => NOW });
  apps.push(app);
  return { app, store };
}
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  vi.restoreAllMocks();
});

const postAck = (app: FastifyInstance, payload: unknown) =>
  app.inject({ method: 'POST', url: '/acks', payload: payload as object });

describe('POST /acks', () => {
  it.each(['PENDING', 'IN_FLIGHT'] as const)(
    'a right token on a %s delivery gives 204 and DELIVERED',
    async (state) => {
      const { app, store } = await setup();
      await addDelivery(store, 1, { state, attempts: 4, stuck: true, leaseUntil: state === 'IN_FLIGHT' ? NOW : null });

      const res = await postAck(app, { messageId: 'msg-1', ackToken: token('msg-1') });

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
      expect(await store.getDelivery('msg-1')).toMatchObject({
        state: 'DELIVERED',
        deliveredAt: new Date(NOW).toISOString(),
        leaseUntil: null,
        stuck: false,
        attempts: 4,
      });
    },
  );

  it('a repeat ack on a DELIVERED delivery gives 204 and changes nothing', async () => {
    const { app, store } = await setup();
    await addDelivery(store, 1, { state: 'DELIVERED', deliveredAt: '2026-12-20T16:00:00.000Z', attempts: 2 });
    const before = await store.getDelivery('msg-1');

    const res = await postAck(app, { messageId: 'msg-1', ackToken: token('msg-1') });

    expect(res.statusCode).toBe(204);
    expect(await store.getDelivery('msg-1')).toEqual(before);
  });

  it.each([
    ['a wrong token', { messageId: 'msg-1', ackToken: 'f'.repeat(64) }],
    ['the token of another message', { messageId: 'msg-1', ackToken: makeAckToken(testConfig.ackSecret, 'msg-2') }],
    ['a token made with another secret', { messageId: 'msg-1', ackToken: makeAckToken('other', 'msg-1') }],
    ['a missing token', { messageId: 'msg-1' }],
    ['an empty token', { messageId: 'msg-1', ackToken: '' }],
  ])('%s gives 401 before any store call and does not deliver', async (_name, body) => {
    const { app, store } = await setup();
    await addDelivery(store, 1, { state: 'IN_FLIGHT', attempts: 1, leaseUntil: NOW });
    const getDelivery = vi.spyOn(store, 'getDelivery');
    const updateDelivery = vi.spyOn(store, 'updateDelivery');

    const res = await postAck(app, body);

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'invalid_ack_token' });
    expect(getDelivery).not.toHaveBeenCalled();
    expect(updateDelivery).not.toHaveBeenCalled();
    expect((await store.getDelivery('msg-1'))!.state).toBe('IN_FLIGHT');
  });

  it('a right token for an unknown message gives 404', async () => {
    const { app } = await setup();
    const res = await postAck(app, { messageId: 'nope', ackToken: token('nope') });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found' });
  });

  it.each([
    ['missing messageId', { ackToken: 'x' }],
    ['empty messageId', { messageId: '', ackToken: 'x' }],
    ['messageId not a string', { messageId: 7, ackToken: 'x' }],
    ['ackToken not a string', { messageId: 'msg-1', ackToken: 7 }],
    ['body is an array', [1]],
  ])('%s gives 400 invalid_request', async (_name, body) => {
    const { app, store } = await setup();
    const res = await postAck(app, body);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'invalid_request' });
    expect(await store.listDeliveries()).toEqual([]);
  });

  it('malformed JSON gives 400 invalid_request', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/acks',
      headers: { 'content-type': 'application/json' },
      payload: '{"messageId":',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('20 concurrent acks for one message: all 204, delivered once, deliveredAt set once', async () => {
    const store = new MemoryStore({ latencyMs: 3 });
    let clock = NOW;
    const { app } = makeApp({ store, now: () => clock++ });
    apps.push(app);
    await addDelivery(store, 1, { state: 'IN_FLIGHT', attempts: 1, leaseUntil: NOW });
    const updateDelivery = vi.spyOn(store, 'updateDelivery');

    const responses = await Promise.all(
      Array.from({ length: 20 }, () => postAck(app, { messageId: 'msg-1', ackToken: token('msg-1') })),
    );

    expect(responses.map((r) => r.statusCode)).toEqual(Array(20).fill(204));
    const results = await Promise.all(updateDelivery.mock.results.map((r) => r.value));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect((await store.getDelivery('msg-1'))!.state).toBe('DELIVERED');
  });

  it("a contact change between the ack route's read and its write: the ack is ignored, not delivered", async () => {
    class RacyStore extends MemoryStore {
      override async getDelivery(messageId: string) {
        const delivery = await super.getDelivery(messageId);
        if (!delivery) return null;
        const copy = { ...delivery };
        delete copy.sendsToOldContacts;
        return copy;
      }
    }
    const store = new RacyStore();
    const { app } = makeApp({ store, now: () => NOW });
    apps.push(app);
    await addDelivery(store, 1, { sendsToOldContacts: 1, attempts: 1 });

    expect((await postAck(app, { messageId: 'msg-1', ackToken: numbered('msg-1', 1) })).statusCode).toBe(204);
    const actual = await MemoryStore.prototype.getDelivery.call(store, 'msg-1');
    expect(actual).toMatchObject({ state: 'PENDING', ignoredAcks: 1 });
  });

  it('acks for sends to an old contact, numbered or in the old format: 204, not delivered, each one counted', async () => {
    const { app, store } = await setup();
    await addDelivery(store, 1, { sendsToOldContacts: 2, attempts: 3 });
    for (const ackToken of [numbered('msg-1', 1), numbered('msg-1', 2), token('msg-1')]) {
      expect((await postAck(app, { messageId: 'msg-1', ackToken })).statusCode).toBe(204);
    }
    expect(await store.getDelivery('msg-1')).toMatchObject({ state: 'PENDING', ignoredAcks: 3 });
  });

  it('an ack for a send to the new contact delivers', async () => {
    const { app, store } = await setup();
    await addDelivery(store, 1, { sendsToOldContacts: 2, attempts: 3 });
    expect((await postAck(app, { messageId: 'msg-1', ackToken: numbered('msg-1', 3) })).statusCode).toBe(204);
    expect(await store.getDelivery('msg-1')).toMatchObject({ state: 'DELIVERED' });
  });

  it('a delivery whose contact never changed accepts an old-format token and any numbered token', async () => {
    for (const ackToken of [token('msg-1'), numbered('msg-1', 8)]) {
      const { app, store } = await setup();
      await addDelivery(store, 1, { attempts: 8 });
      expect((await postAck(app, { messageId: 'msg-1', ackToken })).statusCode).toBe(204);
      expect((await store.getDelivery('msg-1'))!.state).toBe('DELIVERED');
    }
  });

  it('ignoredAcks stops at 100: the next ack from the old contact is answered 204 and logged, and the store is not written', async () => {
    const store = new MemoryStore();
    const lines: string[] = [];
    const app = buildServer({
      config: testConfig,
      store,
      now: () => NOW,
      logger: true,
      logWrite: (line) => lines.push(line),
    });
    apps.push(app);
    await addDelivery(store, 1, { sendsToOldContacts: 2, ignoredAcks: 100 });
    const updateDelivery = vi.spyOn(store, 'updateDelivery');
    const res = await postAck(app, { messageId: 'msg-1', ackToken: numbered('msg-1', 1) });
    expect(res.statusCode).toBe(204);
    expect(updateDelivery).not.toHaveBeenCalled();
    expect((await store.getDelivery('msg-1'))!.ignoredAcks).toBe(100);
    const ignoredLines = lines.filter((line) => line.includes('"msg":"ack from an old contact ignored"'));
    expect(ignoredLines).toHaveLength(1);
    expect(ignoredLines[0]).not.toContain('ana@example.com');
  });

  const LATE_OLD_ACK = '"msg":"ack for a send before the last contact change, after the delivery was complete"';

  it('an ack for an old send that lands after DELIVERED: 204, one log line with no contact, nothing written or counted', async () => {
    const store = new MemoryStore();
    const lines: string[] = [];
    const app = buildServer({
      config: testConfig,
      store,
      now: () => NOW,
      logger: true,
      logWrite: (line) => lines.push(line),
    });
    apps.push(app);
    await addDelivery(store, 1, {
      state: 'DELIVERED',
      sendsToOldContacts: 2,
      attempts: 3,
      deliveredAt: '2026-12-20T17:00:04.000Z',
    });
    const before = await store.getDelivery('msg-1');
    const getDelivery = vi.spyOn(store, 'getDelivery');

    // Send 2 went to an old contact. Send 3 went to the contact that completed the delivery.
    expect((await postAck(app, { messageId: 'msg-1', ackToken: numbered('msg-1', 2) })).statusCode).toBe(204);
    expect((await postAck(app, { messageId: 'msg-1', ackToken: numbered('msg-1', 3) })).statusCode).toBe(204);

    // One read per ack: the first read already said DELIVERED, so there is no second one.
    expect(getDelivery).toHaveBeenCalledTimes(2);
    expect(await store.getDelivery('msg-1')).toEqual(before);
    expect(before).not.toHaveProperty('ignoredAcks');
    const late = lines.filter((line) => line.includes(LATE_OLD_ACK));
    expect(late).toHaveLength(1);
    expect(JSON.parse(late[0]!)).toMatchObject({
      reservationId: 'R1',
      messageId: 'msg-1',
      attempt: 2,
      sendsToOldContacts: 2,
    });
    expect(late[0]).not.toContain('ana@example.com');
    expect(lines.some((line) => line.includes('"msg":"ack from an old contact ignored"'))).toBe(false);
  });

  it("the same when the delivery is completed between the ack route's read and its write: the route reads again and logs", async () => {
    // The first read is from before the contact change and before the new contact's ack.
    class StaleFirstRead extends MemoryStore {
      private reads = 0;
      override async getDelivery(messageId: string) {
        const delivery = await super.getDelivery(messageId);
        if (!delivery || ++this.reads > 1) return delivery;
        const stale = { ...delivery, state: 'IN_FLIGHT' as const, deliveredAt: null };
        delete stale.sendsToOldContacts;
        return stale;
      }
    }
    const store = new StaleFirstRead();
    const lines: string[] = [];
    const app = buildServer({
      config: testConfig,
      store,
      now: () => NOW,
      logger: true,
      logWrite: (line) => lines.push(line),
    });
    apps.push(app);
    await addDelivery(store, 1, {
      state: 'DELIVERED',
      sendsToOldContacts: 1,
      attempts: 2,
      deliveredAt: '2026-12-20T17:00:04.000Z',
    });

    expect((await postAck(app, { messageId: 'msg-1', ackToken: numbered('msg-1', 1) })).statusCode).toBe(204);

    const late = lines.filter((line) => line.includes(LATE_OLD_ACK));
    expect(late).toHaveLength(1);
    expect(JSON.parse(late[0]!)).toMatchObject({ attempt: 1, sendsToOldContacts: 1 });
    const actual = await MemoryStore.prototype.getDelivery.call(store, 'msg-1');
    expect(actual).toMatchObject({ state: 'DELIVERED' });
    expect(actual).not.toHaveProperty('ignoredAcks');
  });

  it('an old ack and a new ack at the same moment: delivered once, the old one counted or not, never an error', async () => {
    const { app, store } = await setup();
    await addDelivery(store, 1, { sendsToOldContacts: 1, attempts: 2 });
    const responses = await Promise.all([
      postAck(app, { messageId: 'msg-1', ackToken: numbered('msg-1', 1) }),
      postAck(app, { messageId: 'msg-1', ackToken: numbered('msg-1', 2) }),
    ]);
    expect(responses.map((r) => r.statusCode)).toEqual([204, 204]);
    expect(await store.getDelivery('msg-1')).toMatchObject({ state: 'DELIVERED' });
  });
});
