import type { Config, Store } from '../types';
import { FileStore } from './file-store';
import { MemoryStore } from './memory-store';

export { FileStore } from './file-store';
export { MemoryStore } from './memory-store';

const MISSING_PG = 'STORE=pg needs the optional package "pg". Run npm install (without --omit=optional).';

/**
 * Postgres is an optional extra, so `pg` is an optional dependency. pg-store (and with it `pg`) is
 * loaded only here, only when asked for: the default path never touches it.
 */
export async function loadPgStore(): Promise<typeof import('./pg-store')> {
  try {
    return await import('./pg-store');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const message = err instanceof Error ? err.message : '';
    if ((code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') && /['"]pg['"]/.test(message)) {
      throw new Error(MISSING_PG, { cause: err });
    }
    throw err;
  }
}

export async function createStore(config: Config): Promise<Store> {
  if (config.store === 'memory') {
    return new MemoryStore({ latencyMs: config.storeLatencyMs });
  }
  if (config.store === 'pg') {
    const { PgStore } = await loadPgStore();
    return PgStore.open({ connectionString: config.databaseUrl, latencyMs: config.storeLatencyMs });
  }
  return FileStore.open({ file: config.dataFile, latencyMs: config.storeLatencyMs });
}
