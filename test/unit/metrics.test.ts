import { describe, expect, it } from 'vitest';
import { computeMetrics } from '../../src/ops/routes';
import type { Delivery } from '../../src/types';
import { makeDelivery } from './delivery-fixtures';

const CREATED = Date.parse('2026-12-20T10:00:00.000Z');
const NOW = CREATED + 60_000;

function delivered(index: number, waitMs: number, attempts: number, overrides: Partial<Delivery> = {}): Delivery {
  return makeDelivery({
    messageId: `msg-${index}`,
    state: 'DELIVERED',
    attempts,
    createdAt: new Date(CREATED).toISOString(),
    deliveredAt: new Date(CREATED + waitMs).toISOString(),
    ...overrides,
  });
}

describe('computeMetrics percentiles', () => {
  it('gives two nulls when nothing is delivered', () => {
    const metrics = computeMetrics([makeDelivery({ state: 'PENDING', attempts: 3 })], NOW);
    expect(metrics.timeToDeliveredMs).toBeNull();
    expect(metrics.attemptsPerDelivery).toBeNull();
    expect(computeMetrics([], NOW).timeToDeliveredMs).toBeNull();
  });

  it('gives exact nearest-rank p50 and p95 over delivered ones, in any order', () => {
    // 20 delivered: waits of 1..20 s and 1..20 attempts, listed in a scrambled order.
    const order = [7, 20, 1, 13, 4, 18, 10, 2, 16, 9, 5, 19, 12, 3, 15, 8, 17, 6, 14, 11];
    const deliveries = order.map((i) => delivered(i, i * 1000, i));
    const metrics = computeMetrics(deliveries, NOW);
    // n = 20: p50 is rank 10, p95 is rank 19.
    expect(metrics.timeToDeliveredMs).toEqual({ p50: 10_000, p95: 19_000 });
    expect(metrics.attemptsPerDelivery).toEqual({ p50: 10, p95: 19 });
  });

  it('leaves out undelivered ones and a DELIVERED one with no deliveredAt', () => {
    const deliveries = [
      delivered(1, 2000, 1),
      delivered(2, 4000, 3),
      makeDelivery({ messageId: 'msg-3', state: 'PENDING', attempts: 50 }),
      makeDelivery({ messageId: 'msg-4', state: 'IN_FLIGHT', attempts: 40, leaseUntil: NOW + 1000 }),
      delivered(5, 0, 99, { deliveredAt: null }),
    ];
    const metrics = computeMetrics(deliveries, NOW);
    expect(metrics.timeToDeliveredMs).toEqual({ p50: 2000, p95: 4000 });
    expect(metrics.attemptsPerDelivery).toEqual({ p50: 1, p95: 3 });
    // The existing counts keep their meaning.
    expect(metrics.delivered).toBe(3);
    expect(metrics.attemptsTotal).toBe(1 + 3 + 50 + 40 + 99);
  });

  it('never reports a negative wait when deliveredAt is before createdAt', () => {
    const metrics = computeMetrics([delivered(1, -5000, 2)], NOW);
    expect(metrics.timeToDeliveredMs).toEqual({ p50: 0, p95: 0 });
  });
});
