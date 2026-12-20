import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Store } from '../../src/types';
import { codes, makeApp, postBooking } from './helpers';

let server: FastifyInstance;
let store: Store;
const now = Date.parse('2026-12-20T10:00:00.000Z');

beforeEach(async () => {
  ({ app: server, store } = makeApp({ generateCode: codes('k3y9z', 'p0q1r'), now: () => now }));
  await postBooking(server, { reservationId: 'R123', guest: 'ana@example.com' });
  await postBooking(server, { reservationId: 'R456', guest: '+351912345678' });
});

afterEach(async () => {
  await server.close();
});

describe('GET /:code', () => {
  it('returns the booking with the masked guest and no extra fields', async () => {
    const res = await server.inject({ method: 'GET', url: '/k3y9z' });
    expect(res.statusCode).toBe(200);
    // toStrictEqual on the parsed body fails on any extra field.
    expect(res.json()).toStrictEqual({
      confirmationCode: 'k3y9z',
      reservationId: 'R123',
      guest: 'a***@example.com',
      createdAt: '2026-12-20T10:00:00.000Z',
      delivery: { status: 'PENDING', attempts: 0, deliveredAt: null },
    });
    expect(res.body).not.toContain('ana@example.com');
  });

  it('masks a guest without @ as its first character plus ***', async () => {
    const res = await server.inject({ method: 'GET', url: '/p0q1r' });
    expect(res.json().guest).toBe('+***');
  });

  it('uppercase input works', async () => {
    const res = await server.inject({ method: 'GET', url: '/K3Y9Z' });
    expect(res.statusCode).toBe(200);
    expect(res.json().reservationId).toBe('R123');
  });

  it('shows the current delivery state', async () => {
    const delivery = await store.getDeliveryByReservation('R123');
    await store.claimDue(now, 10, 1000);
    await store.updateDelivery(delivery!.messageId, { states: ['IN_FLIGHT'] }, () => ({
      state: 'DELIVERED',
      deliveredAt: '2026-12-20T10:00:01.000Z',
    }));
    const res = await server.inject({ method: 'GET', url: '/k3y9z' });
    expect(res.json().delivery).toStrictEqual({
      status: 'DELIVERED',
      attempts: 1,
      deliveredAt: '2026-12-20T10:00:01.000Z',
    });
  });

  it.each(['abc', 'abcdef', 'ab_cd', 'ab%20d', 'abc-d'])('gives 400 invalid_code for %s', async (code) => {
    const res = await server.inject({ method: 'GET', url: `/${code}` });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_code', message: expect.any(String) });
  });

  it('gives 404 not_found for an unknown code', async () => {
    const res = await server.inject({ method: 'GET', url: '/zzzzz' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found', message: expect.any(String) });
  });
});

describe('GET /bookings/:reservationId/delivery', () => {
  it('gives 404 not_found for an unknown reservation', async () => {
    const res = await server.inject({ method: 'GET', url: '/bookings/nope/delivery' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found', message: expect.any(String) });
  });

  it('returns the timeline in the protocol shape, without the code', async () => {
    const delivery = await store.getDeliveryByReservation('R123');
    await store.claimDue(now, 10, 1000);
    const attempt = {
      attempt: 1,
      sentAt: '2026-12-20T10:00:00.100Z',
      outcome: 'network_error' as const,
      httpStatus: null,
      latencyMs: 12,
      error: 'ECONNREFUSED',
    };
    await store.updateDelivery(delivery!.messageId, { states: ['IN_FLIGHT'] }, () => ({
      state: 'PENDING',
      leaseUntil: null,
      nextAttemptAt: now + 400,
      history: [attempt],
    }));

    const res = await server.inject({ method: 'GET', url: '/bookings/R123/delivery' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({
      reservationId: 'R123',
      messageId: delivery!.messageId,
      status: 'PENDING',
      attempts: 1,
      stuck: false,
      createdAt: '2026-12-20T10:00:00.000Z',
      deliveredAt: null,
      nextAttemptAt: new Date(now + 400).toISOString(),
      history: [attempt],
    });
    expect(res.body).not.toContain('k3y9z');
  });
});
