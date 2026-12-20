import { buildGuestSim } from './app';
import { loadGuestSimConfig } from './config';

const config = loadGuestSimConfig();
const app = buildGuestSim({ config });
await app.listen({ port: config.port, host: '0.0.0.0' });
app.log.info(`guest-sim listening on 0.0.0.0:${config.port}`);
