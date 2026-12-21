import {
  HISTORY_LIMIT,
  type Config,
  type Delivery,
  type DeliveryAttempt,
  type DeliveryPatch,
  type Store,
} from '../types';
import { backoffDelay } from './backoff';
import { sendConfirmation } from './channel';

export interface Dispatcher {
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<void>;
}

export interface DispatcherLog {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface DispatcherDeps {
  store: Store;
  config: Config;
  fetchImpl?: typeof fetch;
  now?: () => number;
  random?: () => number;
  log?: DispatcherLog;
}

const silentLog: DispatcherLog = { info() {}, warn() {}, error() {} };

/**
 * Sends due confirmations and retries them until the device acks (PROTOCOL section 3).
 *
 * Restart safety needs no code of its own: every state lives in the store, and a delivery that was
 * IN_FLIGHT when the process died still has its lease. The first sweep after a restart finds the
 * expired lease and puts it back to PENDING, like any other ack timeout. The device drops repeats by
 * messageId, so sending again is always safe.
 */
export function createDispatcher(deps: DispatcherDeps): Dispatcher {
  const { store, config } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const log = deps.log ?? silentLog;

  const sends = new Set<Promise<void>>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let runningTick: Promise<void> | null = null;

  // Log fields for a delivery. Built field by field on purpose: the confirmation code is never logged.
  const ids = (d: Delivery) => ({ reservationId: d.reservationId, messageId: d.messageId });

  /**
   * The patch that sends a delivery back to PENDING for its next try. If the device said it is online
   * while this send was open, a backoff would only make the guest wait, so the retry is due at once.
   * The mark is cleared here, so it buys one early retry: if that one fails too, the backoff is back.
   */
  function retryPatch(current: Delivery, at: number, delay: number): DeliveryPatch {
    const woken = typeof current.wokenAt === 'number';
    const base = current.sendsToOldContacts ?? 0;
    return {
      state: 'PENDING',
      leaseUntil: null,
      nextAttemptAt: woken ? at : at + delay,
      stuck: current.stuck || current.attempts - base >= config.alertAfterAttempts,
      wokenAt: null,
    };
  }

  function delayFor(attempts: number): number {
    return backoffDelay(attempts, config.backoffBaseMs, config.backoffCapMs, random);
  }

  function warnIfTurnedStuck(before: Delivery, after: Delivery): void {
    if (after.stuck && !before.stuck) {
      log.warn({ ...ids(after), attempts: after.attempts }, 'delivery is stuck, retries go on');
    }
  }

  async function sweepAckTimeouts(): Promise<void> {
    const at = now();
    const expired = (await store.listDeliveries()).filter(
      (d) => d.state === 'IN_FLIGHT' && d.leaseUntil !== null && d.leaseUntil <= at,
    );
    for (const read of expired) {
      const delay = delayFor(Math.max(1, read.attempts - (read.sendsToOldContacts ?? 0)));
      // Matching on attempts means: still the same send we saw expire. If an ack or a new claim got
      // there first, this returns null and we leave it alone.
      const updated = await store.updateDelivery(
        read.messageId,
        { states: ['IN_FLIGHT'], attempts: read.attempts },
        (current) => retryPatch(current, at, delay),
      );
      if (!updated) continue;
      // The real delay, which is 0 when the device woke us during this send.
      const delayMs = updated.nextAttemptAt - at;
      log.info({ ...ids(updated), attempts: updated.attempts, delayMs }, 'ack timeout, retry scheduled');
      // Same state and attempts as when read, so `stuck` cannot have changed in between.
      warnIfTurnedStuck(read, updated);
    }
  }

  async function recordSend(claimed: Delivery, attempt: DeliveryAttempt): Promise<void> {
    const at = now();
    const delay = delayFor(Math.max(1, attempt.attempt - (claimed.sendsToOldContacts ?? 0)));
    // Set inside the update so it matches the patch the store really applied.
    let retried = false;
    const updated = await store.updateDelivery(
      claimed.messageId,
      { states: ['PENDING', 'IN_FLIGHT', 'DELIVERED'] },
      (current) => {
        const history = [...current.history, attempt].slice(-HISTORY_LIMIT);
        // Only a failed send that is still the latest one may reschedule. A newer claim, a sweep or an
        // ack that happened while this send was open must not be undone by a stale result. An accepted
        // send stays IN_FLIGHT: the ack or the sweep decides what happens next.
        retried =
          attempt.outcome !== 'accepted' && current.state === 'IN_FLIGHT' && current.attempts === attempt.attempt;
        return retried ? { history, ...retryPatch(current, at, delay) } : { history };
      },
    );
    if (!updated || !retried) return;
    log.info(
      {
        ...ids(updated),
        attempts: updated.attempts,
        outcome: attempt.outcome,
        httpStatus: attempt.httpStatus,
        error: attempt.error,
        delayMs: updated.nextAttemptAt - at,
      },
      'send failed, retry scheduled',
    );
    // Still IN_FLIGHT with the same attempts as at claim time, so `stuck` is the claimed value.
    warnIfTurnedStuck(claimed, updated);
  }

  function startSend(claimed: Delivery): void {
    const send = sendConfirmation(claimed, { config, fetchImpl, now })
      .then((attempt) => recordSend(claimed, attempt))
      .catch((err: unknown) => {
        // A store failure here leaves the delivery IN_FLIGHT. The sweep retries it after the lease.
        log.error({ ...ids(claimed), err }, 'could not record a send');
      })
      .finally(() => sends.delete(send));
    sends.add(send);
  }

  async function sweepAndClaim(): Promise<void> {
    await sweepAckTimeouts();
    const claimed = await store.claimDue(now(), config.claimBatch, config.ackTimeoutMs);
    // Not awaited: one slow device must not hold up the others or the next tick.
    for (const delivery of claimed) startSend(delivery);
  }

  async function tick(): Promise<void> {
    // Skip, do not queue: a slow store would otherwise build an ever longer line of ticks. This only
    // saves useless work. The real guard against sending one delivery twice is the atomic claimDue.
    if (runningTick) return;
    const run = sweepAndClaim();
    runningTick = run;
    try {
      await run;
    } finally {
      runningTick = null;
    }
  }

  function start(): void {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((err: unknown) => log.error({ err }, 'dispatcher tick failed'));
    }, config.tickMs);
  }

  async function stop(): Promise<void> {
    if (timer) clearInterval(timer);
    timer = null;
    // Its caller already gets the error, here we only wait for the tick to end.
    if (runningTick) await runningTick.catch(() => {});
    // A tick() called directly while stop() waits can still start sends, so loop until none are left.
    while (sends.size > 0) await Promise.all([...sends]);
  }

  return { start, stop, tick };
}
