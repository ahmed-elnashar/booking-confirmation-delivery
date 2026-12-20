// One command that tells the whole story: an offline guest, failed sends, the guest comes back, the
// confirmation arrives exactly once, and the code finds the booking. Everything runs in this process
// on free ports of 127.0.0.1, and every step is a real HTTP call.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGuestSim } from '../guest-sim/app';
import type { GuestSimConfig } from '../guest-sim/config';
import type { DeviceView } from '../guest-sim/devices';
import { loadConfig } from '../src/config';
import { randomSecretsEnv } from '../src/shared/secrets';
import { createDispatcher } from '../src/delivery/dispatcher';
import { buildServer } from '../src/server';
import { MemoryStore } from '../src/store';
import type { Config, DeliveryAttempt, DeliveryState } from '../src/types';

/** Short enough that the story takes seconds, long enough that each phase is visible. */
export const DEMO_TIMINGS = {
  tickMs: 100,
  ackTimeoutMs: 1500,
  sendTimeoutMs: 1000,
  backoffBaseMs: 300,
  backoffCapMs: 2000,
} satisfies Partial<Config>;

const STEP_TIMEOUT_MS = 15_000;
const POLL_MS = 100;
const OFFLINE_GUEST = 'ana@example.com';
const LOSE_ACK_GUEST = 'ben@example.com';

interface Timeline {
  status: DeliveryState;
  attempts: number;
  stuck: boolean;
  history: DeliveryAttempt[];
}

interface HttpResult<T> {
  status: number;
  body: T;
}

/** A step did not reach its expected state. The message says what was expected. */
class DemoError extends Error {}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs the demo and resolves true when every step reached its expected state, false otherwise.
 * It never throws: a failure is printed as one line. `print` is swappable so a test can keep quiet.
 */
export async function runDemo(print: (line: string) => void = console.log): Promise<boolean> {
  // The sim starts first and learns the server's address once the server listens. It reads it on
  // every call, so changing the field later is enough.
  // Fresh random secrets for this run only, shared by the server and the sim below.
  const baseConfig: Config = { ...loadConfig(randomSecretsEnv()), ...DEMO_TIMINGS, store: 'memory' };
  const simConfig: GuestSimConfig = {
    port: 0,
    serverBaseUrl: 'http://127.0.0.1:1',
    webhookSecret: baseConfig.webhookSecret,
  };
  const sim = buildGuestSim({ config: simConfig, logger: false });
  const store = new MemoryStore();
  let server: ReturnType<typeof buildServer> | null = null;
  let dispatcher: ReturnType<typeof createDispatcher> | null = null;

  try {
    const simUrl = await sim.listen({ port: 0, host: '127.0.0.1' });
    const config: Config = { ...baseConfig, guestBaseUrl: simUrl };
    server = buildServer({ config, store, logger: false });
    const serverUrl = await server.listen({ port: 0, host: '127.0.0.1' });
    simConfig.serverBaseUrl = serverUrl;
    dispatcher = createDispatcher({ store, config });
    dispatcher.start();

    print(`server    ${serverUrl}`);
    print(`guest-sim ${simUrl}`);
    await tellStory(serverUrl, simUrl, print);
    print('');
    print('DEMO OK');
    return true;
  } catch (err) {
    print('');
    print(err instanceof DemoError ? `DEMO FAILED: ${err.message}` : `DEMO FAILED: ${String(err)}`);
    return false;
  } finally {
    // Same order as src/shutdown.ts, without its wait for late acks (the story has ended by now):
    // stop sending, then stop taking requests, then the store.
    if (dispatcher) await dispatcher.stop();
    if (server) await server.close();
    await store.close();
    await sim.close();
  }
}

