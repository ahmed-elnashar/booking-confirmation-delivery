import { demoSecretsUsed } from '../src/shared/secrets';
import { buildGuestSim } from './app';
import { GUEST_SIM_SECRETS, loadGuestSimConfig, type GuestSimConfig } from './config';

// Same as the server: a config error is one line on stderr and exit code 1, no stack trace.
let config: GuestSimConfig;
try {
  config = loadGuestSimConfig();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const app = buildGuestSim({ config });
const demoSecrets = demoSecretsUsed(process.env, GUEST_SIM_SECRETS);
if (demoSecrets.length > 0) {
  app.log.warn(
    { secrets: demoSecrets },
    'DEV_SECRETS=1: known demo secrets are in use. Never use them outside a local demo.',
  );
}
await app.listen({ port: config.port, host: '0.0.0.0' });
app.log.info(`guest-sim listening on 0.0.0.0:${config.port}`);
