import { loadConfig } from './config';
import { buildServer } from './server';
import { createStore } from './store';

const config = loadConfig();
const store = await createStore(config);
const app = buildServer({ config, store });

// The delivery dispatcher is started here (next task).

const address = await app.listen({ port: config.port, host: '0.0.0.0' });
app.log.info({ address, store: config.store }, 'server started');

// Stop taking requests first, then let the store finish its last write.
async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await store.close();
  process.exit(0);
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
