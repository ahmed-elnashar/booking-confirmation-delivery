import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildGuestSim } from '../../guest-sim/app';
import type { GuestSimConfig } from '../../guest-sim/config';
import type { DeviceMode, DeviceView } from '../../guest-sim/devices';
import { loadConfig } from '../../src/config';
import { createDispatcher, type Dispatcher, type DispatcherLog } from '../../src/delivery/dispatcher';
import { buildServer } from '../../src/server';
import { randomSecretsEnv } from '../../src/shared/secrets';
import { FileStore, MemoryStore } from '../../src/store';
import type { Config, DeliveryAttempt, DeliveryState, Store } from '../../src/types';
import type { ReconcileSnapshot } from '../../src/reconcile';
import type { Booking, Channel } from '../../src/types';

/** Short timings so retries happen within milliseconds. */
export const E2E_TIMINGS = {
  tickMs: 10,
  ackTimeoutMs: 200,
  sendTimeoutMs: 100,
  backoffBaseMs: 20,
  backoffCapMs: 100,
} satisfies Partial<Config>;

export interface StackOptions {
  store?: 'memory' | 'file';
  /** Server settings on top of the defaults and E2E_TIMINGS. */
  config?: Partial<Config>;
  /** The guest-sim's webhook secret. Defaults to the server's, set another one to break signatures. */
  simWebhookSecret?: string;
  /** The dispatcher's random(), to pin the backoff. */
  random?: () => number;
}

/** GET /bookings/:reservationId/delivery */
export interface DeliveryView {
  reservationId: string;
  messageId: string;
  status: DeliveryState;
  attempts: number;
  stuck: boolean;
  createdAt: string;
  deliveredAt: string | null;
  nextAttemptAt: string | null;
  history: DeliveryAttempt[];
  /** Only there after a contact change made after a send. */
  sendsToOldContacts?: number;
  /** Only there once an ack for a send to an old contact was ignored. */
  ignoredAcks?: number;
}

export interface LogLine {
  level: 'info' | 'warn' | 'error';
  obj: object;
  msg: string;
}

interface ServerSide {
  app: FastifyInstance;
  store: Store;
  dispatcher: Dispatcher;
  url: string;
}

