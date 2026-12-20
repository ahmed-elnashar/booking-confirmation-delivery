// `npm run chaos`: how fast is delivery really, under failure, and do the books still add up after?
// One process runs the server (with a real FileStore, or a PgStore with CHAOS_STORE=pg), the
// dispatcher and the guest-sim on free ports of 127.0.0.1. Every step is a real HTTP call. It ends
// with the reconciliation check.

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGuestSim } from '../guest-sim/app';
import type { GuestSimConfig } from '../guest-sim/config';
import type { DeviceMode, DeviceView } from '../guest-sim/devices';
import { DEFAULT_DATABASE_URL, loadConfig } from '../src/config';
import { createDispatcher } from '../src/delivery/dispatcher';
import { reconcile, type ReconcileResult, type ReconcileSnapshot } from '../src/reconcile';
import { buildServer } from '../src/server';
import { readNumber, readString, type Env } from '../src/shared/env';
import { nearestRank } from '../src/shared/percentiles';
import { randomSecretsEnv } from '../src/shared/secrets';
import { FileStore, loadPgStore } from '../src/store';
import type { PgStore } from '../src/store/pg-store';
import type { Config } from '../src/types';
import { formatResult, readStoreFile } from './reconcile';

/** The demo timings: retries within seconds, so a run of 20 s shows many of them. */
export const CHAOS_TIMINGS = {
  tickMs: 100,
  ackTimeoutMs: 1500,
  sendTimeoutMs: 1000,
  backoffBaseMs: 300,
  backoffCapMs: 2000,
} satisfies Partial<Config>;

const MODES: DeviceMode[] = ['online', 'offline', 'flaky', 'lose-ack', 'slow-ack'];
const MODE_EVERY_MS = 500;
const DROP_RATE = 0.5;
const SLOW_ACK_MAX_MS = 2500;
const BASELINE_IN_FLIGHT = 10;
const BASELINE_TIMEOUT_MS = 60_000;
const RECOVERY_TIMEOUT_MS = 120_000;
const POLL_MS = 100;

export interface ChaosOptions {
  bookings: number;
  guests: number;
  seconds: number;
  seed: number;
  baseline: number;
  /**
   * Folder for the store file. By default a fresh temp folder that is removed at the end. A folder
   * given here is kept, so the caller can read the file afterwards.
   */
  dataDir?: string;
  /** 'file' (default) or 'pg'. With 'pg' the run uses a fresh schema in `databaseUrl`, dropped at the end. */
  store?: 'file' | 'pg';
  /** Only used with store 'pg'. Default: the DATABASE_URL default of the server. */
  databaseUrl?: string;
}

export function chaosOptionsFromEnv(env: Env = process.env): ChaosOptions {
  const store = readString(env, 'CHAOS_STORE', 'file');
  if (store !== 'file' && store !== 'pg') throw new Error(`CHAOS_STORE must be "file" or "pg", got "${store}"`);
  return {
    bookings: readNumber(env, 'CHAOS_BOOKINGS', 500, { integer: true, min: 1 }),
    guests: readNumber(env, 'CHAOS_GUESTS', 20, { integer: true, min: 1 }),
    seconds: readNumber(env, 'CHAOS_SECONDS', 20, { min: 1 }),
    seed: readNumber(env, 'CHAOS_SEED', 1, { integer: true }),
    baseline: readNumber(env, 'CHAOS_BASELINE', 100, { integer: true }),
    store,
    ...(store === 'pg' ? { databaseUrl: readString(env, 'DATABASE_URL', DEFAULT_DATABASE_URL) } : {}),
  };
}

export interface Spread {
  p50: number;
  p95: number;
  max: number;
}

export interface PhaseReport {
  bookings: number;
  delivered: number;
  deliveryRatePercent: number;
  /** deliveredAt minus the booking's createdAt. Null when nothing was delivered. */
  timeToDeliveredMs: Spread | null;
  attemptsPerDelivery: Spread | null;
  devicesReceived: number;
  devicesDisplayed: number;
  /**
   * Deliveries that needed ALERT_AFTER_ATTEMPTS sends or more, so they raised the stuck alert at some
   * point. Counted from `attempts`: the stuck flag itself is cleared by the ack.
   */
  reachedStuckAlert: number;
  wallClockMs: number;
}

