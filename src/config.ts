import type { Config } from './types';

type Env = NodeJS.ProcessEnv;

// An empty value counts as unset, so `PORT=` does not silently become port 0.
function readString(env: Env, name: string, fallback: string): string {
  const raw = env[name]?.trim();
  return raw ? raw : fallback;
}

function readNumber(
  env: Env,
  name: string,
  fallback: number,
  options: { integer?: boolean; min?: number } = {},
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  const min = options.min ?? 0;
  if (!Number.isFinite(value) || value < min || (options.integer && !Number.isInteger(value))) {
    const kind = options.integer ? 'an integer' : 'a number';
    throw new Error(`${name} must be ${kind} >= ${min}, got "${raw}"`);
  }
  return value;
}

function readStoreKind(env: Env): Config['store'] {
  const value = readString(env, 'STORE', 'file');
  if (value !== 'file' && value !== 'memory') {
    throw new Error(`STORE must be "file" or "memory", got "${value}"`);
  }
  return value;
}

export function loadConfig(env: Env = process.env): Config {
  const config: Config = {
    port: readNumber(env, 'PORT', 3000, { integer: true }),
    store: readStoreKind(env),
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
  };

  // A send that can outlive the ack wait would let a retry start while the first send is still open.
  if (config.sendTimeoutMs >= config.ackTimeoutMs) {
    throw new Error(
      `SEND_TIMEOUT_MS (${config.sendTimeoutMs}) must be lower than ACK_TIMEOUT_MS (${config.ackTimeoutMs})`,
    );
  }
  return config;
}