async function tellStory(serverUrl: string, simUrl: string, print: (line: string) => void): Promise<void> {
  async function call<T>(method: string, url: string, body?: object): Promise<HttpResult<T>> {
    const response = await fetch(url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
  }

  /** Calls, prints `METHOD path -> status json`, and fails the step on an unexpected status. */
  async function show<T>(method: string, url: string, expected: number, body?: object): Promise<T> {
    const result = await call<T>(method, url, body);
    const shortUrl = url.replace(serverUrl, '[server]').replace(simUrl, '[guest-sim]');
    print(`   ${method} ${shortUrl} -> ${result.status} ${JSON.stringify(result.body)}`);
    if (result.status !== expected) throw new DemoError(`${method} ${shortUrl} should answer ${expected}`);
    return result.body;
  }

  /** Polls until `check` returns a value, or fails the step after STEP_TIMEOUT_MS. */
  async function waitUntil<T>(expected: string, check: () => Promise<T | undefined>): Promise<T> {
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    for (;;) {
      const value = await check();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new DemoError(`expected ${expected} within ${STEP_TIMEOUT_MS / 1000} s`);
      await sleep(POLL_MS);
    }
  }

  const deviceUrl = (guest: string) => `${simUrl}/devices/${encodeURIComponent(guest)}`;
  const timelineUrl = (reservationId: string) => `${serverUrl}/bookings/${reservationId}/delivery`;
  const timeline = async (reservationId: string) => (await call<Timeline>('GET', timelineUrl(reservationId))).body;
  const device = async (guest: string) => (await call<DeviceView>('GET', deviceUrl(guest))).body;
  const step = (n: number, text: string) => print(`\n${n}. ${text}`);

  step(1, `Guest ${OFFLINE_GUEST} switches the phone off.`);
  await show('PUT', `${deviceUrl(OFFLINE_GUEST)}/mode`, 200, { mode: 'offline' });

  step(2, 'Book reservation R123 for that guest.');
  const booking = await show<Record<string, unknown>>('POST', `${serverUrl}/bookings`, 202, {
    reservationId: 'R123',
    guest: OFFLINE_GUEST,
  });
  if ('confirmationCode' in booking) throw new DemoError('the booking response to have no confirmation code');
  print('   No confirmation code in the response: the code only goes to the guest.');

  step(3, 'The server keeps trying, the phone is off. Watching the timeline for about 3 seconds:');
  const watchUntil = Date.now() + 3000;
  let printedUpTo = 0;
  await waitUntil('at least one failed send while the guest is offline', async () => {
    const { history } = await timeline('R123');
    for (const attempt of history.filter((a) => a.attempt > printedUpTo && a.outcome !== 'accepted')) {
      const detail = attempt.httpStatus === null ? (attempt.error ?? 'no answer') : `HTTP ${attempt.httpStatus}`;
      print(`   attempt ${attempt.attempt} at ${attempt.sentAt.slice(11, 23)}: ${attempt.outcome}, ${detail}`);
      printedUpTo = attempt.attempt;
    }
    return printedUpTo > 0 && Date.now() >= watchUntil ? true : undefined;
  });
  const offlineView = await timeline('R123');
  print(`   status ${offlineView.status}, attempts ${offlineView.attempts}, stuck ${offlineView.stuck}`);

  step(4, 'The guest switches the phone back on. The device tells the server, so it retries at once.');
  await show('PUT', `${deviceUrl(OFFLINE_GUEST)}/mode`, 200, { mode: 'online' });

  step(5, 'Wait for the ack.');
  const delivered = await waitUntil('R123 to be DELIVERED', async () => {
    const view = await timeline('R123');
    return view.status === 'DELIVERED' ? view : undefined;
  });
  print(`   R123 is DELIVERED after ${delivered.attempts} attempts.`);
  const anaPhone = await device(OFFLINE_GUEST);
  const received = anaPhone.inbox.find((item) => item.reservationId === 'R123');
  if (!received || anaPhone.displayed !== 1) throw new DemoError(`${OFFLINE_GUEST} to show R123 exactly once`);
  print(`   device: received ${anaPhone.received}, displayed ${anaPhone.displayed}, code ${received.confirmationCode}`);

  step(6, 'Look up the booking with the code the device got.');
  const found = await show<{ reservationId?: string }>('GET', `${serverUrl}/${received.confirmationCode}`, 200);
  if (found.reservationId !== 'R123') throw new DemoError('the code to find reservation R123');

  step(7, `Guest ${LOSE_ACK_GUEST} gets the message but every ack is lost on the way back.`);
  await show('PUT', `${deviceUrl(LOSE_ACK_GUEST)}/mode`, 200, { mode: 'lose-ack' });
  await show('POST', `${serverUrl}/bookings`, 202, { reservationId: 'R124', guest: LOSE_ACK_GUEST });
  const repeated = await waitUntil(`${LOSE_ACK_GUEST} to receive R124 at least 3 times`, async () => {
    const view = await device(LOSE_ACK_GUEST);
    return view.received >= 3 ? view : undefined;
  });
  const notYet = await timeline('R124');
  print(`   device: received ${repeated.received}, displayed ${repeated.displayed}; server status ${notYet.status}`);
  if (repeated.displayed !== 1) throw new DemoError(`${LOSE_ACK_GUEST} to display R124 once, not on every repeat`);
  if (notYet.status === 'DELIVERED') throw new DemoError('R124 not to be DELIVERED while acks are lost');
  print('   The guest saw it once: repeats carry the same messageId and the device drops them.');
  print('   Now the acks get through again.');
  await show('PUT', `${deviceUrl(LOSE_ACK_GUEST)}/mode`, 200, { mode: 'online' });
  // No online call to the server here (the device was never offline), so this waits for the next retry.
  const delivered124 = await waitUntil('R124 to be DELIVERED', async () => {
    const view = await timeline('R124');
    return view.status === 'DELIVERED' ? view : undefined;
  });
  const benPhone = await device(LOSE_ACK_GUEST);
  print(`   R124 is DELIVERED after ${delivered124.attempts} attempts.`);
  print(`   device: received ${benPhone.received}, displayed ${benPhone.displayed}`);
  if (benPhone.displayed !== 1) throw new DemoError(`${LOSE_ACK_GUEST} to still display R124 once`);

  step(8, 'Metrics.');
  const metrics = await show<{ delivered?: number; pending?: number; inFlight?: number }>(
    'GET',
    `${serverUrl}/metrics`,
    200,
  );
  if (metrics.delivered !== 2 || metrics.pending !== 0 || metrics.inFlight !== 0) {
    throw new DemoError('metrics to show 2 delivered and nothing open');
  }
}

// Only run when started as a script, so a test can import runDemo without starting it.
const startedAsScript =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (startedAsScript) {
  const ok = await runDemo();
  // fetch keeps idle connections open for a while, so exit explicitly instead of waiting for them.
  process.exit(ok ? 0 : 1);
}
