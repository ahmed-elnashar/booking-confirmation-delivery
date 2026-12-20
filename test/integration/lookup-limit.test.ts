import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Store } from '../../src/types';
import { codes, makeApp, postBooking } from './helpers';

const start = Date.parse('2026-12-20T10:00:00.000Z');
const ALICE = '203.0.113.7';
const BOB = '198.51.100.9';

let server: FastifyInstance;
let store: Store;
let at = start;

/** An app with one booking (code k3y9z) and a clock the test moves by hand. */
async function setup(config: { lookupMissLimit?: number; lookupMissWindowMs?: number } = {}) {
  at = start;
  ({ app: server, store } = makeApp({
    generateCode: codes('k3y9z'),
    now: () => at,
    config: { lookupMissLimit: 3, lookupMissWindowMs: 60_000, ...config },
  }));
  await postBooking(server, { reservationId: 'R123', guest: 'ana@example.com' });
}

function lookup(code: string, remoteAddress = ALICE) {
  return server.inject({ method: 'GET', url: `/${code}`, remoteAddress });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await server.close();
});

describe('GET /:code, limit on failed lookups', () => {
  it('gives each miss its own status, then 429 with Retry-After, also for a code that exists', async () => {
    await setup();
    expect((await lookup('zzzzz')).statusCode).toBe(404);
    expect((await lookup('wwwww')).statusCode).toBe(404);
    at += 10_000;
    // The miss that reaches the limit still gets its own answer.
    expect((await lookup('yyyyy')).statusCode).toBe(404);

    const blocked = await lookup('k3y9z');
    expect(blocked.statusCode).toBe(429);
    // The window started at the first miss, 10 s ago.
    expect(blocked.headers['retry-after']).toBe('50');
    expect((await lookup('xxxxx')).statusCode).toBe(429);
  });

  it('never counts a badly formed code, such as the /favicon.ico a browser asks for', async () => {
    await setup();
    for (let i = 0; i < 20; i++) {
      expect((await lookup(i % 2 ? 'favicon.ico' : 'abc')).statusCode).toBe(400);
    }
    const code = (await store.getByReservation('R123'))!.confirmationCode;
    expect((await lookup(code)).statusCode).toBe(200);
  });

  it('does not block another address', async () => {
    await setup();
    for (const code of ['aaaaa', 'bbbbb', 'ccccc']) await lookup(code);
    expect((await lookup('k3y9z')).statusCode).toBe(429);
    expect((await lookup('k3y9z', BOB)).statusCode).toBe(200);
    expect((await lookup('zzzzz', BOB)).statusCode).toBe(404);
  });

  it('frees the address when the window is over', async () => {
    await setup();
    for (const code of ['aaaaa', 'bbbbb', 'ccccc']) await lookup(code);
    at += 59_999;
    const last = await lookup('k3y9z');
    expect(last.statusCode).toBe(429);
    expect(last.headers['retry-after']).toBe('1');
    at += 1;
    expect((await lookup('k3y9z')).statusCode).toBe(200);
    // A fresh window: the next misses count from zero again.
    expect((await lookup('zzzzz')).statusCode).toBe(404);
    expect((await lookup('zzzzz')).statusCode).toBe(404);
  });

  it('never counts a lookup that finds the booking', async () => {
    await setup();
    for (let i = 0; i < 50; i++) {
      const res = await lookup(i % 2 === 0 ? 'k3y9z' : 'K3Y9Z');
      expect(res.statusCode).toBe(200);
    }
    // Two misses after all those hits are still under the limit of 3.
    expect((await lookup('zzzzz')).statusCode).toBe(404);
    expect((await lookup('zzzzz')).statusCode).toBe(404);
    expect((await lookup('k3y9z')).statusCode).toBe(200);
  });

  it('with lookupMissLimit 0 lets 50 misses through as 404', async () => {
    await setup({ lookupMissLimit: 0 });
    for (let i = 0; i < 50; i++) {
      expect((await lookup('zzzzz')).statusCode).toBe(404);
    }
    expect((await lookup('k3y9z')).statusCode).toBe(200);
  });

  it('does not read the store on a 429', async () => {
    await setup();
    for (const code of ['aaaaa', 'bbbbb', 'ccccc']) await lookup(code);
    const getByCode = vi.spyOn(store, 'getByCode');
    const getDelivery = vi.spyOn(store, 'getDeliveryByReservation');
    expect((await lookup('k3y9z')).statusCode).toBe(429);
    expect(getByCode).not.toHaveBeenCalled();
    expect(getDelivery).not.toHaveBeenCalled();
  });

  it('answers 429 with exactly error and message, and never the code asked for', async () => {
    await setup();
    for (const code of ['aaaaa', 'bbbbb', 'ccccc']) await lookup(code);
    for (const code of ['k3y9z', 'K3Y9Z', 'q7w8e']) {
      const res = await lookup(code);
      expect(res.statusCode).toBe(429);
      expect(res.json()).toStrictEqual({ error: 'too_many_requests', message: expect.any(String) });
      expect(res.body.toLowerCase()).not.toContain(code.toLowerCase());
      expect(JSON.stringify(res.headers).toLowerCase()).not.toContain(code.toLowerCase());
    }
  });

  it('uses the default limit of 10 when the config does not change it', async () => {
    ({ app: server, store } = makeApp());
    for (let i = 0; i < 10; i++) {
      expect((await lookup('zzzzz')).statusCode).toBe(404);
    }
    expect((await lookup('zzzzz')).statusCode).toBe(429);
  });
});
