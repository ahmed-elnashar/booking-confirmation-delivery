import { describe, expect, it } from 'vitest';
import { loadGuestSimConfig } from '../../guest-sim/config';
import { loadConfig } from '../../src/config';
import { DEMO_SECRETS } from '../../src/shared/secrets';
import { TEST_SECRETS } from '../secrets';

/** Only the three secrets set, so every other setting takes its default. */
const env = (extra: Record<string, string> = {}) => ({ ...TEST_SECRETS, ...extra });

describe('loadConfig', () => {
  it('config: uses the documented defaults when only the secrets are set', () => {
    expect(loadConfig(env())).toEqual({
      port: 3000,
      store: 'file',
      databaseUrl: 'postgres://postgres:postgres@localhost:5432/bookings',
      dataFile: './data/store.json',
      storeLatencyMs: 0,
      guestBaseUrl: 'http://localhost:4000',
      webhookSecret: 'test-webhook-secret',
      ackSecret: 'test-ack-secret',
      tickMs: 250,
      ackTimeoutMs: 3000,
      sendTimeoutMs: 2000,
      backoffBaseMs: 500,
      backoffCapMs: 30000,
      alertAfterAttempts: 10,
      claimBatch: 50,
      shutdownGraceMs: 3000,
      opsToken: 'test-ops-token',
      lookupMissLimit: 10,
      lookupMissWindowMs: 60000,
    });
  });

  it('config: reads every override from the environment', () => {
    const config = loadConfig({
      PORT: '8080',
      STORE: 'memory',
      DATA_FILE: '/tmp/x.json',
      STORE_LATENCY_MS: '7.5',
      GUEST_BASE_URL: 'http://guest:4001',
      WEBHOOK_SECRET: 'w',
      ACK_SECRET: 'a',
      TICK_MS: '100',
      ACK_TIMEOUT_MS: '5000',
      SEND_TIMEOUT_MS: '1000',
      BACKOFF_BASE_MS: '200',
      BACKOFF_CAP_MS: '9000',
      ALERT_AFTER_ATTEMPTS: '3',
      CLAIM_BATCH: '5',
      SHUTDOWN_GRACE_MS: '0',
      OPS_TOKEN: 't',
      LOOKUP_MISS_LIMIT: '0',
      LOOKUP_MISS_WINDOW_MS: '500',
    });
    expect(config).toEqual({
      port: 8080,
      store: 'memory',
      databaseUrl: 'postgres://postgres:postgres@localhost:5432/bookings',
      dataFile: '/tmp/x.json',
      storeLatencyMs: 7.5,
      guestBaseUrl: 'http://guest:4001',
      webhookSecret: 'w',
      ackSecret: 'a',
      tickMs: 100,
      ackTimeoutMs: 5000,
      sendTimeoutMs: 1000,
      backoffBaseMs: 200,
      backoffCapMs: 9000,
      alertAfterAttempts: 3,
      claimBatch: 5,
      shutdownGraceMs: 0,
      opsToken: 't',
      lookupMissLimit: 0,
      lookupMissWindowMs: 500,
    });
  });

  it('config: treats an empty value as unset', () => {
    expect(loadConfig(env({ PORT: '' })).port).toBe(3000);
    expect(() => loadConfig(env({ WEBHOOK_SECRET: '  ' }))).toThrow('Missing secrets: WEBHOOK_SECRET.');
  });

  it('config: strips trailing slashes from GUEST_BASE_URL', () => {
    expect(loadConfig(env({ GUEST_BASE_URL: 'http://guest:4001//' })).guestBaseUrl).toBe('http://guest:4001');
  });

  it.each([
    ['TICK_MS', 'abc'],
    ['TICK_MS', '-1'],
    ['BACKOFF_CAP_MS', 'Infinity'],
    ['STORE_LATENCY_MS', 'NaN'],
    ['PORT', '80.5'],
    ['CLAIM_BATCH', '1e400'],
    ['TICK_MS', '0'],
    ['CLAIM_BATCH', '0'],
    ['ALERT_AFTER_ATTEMPTS', '0'],
    ['SHUTDOWN_GRACE_MS', '-1'],
  ])('config: a bad number throws and names the variable (%s=%s)', (name, value) => {
    expect(() => loadConfig(env({ [name]: value }))).toThrow(name);
  });

  it('config: an unknown STORE throws', () => {
    expect(() => loadConfig(env({ STORE: 'redis' }))).toThrow('STORE');
  });

  it('config: sendTimeoutMs >= ackTimeoutMs throws', () => {
    expect(() => loadConfig(env({ SEND_TIMEOUT_MS: '3000', ACK_TIMEOUT_MS: '3000' }))).toThrow('SEND_TIMEOUT_MS');
    expect(() => loadConfig(env({ SEND_TIMEOUT_MS: '4000' }))).toThrow('ACK_TIMEOUT_MS');
    expect(loadConfig(env({ SEND_TIMEOUT_MS: '2999' })).sendTimeoutMs).toBe(2999);
  });
});

