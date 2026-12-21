import type { FastifyInstance } from 'fastify';
import { loadConfig } from '../../src/config';
import { buildServer } from '../../src/server';
import { MemoryStore } from '../../src/store/memory-store';
import type { Config, Store } from '../../src/types';
import { TEST_SECRETS } from '../secrets';
import { createDispatcher } from '../../src/delivery/dispatcher';
import type { EventBuffer } from '../../src/ops/events';
import { makeAckToken, signBody } from '../../src/shared/signing';
import type { Booking, Channel, Delivery } from '../../src/types';

export const testConfig = { ...loadConfig(TEST_SECRETS), store: 'memory' as const };

export function makeApp(
  options: { store?: Store; generateCode?: () => string; now?: () => number; config?: Partial<Config> } = {},
) {
  const store = options.store ?? new MemoryStore();
  const app = buildServer({
    config: { ...testConfig, ...options.config },
    store,
    generateCode: options.generateCode,
    now: options.now,
    logger: false,
  });
  return { app, store };
}

export function postBooking(app: FastifyInstance, body: unknown) {
  return app.inject({ method: 'POST', url: '/bookings', payload: body as object });
}

/** A code generator that hands out the given codes in order and fails loudly when it runs out. */
export function codes(...list: string[]): () => string {
  let i = 0;
  return () => {
    const code = list[i++];
    if (code === undefined) throw new Error('test code generator ran out of codes');
    return code;
  };
}

/** One message the fake device got from the real dispatcher, with the address it was sent to. */
export interface SentMessage {
  guest: string;
  messageId: string;
  attempt: number;
  ackToken: string;
  channel?: Channel;
  confirmationCode: string;
}

export const STORY_START = Date.parse('2026-12-20T17:00:00.000Z');
/** random() is 0.5 in the story, so the first backoff is half of BACKOFF_BASE_MS. */
export const STORY_FIRST_BACKOFF = 250;
const STORY_GUEST_URL = 'http://guest.test';

/**
 * The real routes and the real dispatcher on one store, with a fake device behind fetch and a
 * clock the test moves. Like test/unit/dispatcher.test.ts, but over the HTTP routes too.
 */
export function storyHarness(
  options: {
    store?: MemoryStore;
    /** How the device answers a send. 503 by default: the device cannot be reached. */
    answer?: (message: SentMessage) => Response | Promise<Response>;
    /** What the device says to the ops detail view. */
    deviceView?: (guest: string) => Response;
    logWrite?: (line: string) => void;
    events?: EventBuffer;
  } = {},
) {
  const store = options.store ?? new MemoryStore();
  const answer = options.answer ?? (() => new Response(null, { status: 503 }));
  const config: Config = {
    ...testConfig,
    guestBaseUrl: STORY_GUEST_URL,
    ackTimeoutMs: 3_000,
    backoffBaseMs: 500,
    backoffCapMs: 30_000,
    alertAfterAttempts: 10,
  };
  let clock = STORY_START;
  const now = () => clock;
  let codeCount = 0;
  // Letters that are not hex, so a code can never show up by chance inside a messageId.
  const generateCode = () => `zqx${String(++codeCount).padStart(2, '0')}`;
  const sent: SentMessage[] = [];
  const deviceCalls: string[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const parts = url.pathname.split('/');
    const guest = decodeURIComponent(parts[2] ?? '');
    if (parts[3] === 'inbox') {
      const message = { guest, ...(JSON.parse(init?.body as string) as Omit<SentMessage, 'guest'>) };
      sent.push(message);
      return answer(message);
    }
    deviceCalls.push(guest);
    return options.deviceView ? options.deviceView(guest) : new Response(null, { status: 503 });
  }) as typeof fetch;

  const app = buildServer({
    config,
    store,
    generateCode,
    now,
    logger: options.logWrite !== undefined,
    logWrite: options.logWrite,
    events: options.events,
    fetchImpl,
  });
  // As in src/main.ts: the dispatcher logs through the app's logger.
  const dispatcher = createDispatcher({ store, config, fetchImpl, now, random: () => 0.5, log: app.log });

  const json = (method: 'POST' | 'PUT', url: string, payload: unknown) =>
    app.inject({ method, url, payload: payload as object });
  const opsHeaders = { 'x-ops-token': config.opsToken };

  return {
    app,
    store,
    config,
    dispatcher,
    sent,
    /** The guests the ops detail view asked the device about. */
    deviceCalls,
    now,
    advance: (ms: number) => (clock += ms),
    /** One tick, then wait until the sends it started are recorded. stop() waits for open sends. */
    async tickAndSettle() {
      await dispatcher.tick();
      await dispatcher.stop();
    },
    book: (reservationId: string, guest: string, channel?: Channel) =>
      json('POST', '/bookings', { reservationId, guest, ...(channel ? { channel } : {}) }),
    changeContact: (reservationId: string, body: unknown) =>
      json('PUT', `/bookings/${encodeURIComponent(reservationId)}/contact`, body),
    ack: (messageId: string, ackToken: string) => json('POST', '/acks', { messageId, ackToken }),
    /** The token the server put into send number `attempt`. */
    tokenOf: (messageId: string, attempt: number) => makeAckToken(config.ackSecret, messageId, attempt),
    timeline: (reservationId: string) =>
      app.inject({ method: 'GET', url: `/bookings/${encodeURIComponent(reservationId)}/delivery` }),
    lookup: (code: string) => app.inject({ method: 'GET', url: `/${code}` }),
    /** The "I am online" call as the device makes it. */
    online(guest: string) {
      const body = JSON.stringify({ guest, sentAt: new Date(clock).toISOString() });
      return app.inject({
        method: 'POST',
        url: `/devices/${encodeURIComponent(guest)}/online`,
        headers: { 'content-type': 'application/json', 'x-signature': signBody(config.webhookSecret, body) },
        payload: body,
      });
    },
    ops: (method: 'GET' | 'POST', url: string) => app.inject({ method, url, headers: opsHeaders }),
    /** The real state, read past any read method a test subclass overrides. */
    async real(reservationId: string): Promise<{ booking: Booking | null; delivery: Delivery | null }> {
      return {
        booking: await MemoryStore.prototype.getByReservation.call(store, reservationId),
        delivery: await MemoryStore.prototype.getDeliveryByReservation.call(store, reservationId),
      };
    },
    async close() {
      await dispatcher.stop();
      await app.close();
    },
  };
}

export type StoryHarness = ReturnType<typeof storyHarness>;