export interface Stack {
  readonly config: Config;
  readonly serverUrl: string;
  /** Every line the dispatcher logged, across restarts. */
  readonly logs: LogLine[];
  book(reservationId: string, guest: string): Promise<void>;
  /** POST /bookings with a channel. Expects 202. */
  bookContact(reservationId: string, guest: string, channel: Channel): Promise<void>;
  /** PUT /bookings/:reservationId/contact. Any status is returned, not thrown. */
  changeContact(
    reservationId: string,
    guest: string,
    channel: Channel,
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Every device the simulator knows. */
  devices(): Promise<DeviceView[]>;
  /** What the store of the running server holds now, in the shape reconcile() wants. */
  snapshot(): Promise<ReconcileSnapshot>;
  device(guest: string): Promise<DeviceView>;
  setMode(guest: string, mode: DeviceMode, options?: { dropRate?: number; slowAckMs?: number }): Promise<void>;
  delivery(reservationId: string): Promise<DeliveryView>;
  /** POST /acks by hand. */
  postAck(body: object): Promise<Response>;
  /** Polls until the predicate is true. Throws after timeoutMs. */
  waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, what?: string): Promise<void>;
  /** Stops the server, the dispatcher and the store, then starts new ones on the same file. FileStore only. */
  restartServer(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * The real server, the real guest-sim and the dispatcher, talking over real HTTP on 127.0.0.1 with
 * random free ports.
 */
export async function startStack(options: StackOptions = {}): Promise<Stack> {
  const kind = options.store ?? 'memory';
  const dir = kind === 'file' ? await mkdtemp(path.join(os.tmpdir(), 'bcd-e2e-')) : null;
  const logs: LogLine[] = [];
  const logAt =
    (level: LogLine['level']) =>
    (obj: object, msg: string): void => {
      logs.push({ level, obj, msg });
    };
  const log: DispatcherLog = { info: logAt('info'), warn: logAt('warn'), error: logAt('error') };

  // The two sides need each other's address. The sim starts first; its serverBaseUrl is filled in
  // once the server listens. The sim reads it on every call, so a restarted server on a new port
  // is picked up too.
  // Fresh random secrets per stack, shared by the server and the sim: no test leans on a known value.
  const baseConfig: Config = { ...loadConfig(randomSecretsEnv()), ...E2E_TIMINGS, store: kind, ...options.config };
  const simConfig: GuestSimConfig = {
    port: 0,
    serverBaseUrl: 'http://127.0.0.1:1',
    webhookSecret: options.simWebhookSecret ?? baseConfig.webhookSecret,
  };
  const sim = buildGuestSim({ config: simConfig, logger: false });
  const simUrl = await sim.listen({ port: 0, host: '127.0.0.1' });

  const config: Config = {
    ...baseConfig,
    guestBaseUrl: simUrl,
    dataFile: dir ? path.join(dir, 'store.json') : baseConfig.dataFile,
  };

  async function startServerSide(): Promise<ServerSide> {
    const store = kind === 'file' ? await FileStore.open({ file: config.dataFile }) : new MemoryStore();
    const app = buildServer({ config, store, logger: false });
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    simConfig.serverBaseUrl = url;
    const dispatcher = createDispatcher({ store, config, log, random: options.random });
    dispatcher.start();
    return { app, store, dispatcher, url };
  }

  // A quick stop for tests, not the graceful order of src/shutdown.ts: a restart test does not need
  // to wait for acks, nothing is lost either way.
  async function stopServerSide(side: ServerSide): Promise<void> {
    await side.app.close();
    await side.dispatcher.stop();
    await side.store.close();
  }

  let server = await startServerSide();
  let stopped = false;

  async function request<T>(url: string, init?: RequestInit, expected = 200): Promise<T> {
    const response = await fetch(url, init);
    const text = await response.text();
    if (response.status !== expected) {
      throw new Error(`${init?.method ?? 'GET'} ${url}: expected ${expected}, got ${response.status} ${text}`);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }
  const jsonInit = (method: string, body: object): RequestInit => ({
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const deviceUrl = (guest: string) => `${simUrl}/devices/${encodeURIComponent(guest)}`;

  return {
    config,
    get serverUrl() {
      return server.url;
    },
    logs,

    async book(reservationId, guest) {
      await request(`${server.url}/bookings`, jsonInit('POST', { reservationId, guest }), 202);
    },

    async bookContact(reservationId, guest, channel) {
      await request(`${server.url}/bookings`, jsonInit('POST', { reservationId, guest, channel }), 202);
    },

    async changeContact(reservationId, guest, channel) {
      const url = `${server.url}/bookings/${encodeURIComponent(reservationId)}/contact`;
      const response = await fetch(url, jsonInit('PUT', { guest, channel }));
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    },

    devices: async () => (await request<{ devices: DeviceView[] }>(`${simUrl}/devices`)).devices,

    async snapshot() {
      // The store has no list of bookings: every delivery names its booking, and both are one write.
      const deliveries = await server.store.listDeliveries();
      const found = await Promise.all(deliveries.map((d) => server.store.getByReservation(d.reservationId)));
      return { bookings: found.filter((b): b is Booking => b !== null), deliveries };
    },

    device: (guest) => request<DeviceView>(deviceUrl(guest)),

    async setMode(guest, mode, modeOptions = {}) {
      await request(`${deviceUrl(guest)}/mode`, jsonInit('PUT', { mode, ...modeOptions }));
    },

    delivery: (reservationId) =>
      request<DeliveryView>(`${server.url}/bookings/${encodeURIComponent(reservationId)}/delivery`),

    postAck: (body) => fetch(`${server.url}/acks`, jsonInit('POST', body)),

    async waitFor(predicate, timeoutMs, what = 'condition') {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (await predicate()) return;
        if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
        await sleep(20);
      }
    },

    async restartServer() {
      if (kind !== 'file') throw new Error('restartServer needs the file store');
      await stopServerSide(server);
      server = await startServerSide();
    },

    async stop() {
      // Tests stop the stack themselves and afterEach stops it again in case a test failed early.
      if (stopped) return;
      stopped = true;
      await stopServerSide(server);
      await sim.close();
      if (dir) await rm(dir, { recursive: true, force: true });
    },
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