export interface ChaosReport {
  ok: boolean;
  /** Why the run failed, null when it did not. */
  reason: string | null;
  options: ChaosOptions;
  /** A hash of the applied mode schedule. The same seed gives the same value. */
  scheduleFingerprint: string | null;
  modeChanges: Record<DeviceMode, number>;
  baseline: PhaseReport | null;
  chaos: PhaseReport | null;
  undeliveredWhenChaosEnded: number | null;
  recoveryMs: number | null;
  reconcile: ReconcileResult | null;
}

/** An expected step did not happen. The message says which. */
class ChaosError extends Error {}

/** Small seeded generator. Enough to pick modes, and the same seed gives the same sequence. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function spread(values: number[]): Spread | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: nearestRank(sorted, 50), p95: nearestRank(sorted, 95), max: sorted.at(-1)! };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
const sleepUntil = (at: number) => sleep(at - Date.now());

/**
 * Runs the whole chaos run and returns the report. It never throws: a failure is in `reason` and in
 * the last printed line. `print` is swappable so a test can collect the lines.
 */
export async function runChaos(
  options: ChaosOptions,
  print: (line: string) => void = console.log,
): Promise<ChaosReport> {
  const report: ChaosReport = {
    ok: false,
    reason: null,
    options: { ...options },
    scheduleFingerprint: null,
    modeChanges: { online: 0, offline: 0, flaky: 0, 'lose-ack': 0, 'slow-ack': 0 },
    baseline: null,
    chaos: null,
    undeliveredWhenChaosEnded: null,
    recoveryMs: null,
    reconcile: null,
  };
  const ownDir = options.dataDir === undefined;
  let dir: string | null = options.dataDir ?? null;
  // Scheduled bookings and mode changes check this, so nothing new starts once the run is stopping.
  let stopping = false;
  const storeKind = options.store ?? 'file';

  // Fresh random secrets for this run only, shared by the server and the sim below.
  const baseConfig: Config = { ...loadConfig(randomSecretsEnv()), ...CHAOS_TIMINGS, store: storeKind };
  const databaseUrl = options.databaseUrl ?? baseConfig.databaseUrl;
  let pgSchema: string | null = null;
  const simConfig: GuestSimConfig = {
    port: 0,
    serverBaseUrl: 'http://127.0.0.1:1',
    webhookSecret: baseConfig.webhookSecret,
  };
  const sim = buildGuestSim({ config: simConfig, logger: false });
  let store: FileStore | PgStore | null = null;
  let pgStore: PgStore | null = null;
  let server: ReturnType<typeof buildServer> | null = null;
  let dispatcher: ReturnType<typeof createDispatcher> | null = null;
  let dispatcherStopped = false;

  try {
    let dataFile = baseConfig.dataFile;
    if (storeKind === 'file') {
      dir ??= await mkdtemp(path.join(os.tmpdir(), 'bcd-chaos-'));
      dataFile = path.join(dir, 'store.json');
    }
    const simUrl = await sim.listen({ port: 0, host: '127.0.0.1' });
    const config: Config = { ...baseConfig, guestBaseUrl: simUrl, dataFile };
    if (storeKind === 'pg') {
      const { PgStore } = await loadPgStore();
      pgSchema = `chaos_${randomUUID().replaceAll('-', '')}`;
      store = pgStore = await PgStore.open({ connectionString: databaseUrl, schema: pgSchema });
    } else {
      store = await FileStore.open({ file: dataFile });
    }
    server = buildServer({ config, store, logger: false });
    const serverUrl = await server.listen({ port: 0, host: '127.0.0.1' });
    simConfig.serverBaseUrl = serverUrl;
    dispatcher = createDispatcher({ store, config });
    dispatcher.start();

    const http = httpClient(serverUrl, simUrl);
    const { bookings, guests, seconds, seed, baseline } = options;
    print(`server    ${serverUrl}`);
    print(`guest-sim ${simUrl}`);
    if (storeKind === 'pg') {
      print('store     PgStore in a fresh Postgres schema, dropped at the end, every write is a real SQL write');
    } else {
      const where = ownDir ? 'a fresh temp folder, removed at the end' : dataFile;
      print(`store     FileStore in ${where}, every write is a real file write`);
    }
    print(`settings  baseline ${baseline}, bookings ${bookings}, guests ${guests}, seconds ${seconds}, seed ${seed}`);

    const baseGuests = guestNames('base', guests);
    const chaosGuests = guestNames('chaos', guests);
    const baseRefs = refs('base', baseline, baseGuests);
    const chaosRefs = refs('chaos', bookings, chaosGuests);

    // 1. Baseline: a healthy network, at most BASELINE_IN_FLIGHT bookings in flight at a time.
    print('');
    print(`1. Baseline: ${baseline} bookings, every device online.`);
    await Promise.all(baseGuests.map((guest) => http.setMode(guest, 'online')));
    const baselineStart = Date.now();
    let next = 0;
    const worker = async () => {
      while (next < baseRefs.length && !stopping) await http.book(baseRefs[next++]!);
    };
    await Promise.all(Array.from({ length: Math.min(BASELINE_IN_FLIGHT, baseRefs.length) }, worker));
    await http.waitDelivered(baseline, BASELINE_TIMEOUT_MS, 'the baseline');
    const baselineMs = Date.now() - baselineStart;
    print(`   all ${baseline} DELIVERED after ${baselineMs} ms`);

    // 2. Chaos: bookings spread evenly over the window while every device's mode keeps changing.
    print('');
    print(`2. Chaos: ${bookings} bookings over ${seconds} s, ${guests} guests, a new mode every ${MODE_EVERY_MS} ms.`);
    const random = mulberry32(seed);
    const windowMs = seconds * 1000;
    const gapMs = windowMs / bookings;
    const fingerprint = new Fingerprint();
    const chaosStart = Date.now();
    const booked = Promise.all(
      chaosRefs.map(async (ref, i) => {
        await sleepUntil(chaosStart + i * gapMs);
        if (!stopping) await http.book(ref);
      }),
    );
    const modesApplied = (async () => {
      for (let tick = 0; tick * MODE_EVERY_MS < windowMs; tick++) {
        await sleepUntil(chaosStart + tick * MODE_EVERY_MS);
        if (stopping) return;
        // Every draw happens here, in a fixed order, before any await. So the schedule depends on
        // the seed only, not on how fast the HTTP calls answer.
        const changes = chaosGuests.map((guest) => ({
          guest,
          mode: MODES[Math.floor(random() * MODES.length)]!,
          slowAckMs: Math.floor(random() * (SLOW_ACK_MAX_MS + 1)),
        }));
        for (const change of changes) {
          fingerprint.add(`${tick} ${change.guest} ${change.mode} ${change.slowAckMs}`);
          report.modeChanges[change.mode] += 1;
        }
        await Promise.all(
          changes.map((c) => http.setMode(c.guest, c.mode, { dropRate: DROP_RATE, slowAckMs: c.slowAckMs })),
        );
      }
    })();
    await Promise.all([booked, modesApplied]);
    await sleepUntil(chaosStart + windowMs);
    const chaosMs = Date.now() - chaosStart;
    const total = baseline + bookings;
    const atChaosEnd = await http.metrics();
    report.undeliveredWhenChaosEnded = total - atChaosEnd.delivered;
    report.scheduleFingerprint = fingerprint.value();
    print(`   ${report.undeliveredWhenChaosEnded} of ${bookings} bookings not DELIVERED yet when chaos ended`);
    print(`   mode changes: ${MODES.map((mode) => `${mode} ${report.modeChanges[mode]}`).join(', ')}`);
    print(`   schedule fingerprint ${report.scheduleFingerprint} (the same seed gives the same one)`);

    // 3. Recovery: everyone back online, then wait for the last delivery.
    print('');
    print(`3. Recovery: every device online, waiting up to ${RECOVERY_TIMEOUT_MS / 1000} s.`);
    const recoveryStart = Date.now();
    await Promise.all(chaosGuests.map((guest) => http.setMode(guest, 'online')));
    await http.waitDelivered(total, RECOVERY_TIMEOUT_MS, 'recovery');
    report.recoveryMs = Date.now() - recoveryStart;
    print(`   all ${total} DELIVERED ${report.recoveryMs} ms after recovery started`);

    // Nothing may change under the check below, so no more sends from here on.
    await dispatcher.stop();
    dispatcherStopped = true;
    const snapshot = pgStore ? await pgStore.snapshot() : await readStoreFile(dataFile);
    const devices = await http.devices();

    // 4. Report.
    report.baseline = phaseReport('base-', baseGuests, snapshot, devices, baselineMs, baseConfig.alertAfterAttempts);
    report.chaos = phaseReport('chaos-', chaosGuests, snapshot, devices, chaosMs, baseConfig.alertAfterAttempts);
    print('');
    print('4. Report');
    for (const line of reportTable(report.baseline, report.chaos)) print(`   ${line}`);
    print(`   undelivered when chaos ended: ${report.undeliveredWhenChaosEnded}`);
    print(`   recovery wall clock: ${report.recoveryMs} ms`);
    print('   Percentiles use the nearest-rank method: the value at rank ceil(p / 100 * n) of the sorted list.');
    print('   The chaos percentiles mostly measure how long this script kept devices unreachable, not the');
    print('   speed of the server. The baseline is the number for a healthy network.');
    print(`   The mode schedule and the slow-ack values come from seed ${seed}. The flaky drops of the devices`);
    print('   and the backoff jitter of the server stay random, so two runs with one seed still differ a little.');

    // 5. Reconcile the stored data against what the devices show.
    print('');
    print(`5. Reconcile the ${storeKind === 'pg' ? 'database' : 'store file'} with the device views`);
    report.reconcile = reconcile(snapshot, devices);
    for (const line of formatResult(report.reconcile)) print(`   ${line}`);
    print(
      report.reconcile.ok
        ? '   RECONCILE OK: 0 problems'
        : `   RECONCILE FAILED: ${report.reconcile.problems.length} problems`,
    );

    // 6. Verdict.
    const reasons: string[] = [];
    if (report.reconcile.counts.delivered !== total || report.reconcile.counts.bookings !== total) {
      reasons.push(`${total - report.reconcile.counts.delivered} of ${total} bookings are not DELIVERED`);
    }
    if (!report.reconcile.ok) reasons.push(`reconcile found ${report.reconcile.problems.length} problems`);
    const notOnce = guestsNotShownExactlyOnce(snapshot, devices);
    if (notOnce.length > 0) reasons.push(`${notOnce.length} devices do not show each confirmation exactly once`);
    if (reasons.length > 0) throw new ChaosError(reasons.join('; '));
    report.ok = true;
  } catch (err) {
    report.reason = err instanceof ChaosError ? err.message : String(err);
  } finally {
    stopping = true;
    try {
      if (dispatcher && !dispatcherStopped) await dispatcher.stop();
      // The sim first: closing it clears its slow-ack timers, so no ack arrives at a closed server.
      await sim.close();
      if (server) await server.close();
      if (store) await store.close();
      if (pgSchema) await dropSchema(databaseUrl, pgSchema);
      if (dir && ownDir) await rm(dir, { recursive: true, force: true });
    } catch (err) {
      if (report.ok) report.reason = `stopping failed: ${String(err)}`;
      report.ok = false;
    }
  }

  print('');
  print(report.ok ? 'CHAOS OK' : `CHAOS FAILED: ${report.reason}`);
  return report;
}

