import { loadConfig } from './config';
import { createDispatcher } from './delivery/dispatcher';
import { buildServer } from './server';
import { shutdown } from './shutdown';
import { createStore } from './store';

const config = loadConfig();
const store = await createStore(config);
const app = buildServer({ config, store });
const dispatcher = createDispatcher({ store, config, log: app.log });

const address = await app.listen({ port: config.port, host: '0.0.0.0' });
app.log.info({ address, store: config.store }, 'server started');
dispatcher.start();

// See src/shutdown.ts for the order. A second signal (Ctrl+C pressed twice, or SIGTERM after SIGINT)
// must not start a second shutdown on top of the running one, so it is only logged.
let shuttingDown = false;
async function onSignal(signal: string): Promise<void> {
  if (shuttingDown) {
    app.log.info({ signal }, 'already shutting down');
    return;
  }
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down');
  try {
    await shutdown({ app, dispatcher, store, graceMs: config.shutdownGraceMs, log: app.log });
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, 'shutdown failed');
    process.exit(1);
  }
}
process.on('SIGINT', () => void onSignal('SIGINT'));
process.on('SIGTERM', () => void onSignal('SIGTERM'));
