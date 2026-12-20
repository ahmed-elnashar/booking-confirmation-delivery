import { describe, expect, it } from 'vitest';
import { buildServer } from '../../src/server';
import { createEventBuffer } from '../../src/ops/events';
import { MemoryStore } from '../../src/store/memory-store';
import type { Config } from '../../src/types';
import { addDelivery } from '../unit/delivery-fixtures';
import { testConfig } from './helpers';

const TOKEN = 'ops-secret-token';
const NOW = Date.parse('2026-12-20T10:01:00.000Z');
const GUEST_URL = 'http://guest.test';

interface FakeCall {
  url: string;
  method: string;
  body: string | undefined;
}

/** A fake simulator. `answer` returns the response, or throws to act as unreachable. */
function fakeFetch(answer: (call: FakeCall) => Response) {
  const calls: FakeCall[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? 'GET', body: init?.body as string | undefined };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function app(options: { fetchImpl?: typeof fetch; config?: Partial<Config>; store?: MemoryStore } = {}) {
  const store = options.store ?? new MemoryStore();
  const server = buildServer({
    config: { ...testConfig, guestBaseUrl: GUEST_URL, opsToken: TOKEN, ...options.config },
    store,
    now: () => NOW,
    logger: false,
    fetchImpl: options.fetchImpl ?? fakeFetch(() => json({})).impl,
    events: createEventBuffer(),
  });
  return { server, store };
}

const auth = (token: string | null = TOKEN) => (token === null ? {} : { 'x-ops-token': token });

function expectNoCode(text: string) {
  expect(text).not.toContain('confirmationCode');
  expect(text).not.toMatch(/c000\d/);
  expect(text).not.toContain('ana@example.com');
}

describe('GET /ops/deliveries?all=true', () => {
  it('also lists DELIVERED ones, newest first, capped by limit', async () => {
    const { server, store } = app();
    await addDelivery(store, 1, { createdAt: '2026-12-20T10:00:01.000Z' });
    await addDelivery(store, 2, {
      createdAt: '2026-12-20T10:00:02.000Z',
      state: 'DELIVERED',
      deliveredAt: '2026-12-20T10:00:03.000Z',
    });
    await addDelivery(store, 3, { createdAt: '2026-12-20T10:00:03.000Z' });

    const all = await server.inject({ method: 'GET', url: '/ops/deliveries?all=true', headers: auth() });
    expect(all.statusCode).toBe(200);
    expect(all.json().deliveries.map((d: { messageId: string }) => d.messageId)).toEqual(['msg-3', 'msg-2', 'msg-1']);
    expectNoCode(all.body);

    const two = await server.inject({ method: 'GET', url: '/ops/deliveries?all=true&limit=2', headers: auth() });
    expect(two.json().deliveries).toHaveLength(2);

    const plain = await server.inject({ method: 'GET', url: '/ops/deliveries', headers: auth() });
    expect(plain.json().deliveries.map((d: { messageId: string }) => d.messageId)).toEqual(['msg-1', 'msg-3']);
  });

  it('never returns more than 50 by default or 200 at most', async () => {
    const { server, store } = app();
    for (let i = 1; i <= 210; i++) await addDelivery(store, i);
    const plain = await server.inject({ method: 'GET', url: '/ops/deliveries?all=true', headers: auth() });
    expect(plain.json().deliveries).toHaveLength(50);
    const big = await server.inject({ method: 'GET', url: '/ops/deliveries?all=true&limit=999', headers: auth() });
    expect(big.json().deliveries).toHaveLength(200);
  });
});

describe('GET /ops/deliveries/:messageId', () => {
  const deviceView = {
    guest: 'ana@example.com',
    mode: 'online',
    received: 5,
    displayed: 2,
    inbox: [
      { messageId: 'msg-1', confirmationCode: 'c0001', reservationId: 'R1', receivedCount: 3 },
      { messageId: 'other', confirmationCode: 'zzzzz', reservationId: 'R9', receivedCount: 2 },
    ],
  };

  it('needs the token', async () => {
    const { server, store } = app();
    await addDelivery(store, 1);
    expect((await server.inject({ method: 'GET', url: '/ops/deliveries/msg-1' })).statusCode).toBe(401);
  });

  it('answers the detail with the device numbers for this message, and no code or inbox', async () => {
    const fake = fakeFetch(() => json(deviceView));
    const { server, store } = app({ fetchImpl: fake.impl });
    await addDelivery(store, 1, {
      state: 'IN_FLIGHT',
      attempts: 1,
      leaseUntil: NOW + 3000,
      history: [
        {
          attempt: 1,
          sentAt: '2026-12-20T10:00:00.100Z',
          outcome: 'accepted',
          httpStatus: 200,
          latencyMs: 12,
          error: null,
        },
      ],
    });
    const response = await server.inject({ method: 'GET', url: '/ops/deliveries/msg-1', headers: auth() });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({
      messageId: 'msg-1',
      reservationId: 'R1',
      guest: 'a***@example.com',
      state: 'IN_FLIGHT',
      attempts: 1,
      nextAttemptAt: null,
      leaseUntil: new Date(NOW + 3000).toISOString(),
      deliveredAt: null,
      device: { mode: 'online', received: 3, displayed: 1 },
    });
    expect(body.history).toEqual([
      {
        attempt: 1,
        sentAt: '2026-12-20T10:00:00.100Z',
        outcome: 'accepted',
        httpStatus: 200,
        latencyMs: 12,
        error: null,
      },
    ]);
    expect(Object.keys(body.device).sort()).toEqual(['displayed', 'mode', 'received']);
    expectNoCode(response.body);
    expect(response.body).not.toContain('zzzzz');
    expect(fake.calls[0]?.url).toBe(`${GUEST_URL}/devices/ana%40example.com`);
  });

  it('answers device null when the simulator cannot be reached', async () => {
    const { server, store } = app({
      fetchImpl: fakeFetch(() => {
        throw new TypeError('fetch failed');
      }).impl,
    });
    await addDelivery(store, 1);
    const response = await server.inject({ method: 'GET', url: '/ops/deliveries/msg-1', headers: auth() });
    expect(response.json().device).toBeNull();
  });

  it('answers 404 for an unknown id', async () => {
    const { server } = app();
    const response = await server.inject({ method: 'GET', url: '/ops/deliveries/nope', headers: auth() });
    expect(response.statusCode).toBe(404);
  });
});

describe('POST /ops/devices/mode', () => {
  const post = (server: ReturnType<typeof app>['server'], payload: object, token: string | null = TOKEN) =>
    server.inject({ method: 'POST', url: '/ops/devices/mode', payload, headers: auth(token) });

  it('needs the token and does not call the simulator without it', async () => {
    const fake = fakeFetch(() => json({}));
    const { server } = app({ fetchImpl: fake.impl });
    expect((await post(server, { guest: 'ana@example.com', mode: 'offline' }, null)).statusCode).toBe(401);
    expect(fake.calls).toEqual([]);
  });

  it('sets the mode on the simulated device and answers with the masked guest', async () => {
    const fake = fakeFetch(() => json({ guest: 'ana@example.com', mode: 'offline', inbox: [] }));
    const { server } = app({ fetchImpl: fake.impl });
    const response = await post(server, { guest: 'ana@example.com', mode: 'offline' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ guest: 'a***@example.com', mode: 'offline' });
    expect(fake.calls).toEqual([
      { url: `${GUEST_URL}/devices/ana%40example.com/mode`, method: 'PUT', body: '{"mode":"offline"}' },
    ]);
    expectNoCode(response.body);
  });

  it('answers 502 when the simulator fails or cannot be reached', async () => {
    const down = app({ fetchImpl: fakeFetch(() => json({ error: 'x' }, 500)).impl });
    expect((await post(down.server, { guest: 'ana@example.com', mode: 'online' })).json()).toEqual({
      error: 'device_unreachable',
    });
    const gone = app({
      fetchImpl: fakeFetch(() => {
        throw new TypeError('fetch failed');
      }).impl,
    });
    const response = await post(gone.server, { guest: 'ana@example.com', mode: 'online' });
    expect(response.statusCode).toBe(502);
  });

  it('answers 400 for a mode it does not offer', async () => {
    const { server } = app();
    expect((await post(server, { guest: 'ana@example.com', mode: 'flaky' })).statusCode).toBe(400);
  });

  it('calls the simulator without a double slash when GUEST_BASE_URL ends in a slash', async () => {
    const fake = fakeFetch(() => json({ guest: 'ana@example.com', mode: 'offline', inbox: [] }));
    const { server } = app({ fetchImpl: fake.impl, config: { guestBaseUrl: `${GUEST_URL}/` } });
    expect((await post(server, { guest: 'ana@example.com', mode: 'offline' })).statusCode).toBe(200);
    expect(fake.calls.map((call) => call.url)).toEqual([`${GUEST_URL}/devices/ana%40example.com/mode`]);
  });
});

describe('GET /ops/events', () => {
  it('answers 401 without the token', async () => {
    const { server } = app();
    expect((await server.inject({ method: 'GET', url: '/ops/events' })).statusCode).toBe(401);
  });

  it('answers 503 when ops is off', async () => {
    const { server } = app({ config: { opsToken: '' } });
    expect((await server.inject({ method: 'GET', url: '/ops/events', headers: auth() })).statusCode).toBe(503);
  });

  it('streams buffered and new events, and closing the app ends the stream', async () => {
    const events = createEventBuffer();
    events.push({ time: '2026-12-20T10:00:00.000Z', level: 'info', msg: 'before' });
    const server = buildServer({
      config: { ...testConfig, opsToken: TOKEN },
      store: new MemoryStore(),
      logger: false,
      events,
    });
    const pending = server.inject({ method: 'GET', url: '/ops/events', headers: auth() });
    // Let the handler subscribe before the next event and the close.
    await new Promise((resolve) => setTimeout(resolve, 20));
    events.push({ time: '2026-12-20T10:00:01.000Z', level: 'info', msg: 'after' });
    await server.close();
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    const data = response.body
      .split('\n\n')
      .filter((chunk) => chunk.startsWith('data: '))
      .map((chunk) => JSON.parse(chunk.slice(6)) as { id: number; msg: string });
    expect(data.map((e) => [e.id, e.msg])).toEqual([
      [1, 'before'],
      [2, 'after'],
    ]);
  });
});

describe('GET /console', () => {
  it('serves the page as HTML without a token and without storing one', async () => {
    const { server } = app();
    const response = await server.inject({ method: 'GET', url: '/console' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toContain('<svg');
    for (const banned of ['localStorage', 'sessionStorage', 'innerHTML', 'document.cookie', 'EventSource(']) {
      expect(response.body).not.toContain(banned);
    }
  });

  it('does not count as a failed lookup', async () => {
    const { server } = app({ config: { lookupMissLimit: 1 } });
    for (let i = 0; i < 3; i++) {
      expect((await server.inject({ method: 'GET', url: '/console' })).statusCode).toBe(200);
    }
    // One miss is allowed, so the first unknown code is still a 404, not a 429.
    expect((await server.inject({ method: 'GET', url: '/zzzzz' })).statusCode).toBe(404);
  });
});
