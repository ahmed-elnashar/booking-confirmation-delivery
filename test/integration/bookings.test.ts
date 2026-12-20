import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileStore } from '../../src/store/file-store';
import { MemoryStore } from '../../src/store/memory-store';
import type { Store } from '../../src/types';
import { codes, makeApp, postBooking } from './helpers';

const apps: FastifyInstance[] = [];
function app(options: Parameters<typeof makeApp>[0] = {}) {
  const made = makeApp(options);
  apps.push(made.app);
  return made;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe('POST /bookings', () => {
  it('creates a booking: 202, pending_delivery, a link to the timeline, and a PENDING delivery', async () => {
    const now = Date.parse('2026-12-20T10:00:00.000Z');
    const { app: server, store } = app({ generateCode: codes('k3y9z'), now: () => now });
    const res = await postBooking(server, { reservationId: 'R123', guest: '  ana@example.com  ' });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({
      reservationId: 'R123',
      status: 'pending_delivery',
      links: { delivery: '/bookings/R123/delivery' },
    });
    expect(await store.getByReservation('R123')).toEqual({
      reservationId: 'R123',
      guest: 'ana@example.com',
      confirmationCode: 'k3y9z',
      createdAt: '2026-12-20T10:00:00.000Z',
    });
    const delivery = await store.getDeliveryByReservation('R123');
    expect(delivery).toMatchObject({
      reservationId: 'R123',
      guest: 'ana@example.com',
      confirmationCode: 'k3y9z',
      state: 'PENDING',
      attempts: 0,
      nextAttemptAt: now,
      leaseUntil: null,
      stuck: false,
      createdAt: '2026-12-20T10:00:00.000Z',
      deliveredAt: null,
      history: [],
    });
    expect(delivery?.messageId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('the POST response never contains the code (202, 200 and 409)', async () => {
    // A fixed code that cannot appear by chance in words like "pending_delivery".
    const { app: server, store } = app({ generateCode: codes('zq7x9') });
    const created = await postBooking(server, { reservationId: 'R1', guest: 'ana@example.com' });
    const code = (await store.getByReservation('R1'))?.confirmationCode;
    expect(code).toBe('zq7x9');

    const repeat = await postBooking(server, { reservationId: 'R1', guest: 'ana@example.com' });
    const conflict = await postBooking(server, { reservationId: 'R1', guest: 'bob@example.com' });
    for (const res of [created, repeat, conflict]) {
      expect(res.body).not.toContain(code);
      expect(JSON.stringify(res.headers)).not.toContain(code);
    }
  });

  it('a repeat with the same guest gives 200 pending_delivery, then delivered once the delivery is DELIVERED', async () => {
    const { app: server, store } = app();
    await postBooking(server, { reservationId: 'R1', guest: 'ana@example.com' });

    const repeat = await postBooking(server, { reservationId: 'R1', guest: 'ana@example.com ' });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json()).toEqual({
      reservationId: 'R1',
      status: 'pending_delivery',
      links: { delivery: '/bookings/R1/delivery' },
    });

    const delivery = await store.getDeliveryByReservation('R1');
    await store.updateDelivery(delivery!.messageId, { states: ['PENDING'] }, () => ({
      state: 'DELIVERED',
      deliveredAt: 'now',
    }));
    const afterDelivery = await postBooking(server, { reservationId: 'R1', guest: 'ana@example.com' });
    expect(afterDelivery.statusCode).toBe(200);
    expect(afterDelivery.json().status).toBe('delivered');
    expect(await store.listDeliveries()).toHaveLength(1);
  });

  it('same reservationId with a different guest gives 409 and changes nothing', async () => {
    const { app: server, store } = app();
    await postBooking(server, { reservationId: 'R1', guest: 'ana@example.com' });
    const before = await store.getByReservation('R1');

    const res = await postBooking(server, { reservationId: 'R1', guest: 'bob@example.com' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'reservation_conflict', message: expect.any(String) });
    expect(await store.getByReservation('R1')).toEqual(before);
    expect(await store.listDeliveries()).toHaveLength(1);
  });

  it.each([
    ['an email', 'ana@example.com', ' Ana@Example.COM '],
    ['a name', 'Ana Silva', ' ana silva '],
  ])(
    'the guest matches ignoring case and outer spaces (%s): a repeat gives 200, not 409',
    async (_kind, first, again) => {
      const { app: server, store } = app();
      await postBooking(server, { reservationId: 'R1', guest: first });

      const res = await postBooking(server, { reservationId: 'R1', guest: again });
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe('pending_delivery');
      // The booking keeps the contact it was made with.
      expect((await store.getByReservation('R1'))?.guest).toBe(first);
      expect(await store.listDeliveries()).toHaveLength(1);
    },
  );

  it('collision retry: a taken code is replaced by a free one, the first booking is unchanged', async () => {
    const generate = vi.fn(codes('aaaaa', 'aaaaa', 'bbbbb'));
    const { app: server, store } = app({ generateCode: generate });
    await postBooking(server, { reservationId: 'R1', guest: 'ana@example.com' });
    const firstBefore = await store.getByReservation('R1');
    const firstDelivery = await store.getDeliveryByReservation('R1');

    const res = await postBooking(server, { reservationId: 'R2', guest: 'bob@example.com' });
    expect(res.statusCode).toBe(202);
    expect(generate).toHaveBeenCalledTimes(3);
    expect((await store.getByReservation('R2'))?.confirmationCode).toBe('bbbbb');
    expect((await store.getDeliveryByReservation('R2'))?.confirmationCode).toBe('bbbbb');
    expect(await store.getByReservation('R1')).toEqual(firstBefore);
    expect(await store.getDeliveryByReservation('R1')).toEqual(firstDelivery);
    expect(await store.getByCode('aaaaa')).toEqual(firstBefore);
  });

  it('ten code_taken in a row gives 503 and writes nothing', async () => {
    const generate = vi.fn(() => 'aaaaa');
    const { app: server, store } = app({ generateCode: generate });
    await postBooking(server, { reservationId: 'R1', guest: 'ana@example.com' });
    generate.mockClear();

    const res = await postBooking(server, { reservationId: 'R2', guest: 'bob@example.com' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'code_generation_failed', message: expect.any(String) });
    expect(generate).toHaveBeenCalledTimes(10);
    expect(await store.getByReservation('R2')).toBeNull();
    expect(await store.listDeliveries()).toHaveLength(1);
  });

  it('1,000 bookings (MemoryStore) give 1,000 unique codes and GET /:code finds each reservation', async () => {
    const { app: server, store } = app();
    const total = 1000;
    for (let i = 0; i < total; i += 50) {
      const batch = Array.from({ length: 50 }, (_, j) =>
        postBooking(server, { reservationId: `R${i + j}`, guest: `g${i + j}@example.com` }),
      );
      for (const res of await Promise.all(batch)) expect(res.statusCode).toBe(202);
    }

    const deliveries = await store.listDeliveries();
    expect(deliveries).toHaveLength(total);
    const codeByReservation = new Map(deliveries.map((d) => [d.reservationId, d.confirmationCode]));
    expect(new Set(codeByReservation.values()).size).toBe(total);

    for (const [reservationId, code] of codeByReservation) {
      const res = await server.inject({ method: 'GET', url: `/${code}` });
      expect(res.statusCode).toBe(200);
      expect(res.json().reservationId).toBe(reservationId);
    }
  });

  describe.each<[string, () => Promise<{ store: Store; cleanup: () => Promise<void> }>]>([
    ['MemoryStore', async () => ({ store: new MemoryStore({ latencyMs: 5 }), cleanup: async () => {} })],
    [
      'FileStore',
      async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'bcd-race-'));
        const store = await FileStore.open({ file: path.join(dir, 'store.json'), latencyMs: 5 });
        return { store, cleanup: () => rm(dir, { recursive: true, force: true }) };
      },
    ],
  ])('concurrency (%s, latency on)', (_name, makeStore) => {
    it('20 concurrent POSTs for the same reservation and guest: one booking, one delivery, one 202, the rest 200', async () => {
      const { store, cleanup } = await makeStore();
      try {
        const { app: server } = app({ store });
        const responses = await Promise.all(
          Array.from({ length: 20 }, () => postBooking(server, { reservationId: 'R1', guest: 'ana@example.com' })),
        );
        const statuses = responses.map((r) => r.statusCode).sort();
        expect(statuses.filter((s) => s === 202)).toHaveLength(1);
        expect(statuses.filter((s) => s === 200)).toHaveLength(19);
        expect(await store.listDeliveries()).toHaveLength(1);
        expect(await store.getByReservation('R1')).not.toBeNull();
        await store.close();
      } finally {
        await cleanup();
      }
    });

    it('10 concurrent POSTs that all draw the same code first: one keeps it, the others get a new one', async () => {
      const { store, cleanup } = await makeStore();
      try {
        // The first 10 draws are the same code, so every request starts with a taken or about to
        // be taken code. "Is it free?" then "insert" as two steps in the route would let several in.
        let draws = 0;
        const generate = () => (++draws <= 10 ? 'aaaaa' : `b${String(draws).padStart(4, '0')}`);
        const { app: server } = app({ store, generateCode: generate });
        const responses = await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            postBooking(server, { reservationId: `R${i}`, guest: `g${i}@example.com` }),
          ),
        );
        for (const res of responses) expect(res.statusCode).toBe(202);
        const usedCodes = (await store.listDeliveries()).map((d) => d.confirmationCode);
        expect(usedCodes).toHaveLength(10);
        expect(new Set(usedCodes).size).toBe(10);
        expect(usedCodes.filter((code) => code === 'aaaaa')).toHaveLength(1);
        expect(draws).toBeGreaterThan(10);
        await store.close();
      } finally {
        await cleanup();
      }
    });
  });

  describe('bad input gives 400 invalid_request', () => {
    it.each([
      ['missing guest', { reservationId: 'R1' }],
      ['missing reservationId', { guest: 'ana@example.com' }],
      ['empty reservationId', { reservationId: '', guest: 'ana@example.com' }],
      ['reservationId too long', { reservationId: 'R'.repeat(65), guest: 'ana@example.com' }],
      ['reservationId with a space', { reservationId: 'R 1', guest: 'ana@example.com' }],
      ['reservationId with a slash', { reservationId: 'R/1', guest: 'ana@example.com' }],
      ['guest only spaces', { reservationId: 'R1', guest: '   ' }],
      ['guest too long', { reservationId: 'R1', guest: 'a'.repeat(255) }],
      ['guest not a string', { reservationId: 'R1', guest: 42 }],
      ['body is an array', [1, 2]],
    ])('%s', async (_name, body) => {
      const { app: server, store } = app();
      const res = await postBooking(server, body);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'invalid_request', message: expect.any(String) });
      expect(await store.listDeliveries()).toEqual([]);
    });

    it('accepts the limits: 64-character reservationId, 254-character guest after trimming', async () => {
      const { app: server } = app();
      const res = await postBooking(server, {
        reservationId: 'A-z_9'.repeat(12) + 'abcd',
        guest: ` ${'a'.repeat(254)} `,
      });
      expect(res.statusCode).toBe(202);
    });

    it.each([
      ['malformed JSON', 'application/json', '{"reservationId": '],
      ['empty JSON body', 'application/json', ''],
      ['plain text body', 'text/plain', 'hello'],
    ])('%s', async (_name, contentType, payload) => {
      const { app: server } = app();
      const res = await server.inject({
        method: 'POST',
        url: '/bookings',
        headers: { 'content-type': contentType },
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'invalid_request', message: expect.any(String) });
    });
  });

  it('an unsupported content type gives 415', async () => {
    const { app: server } = app();
    const res = await server.inject({
      method: 'POST',
      url: '/bookings',
      headers: { 'content-type': 'application/xml' },
      payload: '<a/>',
    });
    expect(res.statusCode).toBe(415);
    expect(res.json()).toEqual({ error: 'unsupported_media_type', message: expect.any(String) });
  });

  it('a body that is too large gives 413 in the same error shape', async () => {
    const { app: server, store } = app();
    const res = await server.inject({
      method: 'POST',
      url: '/bookings',
      headers: { 'content-type': 'application/json' },
      // Fastify's default body limit is 1 MiB.
      payload: JSON.stringify({ reservationId: 'R1', guest: 'a'.repeat(2 * 1024 * 1024) }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ error: 'payload_too_large', message: expect.any(String) });
    expect(await store.listDeliveries()).toEqual([]);
  });

  it('an unexpected store error gives 500 internal_error', async () => {
    const store = new MemoryStore();
    store.getByReservation = async () => {
      throw new Error('disk on fire');
    };
    const { app: server } = app({ store });
    const res = await postBooking(server, { reservationId: 'R1', guest: 'ana@example.com' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'internal_error' });
  });
});
