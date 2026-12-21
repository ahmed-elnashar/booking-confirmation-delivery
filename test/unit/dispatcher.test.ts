import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDispatcher, type DispatcherLog } from '../../src/delivery/dispatcher';
import { MemoryStore } from '../../src/store/memory-store';
import { HISTORY_LIMIT, type Config, type DeliveryAttempt } from '../../src/types';
import { addDelivery, testConfig } from './delivery-fixtures';

const START = Date.parse('2026-12-20T17:00:00.000Z');
// random() is 0.5, so every backoff is half its ceiling: 250 ms after the first send.
const FIRST_BACKOFF = 250;
const SECOND_BACKOFF = 500;

interface SentMessage {
  messageId: string;
  attempt: number;
}
interface LogLine {
  level: 'info' | 'warn' | 'error';
  obj: Record<string, unknown>;
  msg: string;
}

const status = (code: number) => () => new Response(null, { status: code });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(
  options: {
    config?: Partial<Config>;
    store?: MemoryStore;
    answer?: (message: SentMessage) => Response | Promise<Response>;
  } = {},
) {
  const store = options.store ?? new MemoryStore();
  const answer = options.answer ?? status(503);
  const config = testConfig({
    ackTimeoutMs: 3_000,
    backoffBaseMs: 500,
    backoffCapMs: 30_000,
    alertAfterAttempts: 10,
    ...options.config,
  });
  let clock = START;
  const sent: SentMessage[] = [];
  const logs: LogLine[] = [];
  const logAt =
    (level: LogLine['level']) =>
    (obj: object, msg: string): void => {
      logs.push({ level, obj: obj as Record<string, unknown>, msg });
    };
  const log: DispatcherLog = { info: logAt('info'), warn: logAt('warn'), error: logAt('error') };
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const message = JSON.parse(init?.body as string) as SentMessage;
    sent.push(message);
    return answer(message);
  }) as typeof fetch;

  const dispatcher = createDispatcher({ store, config, fetchImpl, now: () => clock, random: () => 0.5, log });
  dispatchers.push(dispatcher);
  return {
    store,
    config,
    dispatcher,
    sent,
    logs,
    now: () => clock,
    advance: (ms: number) => (clock += ms),
    /** One tick, then wait until the sends it started are recorded. stop() waits for open sends. */
    tickAndSettle: async () => {
      await dispatcher.tick();
      await dispatcher.stop();
    },
  };
}

const dispatchers: ReturnType<typeof createDispatcher>[] = [];
afterEach(async () => {
  await Promise.all(dispatchers.splice(0).map((d) => d.stop()));
  vi.restoreAllMocks();
});

/** The write the online route makes for a send that is open: it marks that exact attempt. */
async function markOnline(store: MemoryStore, messageId: string, at: number) {
  const read = (await store.getDelivery(messageId))!;
  return store.updateDelivery(messageId, { states: ['IN_FLIGHT'], attempts: read.attempts }, () => ({ wokenAt: at }));
}