// The repo is public, so a known secret protects nothing. See src/shared/secrets.ts.
describe('secrets fail closed', () => {
  const demoValues = Object.values(DEMO_SECRETS);
  const messageOf = (run: () => unknown): string => {
    try {
      run();
    } catch (err) {
      return (err as Error).message;
    }
    return 'did not throw';
  };

  it('no secrets: throws one message that names all three and holds no value', () => {
    const message = messageOf(() => loadConfig({}));
    expect(message).toBe(
      'Missing secrets: WEBHOOK_SECRET, ACK_SECRET, OPS_TOKEN. ' +
        'Set them, or set DEV_SECRETS=1 to run a local demo with known secrets.',
    );
    for (const value of demoValues) expect(message).not.toContain(value);
  });

  it('all three set: starts with exactly those values', () => {
    expect(loadConfig({ WEBHOOK_SECRET: 'w', ACK_SECRET: 'a', OPS_TOKEN: 't' })).toMatchObject({
      webhookSecret: 'w',
      ackSecret: 'a',
      opsToken: 't',
    });
  });

  it('DEV_SECRETS=1 alone: falls back to the demo values, a value that is set still wins', () => {
    expect(loadConfig({ DEV_SECRETS: '1' })).toMatchObject({
      webhookSecret: 'dev-webhook-secret',
      ackSecret: 'dev-ack-secret',
      opsToken: 'dev-ops-token',
    });
    expect(loadConfig({ DEV_SECRETS: '1', OPS_TOKEN: 'mine' }).opsToken).toBe('mine');
  });

  it('without DEV_SECRETS=1 a demo value is refused, by name only', () => {
    const message = messageOf(() =>
      loadConfig(env({ WEBHOOK_SECRET: 'dev-webhook-secret', OPS_TOKEN: 'dev-ack-secret' })),
    );
    expect(message).toBe(
      'Known demo values are refused for: WEBHOOK_SECRET, OPS_TOKEN. ' +
        'Set them, or set DEV_SECRETS=1 to run a local demo with known secrets.',
    );
    // Any value other than 1 does not turn the demo on.
    expect(() => loadConfig(env({ DEV_SECRETS: 'true', ACK_SECRET: 'dev-ack-secret' }))).toThrow('ACK_SECRET');
  });

  it('guest-sim: the same rule for WEBHOOK_SECRET only', () => {
    expect(() => loadGuestSimConfig({})).toThrow(
      'Missing secrets: WEBHOOK_SECRET. Set them, or set DEV_SECRETS=1 to run a local demo with known secrets.',
    );
    expect(() => loadGuestSimConfig({ WEBHOOK_SECRET: 'dev-webhook-secret' })).toThrow(
      'Known demo values are refused for: WEBHOOK_SECRET.',
    );
    expect(loadGuestSimConfig({ WEBHOOK_SECRET: 'w' }).webhookSecret).toBe('w');
    expect(loadGuestSimConfig({ DEV_SECRETS: '1' }).webhookSecret).toBe('dev-webhook-secret');
  });
});
