import type { Config, Store } from '../types';
import { FileStore } from './file-store';
import { MemoryStore } from './memory-store';
import { PgStore } from './pg-store';

export { FileStore } from './file-store';
export { MemoryStore } from './memory-store';
export { PgStore } from './pg-store';

export async function createStore(config: Config): Promise<Store> {
  if (config.store === 'memory') {
    return new MemoryStore({ latencyMs: config.storeLatencyMs });
  }
  if (config.store === 'pg') {
    return PgStore.open({ connectionString: config.databaseUrl, latencyMs: config.storeLatencyMs });
  }
  return FileStore.open({ file: config.dataFile, latencyMs: config.storeLatencyMs });
}