async function until(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe('dispatcher tick()', () => {
  it.each([
    ['a 503', status(503), 'rejected', 503],
    [
      'a network error',
      () => {
        throw new TypeError('fetch failed');
      },
      'network_error',
      null,
    ],
  ] as const)(
    '%s sends the delivery back to PENDING with nextAttemptAt in the future',
    async (_name, answer, outcome, httpStatus) => {
      const t = setup({ answer });
      await addDelivery(t.store, 1);

      await t.tickAndSettle();

      const d = await t.store.getDelivery('msg-1');
      expect(d).toMatchObject({
        state: 'PENDING',
        attempts: 1,
        leaseUntil: null,
        nextAttemptAt: START + FIRST_BACKOFF,
        stuck: false,
      });
      expect(d!.history).toEqual([expect.objectContaining({ attempt: 1, outcome, httpStatus })]);
      expect(t.sent).toEqual([expect.objectContaining({ messageId: 'msg-1', attempt: 1 })]);

      // Not due yet: the next tick at the same time sends nothing.
      await t.tickAndSettle();
      expect(t.sent).toHaveLength(1);
    },
  );

  it('an accepted send stays IN_FLIGHT with a lease of ackTimeoutMs, and is not sent again meanwhile', async () => {
    const t = setup({ answer: status(200) });
    await addDelivery(t.store, 1);

    await t.tickAndSettle();
    t.advance(2_999);
    await t.tickAndSettle();

    const d = await t.store.getDelivery('msg-1');
    expect(d).toMatchObject({ state: 'IN_FLIGHT', attempts: 1, leaseUntil: START + 3_000 });
    expect(d!.history).toEqual([expect.objectContaining({ attempt: 1, outcome: 'accepted', httpStatus: 200 })]);
    expect(t.sent).toHaveLength(1);
  });

  it('when the lease runs out without an ack, the sweep puts it back to PENDING, then it is sent again', async () => {
    const t = setup({ answer: status(200) });
    await addDelivery(t.store, 1);
    await t.tickAndSettle();

    t.advance(3_000);
    await t.tickAndSettle();
    expect(await t.store.getDelivery('msg-1')).toMatchObject({
      state: 'PENDING',
      attempts: 1,
      leaseUntil: null,
      nextAttemptAt: t.now() + FIRST_BACKOFF,
    });
    expect(t.sent).toHaveLength(1);

    t.advance(FIRST_BACKOFF);
    await t.tickAndSettle();
    expect(t.sent).toEqual(
      [
        { messageId: 'msg-1', attempt: 1 },
        { messageId: 'msg-1', attempt: 2 },
      ].map((m) => expect.objectContaining(m)),
    );
    expect(await t.store.getDelivery('msg-1')).toMatchObject({ state: 'IN_FLIGHT', attempts: 2 });
  });

  it('restart: a new dispatcher finds an IN_FLIGHT row left by a dead process and sends it again', async () => {
    const store = new MemoryStore();
    // What a crash leaves behind: claimed and sent, lease already over, nobody waiting for the ack.
    await addDelivery(store, 1, { state: 'IN_FLIGHT', attempts: 1, leaseUntil: START - 1 });
    const t = setup({ store, answer: status(200) });

    await t.tickAndSettle();
    expect(await store.getDelivery('msg-1')).toMatchObject({ state: 'PENDING', leaseUntil: null });

    t.advance(FIRST_BACKOFF);
    await t.tickAndSettle();
    expect(t.sent).toEqual([expect.objectContaining({ messageId: 'msg-1', attempt: 2 })]);
  });

  it.each([
    [
      'an ack',
      { state: 'DELIVERED', deliveredAt: '2026-12-20T17:00:02.000Z', leaseUntil: null, stuck: false } as const,
    ],
    // A newer claim of the same delivery: its lease is fresh, it must not be cut short.
    ['a newer claim', { attempts: 2, leaseUntil: START + 99_000 }],
  ])('the sweep loses to %s that lands between its read and its write', async (_name, change) => {
    // The change lands right after the sweep listed the deliveries, before its compare-and-set.
    class RacyStore extends MemoryStore {
      override async listDeliveries() {
        const listed = await super.listDeliveries();
        await this.updateDelivery('msg-1', { states: ['IN_FLIGHT'] }, () => change);
        return listed;
      }
    }
    const store = new RacyStore();
    await addDelivery(store, 1, { state: 'IN_FLIGHT', attempts: 1, leaseUntil: START - 1, nextAttemptAt: 5 });
    const t = setup({ store, answer: status(200) });

    await t.tickAndSettle();

    expect(await store.getDelivery('msg-1')).toMatchObject({ ...change, nextAttemptAt: 5 });
    expect(t.sent).toHaveLength(0);
    expect(t.logs).toEqual([]);
  });

  it.each([
    ['failed sends', 503],
    ['ack timeouts', 200],
  ])('stuck after alertAfterAttempts %s: one warn at the moment it turns true, retries go on', async (_name, code) => {
    const t = setup({ answer: status(code), config: { alertAfterAttempts: 3 } });
    await addDelivery(t.store, 1);

    const stuckByAttempts = new Map<number, boolean>();
    for (let i = 0; i < 30 && t.sent.length < 6; i++) {
      await t.tickAndSettle();
      const d = (await t.store.getDelivery('msg-1'))!;
      if (d.state === 'PENDING') stuckByAttempts.set(d.attempts, d.stuck);
      // Past any lease (3 s) and any backoff (at most 15 s here), so every tick moves it on.
      t.advance(60_000);
    }

    expect(t.sent.length).toBe(6);
    expect(stuckByAttempts.get(2)).toBe(false);
    expect(stuckByAttempts.get(3)).toBe(true);
    expect(stuckByAttempts.get(5)).toBe(true);
    const warns = t.logs.filter((l) => l.level === 'warn');
    expect(warns).toHaveLength(1);
    expect(warns[0]!.obj).toMatchObject({ reservationId: 'R1', messageId: 'msg-1', attempts: 3 });
  });

  it.each([200, 503])(
    'an ack that arrives while a send is open is not undone when the send ends with %i',
    async (code) => {
      const response = deferred<Response>();
      const t = setup({ answer: () => response.promise });
      await addDelivery(t.store, 1);

      await t.dispatcher.tick();
      expect(t.sent).toHaveLength(1);
      // The device acks before the HTTP answer reaches us (it acks right after answering).
      const acked = await t.store.updateDelivery('msg-1', { states: ['PENDING', 'IN_FLIGHT'] }, () => ({
        state: 'DELIVERED',
        deliveredAt: '2026-12-20T17:00:00.100Z',
        leaseUntil: null,
        stuck: false,
      }));
      expect(acked).not.toBeNull();

      response.resolve(new Response(null, { status: code }));
      await t.dispatcher.stop();

      const d = (await t.store.getDelivery('msg-1'))!;
      expect(d).toMatchObject({ state: 'DELIVERED', deliveredAt: '2026-12-20T17:00:00.100Z', leaseUntil: null });
      expect(d.history).toEqual([expect.objectContaining({ attempt: 1, httpStatus: code })]);
    },
  );

  it('a failed send that ends after a newer send started does not reschedule the newer one', async () => {
    const first = deferred<Response>();
    const t = setup({ answer: (m) => (m.attempt === 1 ? first.promise : new Response(null, { status: 200 })) });
    await addDelivery(t.store, 1);

    await t.dispatcher.tick(); // attempt 1, hangs
    t.advance(3_000);
    await t.dispatcher.tick(); // lease over: back to PENDING
    t.advance(FIRST_BACKOFF);
    await t.dispatcher.tick(); // attempt 2, accepted
    await until(() => t.sent.length === 2);
    first.resolve(new Response(null, { status: 503 }));
    await t.dispatcher.stop();

    const d = (await t.store.getDelivery('msg-1'))!;
    expect(d).toMatchObject({ state: 'IN_FLIGHT', attempts: 2, leaseUntil: t.now() + 3_000 });
    expect(d.history.map((h) => [h.attempt, h.outcome])).toEqual(
      expect.arrayContaining([
        [1, 'rejected'],
        [2, 'accepted'],
      ]),
    );
  });

  it('online during a send that then fails: the retry is due at once, one time only', async () => {
    const first = deferred<Response>();
    const t = setup({ answer: (m) => (m.attempt === 1 ? first.promise : new Response(null, { status: 503 })) });
    await addDelivery(t.store, 1);

    await t.dispatcher.tick(); // attempt 1, still open
    t.advance(100);
    expect(await markOnline(t.store, 'msg-1', t.now())).not.toBeNull();
    first.resolve(new Response(null, { status: 503 }));
    await t.dispatcher.stop();

    expect(await t.store.getDelivery('msg-1')).toMatchObject({
      state: 'PENDING',
      attempts: 1,
      nextAttemptAt: t.now(),
      wokenAt: null,
    });
    expect(t.logs.at(-1)!.obj).toMatchObject({ delayMs: 0 });

    // Due now, so a tick at the same time sends again. No new online call: this failure backs off.
    await t.tickAndSettle();
    expect(t.sent.map((m) => m.attempt)).toEqual([1, 2]);
    expect(await t.store.getDelivery('msg-1')).toMatchObject({
      state: 'PENDING',
      attempts: 2,
      nextAttemptAt: t.now() + SECOND_BACKOFF,
      wokenAt: null,
    });
  });

  it('online while waiting for the ack: when the lease runs out the retry is due at once, one time only', async () => {
    const t = setup({ answer: status(200) });
    await addDelivery(t.store, 1);
    await t.tickAndSettle(); // attempt 1 accepted, the ack never comes

    t.advance(1_000);
    expect(await markOnline(t.store, 'msg-1', t.now())).not.toBeNull();
    t.advance(2_000);
    // The sweep makes it due now, so the claim in the same tick sends it again.
    await t.tickAndSettle();
    expect(t.sent.map((m) => m.attempt)).toEqual([1, 2]);
    expect(await t.store.getDelivery('msg-1')).toMatchObject({ state: 'IN_FLIGHT', attempts: 2, wokenAt: null });
    expect(t.logs).toEqual([
      expect.objectContaining({ msg: 'ack timeout, retry scheduled', obj: expect.objectContaining({ delayMs: 0 }) }),
    ]);

    // No new online call: this lease runs out into the normal backoff.
    t.advance(3_000);
    await t.tickAndSettle();
    expect(t.sent).toHaveLength(2);
    expect(await t.store.getDelivery('msg-1')).toMatchObject({
      state: 'PENDING',
      attempts: 2,
      nextAttemptAt: t.now() + SECOND_BACKOFF,
      wokenAt: null,
    });
  });

  it(`history keeps only the last ${HISTORY_LIMIT} attempts`, async () => {
    const history: DeliveryAttempt[] = Array.from({ length: HISTORY_LIMIT }, (_, i) => ({
      attempt: i + 1,
      sentAt: new Date(START).toISOString(),
      outcome: 'rejected',
      httpStatus: 503,
      latencyMs: 1,
      error: null,
    }));
    const t = setup({ answer: status(503) });
    await addDelivery(t.store, 1, { attempts: HISTORY_LIMIT, history, stuck: true });

    await t.tickAndSettle();

    const d = (await t.store.getDelivery('msg-1'))!;
    expect(d.history).toHaveLength(HISTORY_LIMIT);
    expect(d.history[0]!.attempt).toBe(2);
    expect(d.history.at(-1)!.attempt).toBe(HISTORY_LIMIT + 1);
  });

  it('two dispatchers ticking at the same time on one store never send one delivery twice', async () => {
    // tick() skips while its own tick runs, so overlapping ticks of ONE dispatcher never reach the
    // store together. Two dispatchers do, which is what proves that claimDue is the real guarantee.
    // Store latency makes the calls of the ticks interleave.
    const store = new MemoryStore({ latencyMs: 3 });
    const a = setup({ store, answer: status(200), config: { claimBatch: 7 } });
    const b = setup({ store, answer: status(200), config: { claimBatch: 7 } });
    for (let i = 1; i <= 30; i++) await addDelivery(store, i);

    for (let round = 0; round < 3; round++) {
      await Promise.all([a.dispatcher.tick(), b.dispatcher.tick()]);
    }
    await Promise.all([a.dispatcher.stop(), b.dispatcher.stop()]);

    const ids = [...a.sent, ...b.sent].map((m) => m.messageId);
    expect(a.sent.length).toBeGreaterThan(0);
    expect(b.sent.length).toBeGreaterThan(0);
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
    for (const d of await store.listDeliveries()) expect(d).toMatchObject({ state: 'IN_FLIGHT', attempts: 1 });
  });

  it('a tick() called while another tick runs returns at once and does nothing', async () => {
    const gate = deferred<void>();
    let lists = 0;
    class SlowStore extends MemoryStore {
      override async listDeliveries() {
        lists++;
        await gate.promise;
        return super.listDeliveries();
      }
    }
    const t = setup({ store: new SlowStore(), answer: status(200) });
    await addDelivery(t.store, 1);

    const first = t.dispatcher.tick();
    // Resolves although the first tick is still blocked in the store.
    await t.dispatcher.tick();
    expect(lists).toBe(1);

    // stop() waits for the running tick, even one that was not started by the timer.
    let stopped = false;
    const stopping = t.dispatcher.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stopped).toBe(false);

    gate.resolve();
    await first;
    await stopping;
    expect(t.sent).toEqual([expect.objectContaining({ messageId: 'msg-1', attempt: 1 })]);

    // The flag is cleared once the tick ends, so the next one runs.
    await t.dispatcher.tick();
    expect(lists).toBe(2);
  });

  it('every log line carries reservationId and messageId, and never the confirmation code', async () => {
    const t = setup({ answer: status(503), config: { alertAfterAttempts: 1 } });
    await addDelivery(t.store, 1, { confirmationCode: 'zq7x9' });
    await t.tickAndSettle();
    t.advance(60_000);
    await t.tickAndSettle();

    expect(t.logs.map((l) => l.level)).toEqual(['info', 'warn', 'info']);
    for (const line of t.logs) expect(line.obj).toMatchObject({ reservationId: 'R1', messageId: 'msg-1' });
    expect(JSON.stringify(t.logs)).not.toContain('zq7x9');
  });

  it('after a change, backoff and stuck count only the sends to the new contact', async () => {
    const t = setup({ config: { alertAfterAttempts: 3 } });
    await addDelivery(t.store, 1, { attempts: 2, sendsToOldContacts: 2, guest: 'new@example.com' });

    await t.tickAndSettle();
    expect(await t.store.getDelivery('msg-1')).toMatchObject({
      attempts: 3,
      stuck: false,
      nextAttemptAt: START + FIRST_BACKOFF,
    });

    t.advance(FIRST_BACKOFF);
    await t.tickAndSettle();
    expect(await t.store.getDelivery('msg-1')).toMatchObject({
      attempts: 4,
      stuck: false,
      nextAttemptAt: t.now() + SECOND_BACKOFF,
    });

    t.advance(SECOND_BACKOFF);
    await t.tickAndSettle();
    expect(await t.store.getDelivery('msg-1')).toMatchObject({
      attempts: 5,
      stuck: true,
      nextAttemptAt: t.now() + 1_000,
    });
  });
});

