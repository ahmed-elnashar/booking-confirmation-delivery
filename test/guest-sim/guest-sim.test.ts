import { afterEach, describe, expect, it } from 'vitest';
import { buildGuestSim } from '../../guest-sim/app';
import { loadGuestSimConfig } from '../../guest-sim/config';
import { loadConfig } from '../../src/config';
import { signBody, verifyBody } from '../../src/shared/signing';

const config = { port: 4000, serverBaseUrl: 'http://server.test', webhookSecret: 'secret' };
const apps: ReturnType<typeof buildGuestSim>[] = [];
const makeApp = (options: Partial<Parameters<typeof buildGuestSim>[0]> = {}) => {
  const app = buildGuestSim({ config, logger: false, ...options });
  apps.push(app);
  return app;
};
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function message(messageId = 'm1', attempt = 1) {
  return {
    messageId,
    confirmationCode: 'a2b34',
    reservationId: 'R1',
    attempt,
    sentAt: new Date().toISOString(),
    ackToken: `token-${messageId}`,
  };
}
async function deliver(
  app: ReturnType<typeof makeApp>,
  guest: string,
  body: object,
  raw = JSON.stringify(body),
  signature: string | null = signBody(config.webhookSecret, raw),
) {
  return app.inject({
    method: 'POST',
    url: `/devices/${encodeURIComponent(guest)}/inbox`,
    headers: { 'content-type': 'application/json', ...(signature !== null ? { 'x-signature': signature } : {}) },
    payload: raw,
  });
}
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 50; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const readDevice = async (app: ReturnType<typeof makeApp>, guest = 'ana@example.com') =>
  (await app.inject(`/devices/${encodeURIComponent(guest)}`)).json();

