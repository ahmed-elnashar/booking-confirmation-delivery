import type { FastifyPluginAsync } from 'fastify';
import type { Delivery, Store } from '../types';
import { opsDeliveryRoutes } from './deliveries';

export interface OpsRoutesOptions {
  store: Store;
  now: () => number;
  /** Empty means the `/ops/*` routes are off. See PROTOCOL, "Ops routes". */
  opsToken: string;
}

export interface Metrics {
  pending: number;
  inFlight: number;
  delivered: number;
  stuck: number;
  attemptsTotal: number;
  oldestPendingAgeSeconds: number;
}

/** Counts only. Built field by field so no code or guest contact can slip into the response. */
export function computeMetrics(deliveries: Delivery[], at: number): Metrics {
  const metrics: Metrics = {
    pending: 0,
    inFlight: 0,
    delivered: 0,
    stuck: 0,
    attemptsTotal: 0,
    oldestPendingAgeSeconds: 0,
  };
  let oldestCreatedAt = Infinity;
  for (const d of deliveries) {
    metrics.attemptsTotal += d.attempts;
    if (d.state === 'DELIVERED') {
      metrics.delivered += 1;
      continue;
    }
    if (d.state === 'PENDING') metrics.pending += 1;
    else metrics.inFlight += 1;
    // A delivered job may still carry stuck: true from before its ack, but it no longer needs anyone.
    if (d.stuck) metrics.stuck += 1;
    oldestCreatedAt = Math.min(oldestCreatedAt, Date.parse(d.createdAt));
  }
  if (Number.isFinite(oldestCreatedAt)) {
    // Never negative, even if the clock moved back since the booking was made.
    metrics.oldestPendingAgeSeconds = Math.max(0, Math.floor((at - oldestCreatedAt) / 1000));
  }
  return metrics;
}

export const opsRoutes: FastifyPluginAsync<OpsRoutesOptions> = async (app, { store, now, opsToken }) => {
  // Open on purpose: probes and scrapers have no token, and neither body holds a code or a contact.
  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/metrics', async () => computeMetrics(await store.listDeliveries(), now()));
  // A child plugin, so its token hook does not reach the two open routes above.
  app.register(opsDeliveryRoutes, { store, now, opsToken });
};
