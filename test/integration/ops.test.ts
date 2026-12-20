import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../../src/store/memory-store';
import { addDelivery } from '../unit/delivery-fixtures';
import { makeApp } from './helpers';

const NOW = Date.parse('2026-12-20T10:01:00.500Z');

describe('GET /health', () => {
  it('answers ok', async () => {
    const { app } = makeApp();
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });
});

describe('GET /metrics', () => {
  it('is all zeros on an empty store', async () => {
    const { app } = makeApp({ now: () => NOW });
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      pending: 0,
      inFlight: 0,
      delivered: 0,
      stuck: 0,
      attemptsTotal: 0,
      oldestPendingAgeSeconds: 0,
      timeToDeliveredMs: null,
      attemptsPerDelivery: null,
    });
  });

  it('counts a mix of states and keeps codes and guests out of the body', async () => {
    const store = new MemoryStore();
    const guests = ['ana@example.com', 'bob@example.com', 'carla@example.com', 'dan@example.com'];
    // Oldest open delivery: created 60.5 s before NOW, so its age is 60 s.
    await addDelivery(store, 1, {
      guest: guests[0],
      state: 'PENDING',
      attempts: 11,
      stuck: true,
      createdAt: '2026-12-20T10:00:00.000Z',
    });
    await addDelivery(store, 2, {
      guest: guests[1],
      state: 'IN_FLIGHT',
      attempts: 1,
      leaseUntil: NOW + 1000,
      createdAt: '2026-12-20T10:00:30.000Z',
    });
    // Delivered long ago and still flagged stuck from before its ack: counts as delivered only, and is
    // older than every open one, so it must not set the age.
    await addDelivery(store, 3, {
      guest: guests[2],
      state: 'DELIVERED',
      attempts: 12,
      stuck: true,
      createdAt: '2026-12-20T09:00:00.000Z',
      deliveredAt: '2026-12-20T09:05:00.000Z',
    });
    await addDelivery(store, 4, {
      guest: guests[3],
      state: 'PENDING',
      attempts: 0,
      createdAt: '2026-12-20T10:01:00.000Z',
    });

    const { app } = makeApp({ store, now: () => NOW });
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      pending: 2,
      inFlight: 1,
      delivered: 1,
      stuck: 1,
      attemptsTotal: 24,
      oldestPendingAgeSeconds: 60,
      // Only R3 is delivered: 5 minutes after it was created, on its 12th attempt.
      timeToDeliveredMs: { p50: 300_000, p95: 300_000 },
      attemptsPerDelivery: { p50: 12, p95: 12 },
    });

    const deliveries = await store.listDeliveries();
    expect(response.body).not.toContain('confirmationCode');
    expect(response.body).not.toContain('guest');
    for (const d of deliveries) {
      expect(response.body).not.toContain(d.confirmationCode);
      expect(response.body).not.toContain(d.guest);
    }
  });
});
