import { loadConfig, SERVER_SECRETS } from './config';
import { createDispatcher } from './delivery/dispatcher';
import { buildServer } from './server';
import { demoSecretsUsed } from './shared/secrets';
import { shutdown } from './shutdown';
import { createStore } from './store';
import type { Config, Store } from './types';

// A missing secret, a bad setting or a store that cannot open ends the start with one line on
// stderr and exit code 1, no stack trace: the message says what to fix and never holds a value.
let config: Config;
let store: Store;
try {
  config = loadConfig();
  store = await createStore(config);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const app = buildServer({ config, store });
const dispatcher = createDispatcher({ store, config, log: app.log });

const demoSecrets = demoSecretsUsed(process.env, SERVER_SECRETS);
if (demoSecrets.length > 0) {
  app.log.warn(
    { secrets: demoSecrets },
    'DEV_SECRETS=1: known demo secrets are in use. Never use them outside a local demo.',
  );
}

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