describe('dispatcher start() and stop()', () => {
  it('ticks on a timer, never runs two ticks at once, and survives a tick that throws', async () => {
    let calls = 0;
    let running = 0;
    let maxRunning = 0;
    class SlowStore extends MemoryStore {
      override async listDeliveries() {
        calls++;
        running++;
        maxRunning = Math.max(maxRunning, running);
        try {
          if (calls === 1) throw new Error('disk on fire');
          // Much slower than tickMs, so the timer fires several times during one tick.
          await new Promise((resolve) => setTimeout(resolve, 30));
          return super.listDeliveries();
        } finally {
          running--;
        }
      }
    }
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const t = setup({ store: new SlowStore(), answer: status(200), config: { tickMs: 5 } });

    t.dispatcher.start();
    t.dispatcher.start();
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    await until(() => calls >= 4);
    await t.dispatcher.stop();

    expect(maxRunning).toBe(1);
    const errors = t.logs.filter((l) => l.level === 'error');
    expect(errors).toEqual([expect.objectContaining({ msg: 'dispatcher tick failed' })]);
    const callsAtStop = calls;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toBe(callsAtStop);
  });

  it('stop() resolves only after the open sends are recorded', async () => {
    const response = deferred<Response>();
    const t = setup({ answer: () => response.promise, config: { tickMs: 5 } });
    await addDelivery(t.store, 1);

    t.dispatcher.start();
    await until(() => t.sent.length === 1);
    let stopped = false;
    const stopping = t.dispatcher.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);

    response.resolve(new Response(null, { status: 503 }));
    await stopping;
    expect((await t.store.getDelivery('msg-1'))!.history).toHaveLength(1);
  });

  it('a store failure while recording a send is logged with the ids, and the lease sweep recovers it', async () => {
    const t = setup({ answer: status(503) });
    await addDelivery(t.store, 1);
    vi.spyOn(t.store, 'updateDelivery').mockRejectedValueOnce(new Error('disk on fire'));

    await t.tickAndSettle();
    expect(t.logs).toEqual([
      expect.objectContaining({
        level: 'error',
        msg: 'could not record a send',
        obj: expect.objectContaining({ reservationId: 'R1', messageId: 'msg-1' }),
      }),
    ]);
    expect(await t.store.getDelivery('msg-1')).toMatchObject({ state: 'IN_FLIGHT', attempts: 1 });

    t.advance(3_000);
    await t.tickAndSettle();
    expect(await t.store.getDelivery('msg-1')).toMatchObject({ state: 'PENDING', leaseUntil: null });
  });
});
