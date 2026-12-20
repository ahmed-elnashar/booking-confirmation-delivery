import type { Config, Store } from '../types';
import { FileStore } from './file-store';
import { MemoryStore } from './memory-store';

export { FileStore } from './file-store';
export { MemoryStore } from './memory-store';

export async function createStore(config: Config): Promise<Store> {
  if (config.store === 'memory') {
    return new MemoryStore({ latencyMs: config.storeLatencyMs });
  }
  return FileStore.open({ file: config.dataFile, latencyMs: config.storeLatencyMs });
}