describe('guest-sim', () => {
  it('stores an online message and sends its ack', async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    const app = makeApp({
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), body: init?.body as string });
        return new Response(null, { status: 204 });
      },
    });
    const response = await deliver(app, 'ana@example.com', message());
    await waitFor(() => calls.length === 1);
    expect(response.statusCode).toBe(200);
    expect((await readDevice(app)).displayed).toBe(1);
    expect((await readDevice(app)).received).toBe(1);
    expect(calls[0]?.url).toBe('http://server.test/acks');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toMatchObject({ messageId: 'm1', ackToken: 'token-m1' });
  });

  it('accepts a message for a 254-character guest that needs URL encoding', async () => {
    const app = makeApp({ fetchImpl: async () => new Response(null, { status: 204 }) });
    const guest = `${'a+'.repeat(121)}@example.com`.slice(0, 254);
    expect((await deliver(app, guest, message())).statusCode).toBe(200);
    expect((await readDevice(app, guest)).displayed).toBe(1);
  });

  it('the device view shows only the protocol fields of a message, never its ack token', async () => {
    const app = makeApp({ fetchImpl: async () => new Response(null, { status: 204 }) });
    await deliver(app, 'ana@example.com', message());
    const device = await readDevice(app);
    expect(Object.keys(device.inbox[0]).sort()).toEqual(
      ['acksSent', 'confirmationCode', 'firstReceivedAt', 'messageId', 'receivedCount', 'reservationId'].sort(),
    );
    expect(JSON.stringify(device)).not.toContain('token-m1');
  });

  it('dedupes a repeated message and acks it again', async () => {
    const calls: string[] = [];
    const app = makeApp({
      fetchImpl: async (_url, init) => {
        calls.push(String(init?.body));
        return new Response(null, { status: 204 });
      },
    });
    await deliver(app, 'ana@example.com', message());
    const response = await deliver(app, 'ana@example.com', message('m1', 2));
    await waitFor(() => calls.length === 2);
    const device = await readDevice(app);
    expect(response.json()).toMatchObject({ duplicate: true });
    expect(device).toMatchObject({ displayed: 1, received: 2, inbox: [{ receivedCount: 2, acksSent: 2 }] });
  });

  it('displays two different messages', async () => {
    const app = makeApp();
    await deliver(app, 'ana@example.com', message('m1'));
    await deliver(app, 'ana@example.com', message('m2'));
    expect((await readDevice(app)).displayed).toBe(2);
  });

  it('rejects bad, missing, and changed signatures without storing', async () => {
    const calls: unknown[] = [];
    const app = makeApp({
      fetchImpl: async (...args) => {
        calls.push(args);
        return new Response(null, { status: 204 });
      },
    });
    const raw = JSON.stringify(message());
    expect((await deliver(app, 'ana@example.com', message(), raw, 'sha256=bad')).statusCode).toBe(401);
    expect((await deliver(app, 'ana@example.com', message(), raw, null)).statusCode).toBe(401);
    const changed = JSON.stringify({ ...message(), confirmationCode: 'b2c34' });
    expect(
      (await deliver(app, 'ana@example.com', message(), changed, signBody(config.webhookSecret, raw))).statusCode,
    ).toBe(401);
    expect((await readDevice(app)).received).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('rejects offline messages before signature verification', async () => {
    const app = makeApp();
    await app.inject({ method: 'PUT', url: '/devices/ana/mode', payload: { mode: 'offline' } });
    // A bad signature: an online device would answer 401, so 503 proves the offline check runs first.
    const body = message();
    const response = await deliver(app, 'ana', body, JSON.stringify(body), signBody('wrong-secret', 'x'));
    expect(response.statusCode).toBe(503);
    expect((await readDevice(app, 'ana')).received).toBe(0);
  });

  it('drops or delivers flaky messages using the injected random value', async () => {
    const app = makeApp({ random: () => 0.2 });
    await app.inject({ method: 'PUT', url: '/devices/ana/mode', payload: { mode: 'flaky', dropRate: 0.3 } });
    expect((await deliver(app, 'ana', message('dropped'))).statusCode).toBe(503);
    const app2 = makeApp({ random: () => 0.8 });
    await app2.inject({ method: 'PUT', url: '/devices/ana/mode', payload: { mode: 'flaky', dropRate: 0.3 } });
    expect((await deliver(app2, 'ana', message('delivered'))).statusCode).toBe(200);
  });

  it('stores a lose-ack message without sending an ack', async () => {
    const calls: unknown[] = [];
    const app = makeApp({
      fetchImpl: async (...args) => {
        calls.push(args);
        return new Response(null);
      },
    });
    await app.inject({ method: 'PUT', url: '/devices/ana/mode', payload: { mode: 'lose-ack' } });
    await deliver(app, 'ana', message());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await readDevice(app, 'ana')).displayed).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it('delays a slow ack until slowAckMs', async () => {
    const calls: number[] = [];
    const app = makeApp({
      fetchImpl: async () => {
        calls.push(Date.now());
        return new Response(null);
      },
    });
    await app.inject({ method: 'PUT', url: '/devices/ana/mode', payload: { mode: 'slow-ack', slowAckMs: 30 } });
    const started = Date.now();
    await deliver(app, 'ana', message());
    expect((await readDevice(app, 'ana')).displayed).toBe(1);
    expect(calls).toHaveLength(0);
    await waitFor(() => calls.length === 1);
    expect(calls[0]! - started).toBeGreaterThanOrEqual(25);
  });

  it('ignores rejected and non-2xx ack calls', async () => {
    let count = 0;
    const app = makeApp({
      fetchImpl: async () => {
        count += 1;
        if (count === 1) throw new Error('offline');
        return new Response(null, { status: 500 });
      },
    });
    await expect(deliver(app, 'ana', message('m1'))).resolves.toMatchObject({ statusCode: 200 });
    await expect(deliver(app, 'ana', message('m2'))).resolves.toMatchObject({ statusCode: 200 });
    await waitFor(() => count === 2);
    expect(count).toBe(2);
  });

  it('serves device defaults and validates mode updates', async () => {
    const app = makeApp();
    expect(await readDevice(app)).toMatchObject({ mode: 'online', dropRate: 0.5, slowAckMs: 5000 });
    const updated = await app.inject({
      method: 'PUT',
      url: '/devices/ana/mode',
      payload: { mode: 'slow-ack', dropRate: 0.2, slowAckMs: 10 },
    });
    expect(updated.json()).toMatchObject({ mode: 'slow-ack', dropRate: 0.2, slowAckMs: 10 });
    expect((await app.inject({ method: 'PUT', url: '/devices/ana/mode', payload: { mode: 'bad' } })).statusCode).toBe(
      400,
    );
    expect(
      (await app.inject({ method: 'PUT', url: '/devices/ana/mode', payload: { mode: 'online', dropRate: 1.1 } }))
        .statusCode,
    ).toBe(400);
    await app.inject({ method: 'PUT', url: '/devices/bob/mode', payload: { mode: 'offline' } });
    expect((await app.inject('/devices')).json().devices).toHaveLength(3);
  });

  it('notifies the server with a signed call only when a device leaves offline mode', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const app = makeApp({
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(null, { status: 204 });
      },
    });
    await app.inject({ method: 'PUT', url: '/devices/ana%40example.com/mode', payload: { mode: 'offline' } });
    await app.inject({ method: 'PUT', url: '/devices/ana%40example.com/mode', payload: { mode: 'online' } });
    await app.inject({ method: 'PUT', url: '/devices/ana%40example.com/mode', payload: { mode: 'flaky' } });
    await waitFor(() => calls.length === 1);
    expect(calls.map((c) => c.url)).toEqual(['http://server.test/devices/ana%40example.com/online']);

    const { init } = calls[0]!;
    const body = init?.body as string;
    const headers = init?.headers as Record<string, string>;
    expect(init?.method).toBe('POST');
    expect(headers['content-type']).toBe('application/json');
    expect(JSON.parse(body)).toEqual({ guest: 'ana@example.com', sentAt: expect.any(String) });
    expect(new Date(JSON.parse(body).sentAt).toISOString()).toBe(JSON.parse(body).sentAt);
    expect(verifyBody(config.webhookSecret, body, headers['x-signature'])).toBe(true);
  });

  it('clears a pending slow ack when the app closes', async () => {
    let count = 0;
    const app = makeApp({
      fetchImpl: async () => {
        count += 1;
        return new Response(null);
      },
    });
    await app.inject({ method: 'PUT', url: '/devices/ana/mode', payload: { mode: 'slow-ack', slowAckMs: 40 } });
    await deliver(app, 'ana', message());
    await app.close();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(count).toBe(0);
  });

  it('reads a blank or padded WEBHOOK_SECRET the same way the server does', () => {
    const serverSecrets = { ACK_SECRET: 'a', OPS_TOKEN: 't' };
    expect(loadGuestSimConfig({ WEBHOOK_SECRET: ' shared ' }).webhookSecret).toBe(
      loadConfig({ ...serverSecrets, WEBHOOK_SECRET: ' shared ' }).webhookSecret,
    );
    // A blank one counts as missing in both, so both refuse to start.
    for (const value of ['', '   ']) {
      expect(() => loadGuestSimConfig({ WEBHOOK_SECRET: value })).toThrow('WEBHOOK_SECRET');
      expect(() => loadConfig({ ...serverSecrets, WEBHOOK_SECRET: value })).toThrow('WEBHOOK_SECRET');
    }
    expect(loadGuestSimConfig({ WEBHOOK_SECRET: 'x', GUEST_PORT: '' }).port).toBe(4000);
  });

  it('loads config defaults and overrides', () => {
    expect(loadGuestSimConfig({ WEBHOOK_SECRET: 'x' })).toEqual({
      port: 4000,
      serverBaseUrl: 'http://localhost:3000',
      webhookSecret: 'x',
    });
    expect(
      loadGuestSimConfig({ GUEST_PORT: '4500', SERVER_BASE_URL: 'http://example.test', WEBHOOK_SECRET: 'x' }),
    ).toEqual({ port: 4500, serverBaseUrl: 'http://example.test', webhookSecret: 'x' });
  });

  it('a message with a channel is stored with it; a message without one has no channel key', async () => {
    const app = makeApp();
    await deliver(app, 'ana@example.com', { ...message('m1'), channel: 'sms' });
    await deliver(app, 'ana@example.com', message('m2'));
    const { inbox } = await readDevice(app);
    expect(inbox[0].channel).toBe('sms');
    expect(inbox[1]).not.toHaveProperty('channel');
  });

  it('a message with an unknown channel is refused with 400', async () => {
    const app = makeApp();
    const response = await deliver(app, 'ana@example.com', { ...message('m1'), channel: 'fax' });
    expect(response.statusCode).toBe(400);
  });
});
