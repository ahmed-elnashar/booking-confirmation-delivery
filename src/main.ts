import { loadConfig } from './config';
import { createDispatcher } from './delivery/dispatcher';
import { buildServer } from './server';
import { createStore } from './store';

const config = loadConfig();
const store = await createStore(config);
const app = buildServer({ config, store });
const dispatcher = createDispatcher({ store, config, log: app.log });

const address = await app.listen({ port: config.port, host: '0.0.0.0' });
app.log.info({ address, store: config.store }, 'server started');
dispatcher.start();

// Stop taking requests first, then let the open sends end, then let the store finish its last write.
// An ack lost while closing is fine: the lease runs out and the next start sends again.
async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await dispatcher.stop();
  await store.close();
  process.exit(0);
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
