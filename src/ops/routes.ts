import type { FastifyPluginAsync } from 'fastify';
import type { Delivery, Store } from '../types';
import { nearestRank } from '../shared/percentiles';
import { opsDeliveryRoutes } from './deliveries';
import type { EventBuffer } from './events';

export interface OpsRoutesOptions {
  store: Store;
  now: () => number;
  /** Empty means the `/ops/*` routes are off. See PROTOCOL, "Ops routes". */
  opsToken: string;
  guestBaseUrl: string;
  fetchImpl: typeof fetch;
  events: EventBuffer;
}

export interface Metrics {
  pending: number;
  inFlight: number;
  delivered: number;
  stuck: number;
  attemptsTotal: number;
  oldestPendingAgeSeconds: number;
  /** Over DELIVERED deliveries only. `null` when none is delivered yet. */
  timeToDeliveredMs: Percentiles | null;
  attemptsPerDelivery: Percentiles | null;
}

export interface Percentiles {
  p50: number;
  p95: number;
}

function percentiles(values: number[]): Percentiles | null {
  if (values.length === 0) return null;
  const sorted = values.sort((a, b) => a - b);
  return { p50: nearestRank(sorted, 50), p95: nearestRank(sorted, 95) };
}

/**
 * Counts and percentiles only. Built field by field so no code or guest contact can slip into the
 * response. One pass plus two sorts: O(n log n) per scrape, where the counts alone are O(n).
 */
export function computeMetrics(deliveries: Delivery[], at: number): Metrics {
  const metrics: Metrics = {
    pending: 0,
    inFlight: 0,
    delivered: 0,
    stuck: 0,
    attemptsTotal: 0,
    oldestPendingAgeSeconds: 0,
    timeToDeliveredMs: null,
    attemptsPerDelivery: null,
  };
  let oldestCreatedAt = Infinity;
  const waits: number[] = [];
  const attempts: number[] = [];
  for (const d of deliveries) {
    metrics.attemptsTotal += d.attempts;
    if (d.state === 'DELIVERED') {
      metrics.delivered += 1;
      if (d.deliveredAt !== null) {
        // Never negative, even if the clock moved back between the booking and the ack.
        waits.push(Math.max(0, Date.parse(d.deliveredAt) - Date.parse(d.createdAt)));
        attempts.push(d.attempts);
      }
      continue;
    }
    if (d.state === 'PENDING') metrics.pending += 1;
    else metrics.inFlight += 1;
    // Counted only for deliveries that still need someone. The ack clears the flag anyway.
    if (d.stuck) metrics.stuck += 1;
    oldestCreatedAt = Math.min(oldestCreatedAt, Date.parse(d.createdAt));
  }
  if (Number.isFinite(oldestCreatedAt)) {
    // Never negative, even if the clock moved back since the booking was made.
    metrics.oldestPendingAgeSeconds = Math.max(0, Math.floor((at - oldestCreatedAt) / 1000));
  }
  metrics.timeToDeliveredMs = percentiles(waits);
  metrics.attemptsPerDelivery = percentiles(attempts);
  return metrics;
}

export const opsRoutes: FastifyPluginAsync<OpsRoutesOptions> = async (app, options) => {
  const { store, now } = options;
  // Open on purpose: probes and scrapers have no token, and neither body holds a code or a contact.
  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/metrics', async () => computeMetrics(await store.listDeliveries(), now()));
  // A child plugin, so its token hook does not reach the two open routes above.
  app.register(opsDeliveryRoutes, options);
};
