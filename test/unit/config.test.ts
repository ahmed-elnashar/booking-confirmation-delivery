import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config';

describe('loadConfig', () => {
  it('config: uses the documented defaults when nothing is set', () => {
    expect(loadConfig({})).toEqual({
      port: 3000,
      store: 'file',
      databaseUrl: 'postgres://postgres:postgres@localhost:5432/bookings',
      dataFile: './data/store.json',
      storeLatencyMs: 0,
      guestBaseUrl: 'http://localhost:4000',
      webhookSecret: 'dev-webhook-secret',
      ackSecret: 'dev-ack-secret',
      tickMs: 250,
      ackTimeoutMs: 3000,
      sendTimeoutMs: 2000,
      backoffBaseMs: 500,
      backoffCapMs: 30000,
      alertAfterAttempts: 10,
      claimBatch: 50,
      shutdownGraceMs: 3000,
      opsToken: '',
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
    expect(loadConfig({ PORT: '', WEBHOOK_SECRET: '  ' })).toMatchObject({
      port: 3000,
      webhookSecret: 'dev-webhook-secret',
    });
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
    expect(() => loadConfig({ [name]: value })).toThrow(name);
  });

  it('config: an unknown STORE throws', () => {
    expect(() => loadConfig({ STORE: 'redis' })).toThrow('STORE');
  });

  it('config: sendTimeoutMs >= ackTimeoutMs throws', () => {
    expect(() => loadConfig({ SEND_TIMEOUT_MS: '3000', ACK_TIMEOUT_MS: '3000' })).toThrow('SEND_TIMEOUT_MS');
    expect(() => loadConfig({ SEND_TIMEOUT_MS: '4000' })).toThrow('ACK_TIMEOUT_MS');
    expect(loadConfig({ SEND_TIMEOUT_MS: '2999' }).sendTimeoutMs).toBe(2999);
  });
});