async function dropSchema(connectionString: string, schema: string): Promise<void> {
  // Only reached with CHAOS_STORE=pg, so `pg` is loaded here and not at the top.
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await client.end();
  }
}

interface BookingRef {
  reservationId: string;
  guest: string;
}

function guestNames(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}@example.com`);
}

/** Bookings go round-robin over the guests, so each guest gets an even share. */
function refs(prefix: string, count: number, guests: string[]): BookingRef[] {
  return Array.from({ length: count }, (_, i) => ({
    reservationId: `${prefix}-${String(i + 1).padStart(5, '0')}`,
    guest: guests[i % guests.length]!,
  }));
}

function httpClient(serverUrl: string, simUrl: string) {
  const short = (url: string) => url.replace(serverUrl, '[server]').replace(simUrl, '[guest-sim]');

  /** Fails on any other status. Never quotes the body: device views carry confirmation codes. */
  async function request<T>(method: string, url: string, expected: number, body?: object): Promise<T> {
    const response = await fetch(url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    if (response.status !== expected) {
      throw new ChaosError(`${method} ${short(url)} answered ${response.status}, expected ${expected}`);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  const deviceUrl = (guest: string) => `${simUrl}/devices/${encodeURIComponent(guest)}`;
  const metrics = () => request<{ delivered: number }>('GET', `${serverUrl}/metrics`, 200);

  return {
    metrics,
    book: (ref: BookingRef) => request('POST', `${serverUrl}/bookings`, 202, ref),
    devices: async () => (await request<{ devices: DeviceView[] }>('GET', `${simUrl}/devices`, 200)).devices,

    async setMode(guest: string, mode: DeviceMode, extra: { dropRate?: number; slowAckMs?: number } = {}) {
      const view = await request<DeviceView>('PUT', `${deviceUrl(guest)}/mode`, 200, { mode, ...extra });
      if (view.mode !== mode) throw new ChaosError(`the device of ${guest} is ${view.mode}, expected ${mode}`);
    },

    /** Polls /metrics until `count` deliveries are DELIVERED. */
    async waitDelivered(count: number, timeoutMs: number, what: string) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const { delivered } = await metrics();
        if (delivered >= count) return;
        if (Date.now() > deadline) {
          throw new ChaosError(
            `${count - delivered} of ${count} bookings not DELIVERED ${timeoutMs / 1000} s into ${what}`,
          );
        }
        await sleep(POLL_MS);
      }
    },
  };
}

function phaseReport(
  prefix: string,
  guests: string[],
  snapshot: ReconcileSnapshot,
  devices: DeviceView[],
  wallClockMs: number,
  alertAfterAttempts: number,
): PhaseReport {
  const deliveryByReservation = new Map(snapshot.deliveries.map((d) => [d.reservationId, d]));
  const bookings = snapshot.bookings.filter((b) => b.reservationId.startsWith(prefix));
  const times: number[] = [];
  const attempts: number[] = [];
  let reachedStuckAlert = 0;
  for (const booking of bookings) {
    const delivery = deliveryByReservation.get(booking.reservationId);
    if (!delivery) continue;
    attempts.push(delivery.attempts);
    if (delivery.attempts >= alertAfterAttempts) reachedStuckAlert += 1;
    if (delivery.state === 'DELIVERED' && delivery.deliveredAt) {
      times.push(Date.parse(delivery.deliveredAt) - Date.parse(booking.createdAt));
    }
  }
  const phaseGuests = new Set(guests);
  const phaseDevices = devices.filter((d) => phaseGuests.has(d.guest));
  const delivered = times.length;
  return {
    bookings: bookings.length,
    delivered,
    deliveryRatePercent: bookings.length === 0 ? 100 : Math.round((delivered / bookings.length) * 1000) / 10,
    timeToDeliveredMs: spread(times),
    attemptsPerDelivery: spread(attempts),
    devicesReceived: phaseDevices.reduce((sum, d) => sum + d.received, 0),
    devicesDisplayed: phaseDevices.reduce((sum, d) => sum + d.displayed, 0),
    reachedStuckAlert,
    wallClockMs,
  };
}

function reportTable(baseline: PhaseReport, chaos: PhaseReport): string[] {
  const n = (value: number | undefined) => (value === undefined ? '-' : String(value));
  const rows: [string, string, string][] = [
    ['', 'baseline', 'chaos'],
    ['bookings', n(baseline.bookings), n(chaos.bookings)],
    ['delivered', n(baseline.delivered), n(chaos.delivered)],
    ['delivery rate %', baseline.deliveryRatePercent.toFixed(1), chaos.deliveryRatePercent.toFixed(1)],
    ['time to delivered p50 ms', n(baseline.timeToDeliveredMs?.p50), n(chaos.timeToDeliveredMs?.p50)],
    ['time to delivered p95 ms', n(baseline.timeToDeliveredMs?.p95), n(chaos.timeToDeliveredMs?.p95)],
    ['time to delivered max ms', n(baseline.timeToDeliveredMs?.max), n(chaos.timeToDeliveredMs?.max)],
    ['attempts p50', n(baseline.attemptsPerDelivery?.p50), n(chaos.attemptsPerDelivery?.p50)],
    ['attempts p95', n(baseline.attemptsPerDelivery?.p95), n(chaos.attemptsPerDelivery?.p95)],
    ['attempts max', n(baseline.attemptsPerDelivery?.max), n(chaos.attemptsPerDelivery?.max)],
    ['device messages received', n(baseline.devicesReceived), n(chaos.devicesReceived)],
    ['device messages displayed', n(baseline.devicesDisplayed), n(chaos.devicesDisplayed)],
    ['reached the stuck alert', n(baseline.reachedStuckAlert), n(chaos.reachedStuckAlert)],
    ['phase wall clock ms', n(baseline.wallClockMs), n(chaos.wallClockMs)],
  ];
  const labelWidth = Math.max(...rows.map((row) => row[0].length));
  const width = Math.max(...rows.flatMap((row) => [row[1].length, row[2].length]));
  return rows.map(([label, a, b]) => `${label.padEnd(labelWidth)}  ${a.padStart(width)}  ${b.padStart(width)}`);
}

/**
 * The guarantee, said on its own: each guest's device shows exactly the messages of that guest's
 * bookings, each one once. Returns the guests where that is not true.
 */
function guestsNotShownExactlyOnce(snapshot: ReconcileSnapshot, devices: DeviceView[]): string[] {
  const expected = new Map<string, string[]>();
  for (const d of snapshot.deliveries) expected.set(d.guest, [...(expected.get(d.guest) ?? []), d.messageId]);
  const deviceByGuest = new Map(devices.map((d) => [d.guest, d]));
  const failing: string[] = [];
  for (const [guest, messageIds] of expected) {
    const device = deviceByGuest.get(guest);
    const shown = device ? device.inbox.map((item) => item.messageId).sort() : [];
    const same = shown.length === messageIds.length && [...messageIds].sort().every((id, i) => id === shown[i]);
    if (!device || device.displayed !== messageIds.length || !same) failing.push(guest);
  }
  return failing;
}

/** FNV-1a over the schedule lines: a short value to compare two runs by eye. */
class Fingerprint {
  private hash = 0x811c9dc5;

  add(line: string): void {
    for (let i = 0; i < line.length; i++) {
      this.hash ^= line.charCodeAt(i);
      this.hash = Math.imul(this.hash, 0x01000193) >>> 0;
    }
  }

  value(): string {
    return this.hash.toString(16).padStart(8, '0');
  }
}

// Only run when started as a script, so a test can import runChaos without starting it.
const startedAsScript =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (startedAsScript) {
  let options: ChaosOptions;
  try {
    options = chaosOptionsFromEnv();
  } catch (err) {
    console.log(`CHAOS FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const report = await runChaos(options);
  // fetch keeps idle connections open for a while, so exit explicitly instead of waiting for them.
  process.exit(report.ok ? 0 : 1);
}
