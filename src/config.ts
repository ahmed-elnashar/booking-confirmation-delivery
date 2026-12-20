import { readNumber, readString, type Env } from './shared/env';
import type { Config } from './types';

function readStoreKind(env: Env): Config['store'] {
  const value = readString(env, 'STORE', 'file');
  if (value !== 'file' && value !== 'memory' && value !== 'pg') {
    throw new Error(`STORE must be "file", "memory" or "pg", got "${value}"`);
  }
  return value;
}

export function loadConfig(env: Env = process.env): Config {
  const config: Config = {
    port: readNumber(env, 'PORT', 3000, { integer: true }),
    store: readStoreKind(env),
    databaseUrl: readString(env, 'DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/bookings'),
    dataFile: readString(env, 'DATA_FILE', './data/store.json'),
    storeLatencyMs: readNumber(env, 'STORE_LATENCY_MS', 0),
    guestBaseUrl: readString(env, 'GUEST_BASE_URL', 'http://localhost:4000'),
    webhookSecret: readString(env, 'WEBHOOK_SECRET', 'dev-webhook-secret'),
    ackSecret: readString(env, 'ACK_SECRET', 'dev-ack-secret'),
    // 0 would make the dispatcher spin without a pause.
    tickMs: readNumber(env, 'TICK_MS', 250, { min: 1 }),
    ackTimeoutMs: readNumber(env, 'ACK_TIMEOUT_MS', 3000),
    sendTimeoutMs: readNumber(env, 'SEND_TIMEOUT_MS', 2000),
    backoffBaseMs: readNumber(env, 'BACKOFF_BASE_MS', 500),
    backoffCapMs: readNumber(env, 'BACKOFF_CAP_MS', 30000),
    alertAfterAttempts: readNumber(env, 'ALERT_AFTER_ATTEMPTS', 10, { integer: true, min: 1 }),
    // 0 would mean nothing is ever sent.
    claimBatch: readNumber(env, 'CLAIM_BATCH', 50, { integer: true, min: 1 }),
    shutdownGraceMs: readNumber(env, 'SHUTDOWN_GRACE_MS', 3000),
    opsToken: readString(env, 'OPS_TOKEN', ''),
    lookupMissLimit: readNumber(env, 'LOOKUP_MISS_LIMIT', 10, { integer: true, min: 0 }),
    lookupMissWindowMs: readNumber(env, 'LOOKUP_MISS_WINDOW_MS', 60000, { min: 1 }),
  };

  // A send that can outlive the ack wait would let a retry start while the first send is still open.
  if (config.sendTimeoutMs >= config.ackTimeoutMs) {
    throw new Error(
      `SEND_TIMEOUT_MS (${config.sendTimeoutMs}) must be lower than ACK_TIMEOUT_MS (${config.ackTimeoutMs})`,
    );
  }
  return config;
}
