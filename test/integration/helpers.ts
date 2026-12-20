import type { FastifyInstance } from 'fastify';
import { loadConfig } from '../../src/config';
import { buildServer } from '../../src/server';
import { MemoryStore } from '../../src/store/memory-store';
import type { Config, Store } from '../../src/types';
import { TEST_SECRETS } from '../secrets';

export const testConfig = { ...loadConfig(TEST_SECRETS), store: 'memory' as const };

export function makeApp(
  options: { store?: Store; generateCode?: () => string; now?: () => number; config?: Partial<Config> } = {},
) {
  const store = options.store ?? new MemoryStore();
  const app = buildServer({
    config: { ...testConfig, ...options.config },
    store,
    generateCode: options.generateCode,
    now: options.now,
    logger: false,
  });
  return { app, store };
}

export function postBooking(app: FastifyInstance, body: unknown) {
  return app.inject({ method: 'POST', url: '/bookings', payload: body as object });
}

/** A code generator that hands out the given codes in order and fails loudly when it runs out. */
export function codes(...list: string[]): () => string {
  let i = 0;
  return () => {
    const code = list[i++];
    if (code === undefined) throw new Error('test code generator ran out of codes');
    return code;
  };
}
