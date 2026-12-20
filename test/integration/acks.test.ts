import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeAckToken } from '../../src/shared/signing';
import { MemoryStore } from '../../src/store/memory-store';
import { addDelivery } from '../unit/delivery-fixtures';
import { makeApp, testConfig } from './helpers';

const NOW = Date.parse('2026-12-20T17:00:05.000Z');
const token = (messageId: string) => makeAckToken(testConfig.ackSecret, messageId);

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
});
