import type { FastifyInstance } from 'fastify';
import type { Dispatcher, DispatcherLog } from './delivery/dispatcher';
import type { Store } from './types';

export interface ShutdownDeps {
  app: Pick<FastifyInstance, 'close'>;
  dispatcher: Pick<Dispatcher, 'stop'>;
  store: Pick<Store, 'listDeliveries' | 'close'>;
  /** One budget for steps 1 and 2 together. */
  graceMs: number;
  now?: () => number;
  log?: Pick<DispatcherLog, 'info' | 'warn'>;
}

const POLL_MS = 25;
const silentLog: NonNullable<ShutdownDeps['log']> = { info() {}, warn() {} };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Resolves true if the promise settles within `ms`, false if the time runs out first. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  try {
    return await Promise.race([promise.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stops the server so that acks for the last sends still land (PROTOCOL section 3, "Shutdown"):
 * 1. stop the dispatcher and wait for its open sends,
 * 2. keep the HTTP server open until nothing is IN_FLIGHT,
 * 3. close the HTTP server, then the store.
 * Steps 1 and 2 share `graceMs`. Running out of it loses nothing: the next start sends again.
 */
export async function shutdown(deps: ShutdownDeps): Promise<void> {
  const { app, dispatcher, store, graceMs } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? silentLog;
  const deadline = now() + graceMs;
  const remaining = () => Math.max(0, deadline - now());

  const stopping = dispatcher.stop().catch((err: unknown) => log.warn({ err }, 'dispatcher stop failed'));
  if (!(await settlesWithin(stopping, remaining()))) {
    log.warn({ graceMs }, 'open sends did not end in the grace time');
  }

  let inFlight = await countInFlight();
  while (inFlight > 0 && remaining() > 0) {
    await sleep(Math.min(POLL_MS, remaining()));
    inFlight = await countInFlight();
  }
  if (inFlight > 0) log.warn({ inFlight, graceMs }, 'closing with deliveries still waiting for their ack');

  try {
    await app.close();
  } finally {
    await store.close();
  }
  log.info({}, 'shut down');

  async function countInFlight(): Promise<number> {
    try {
      return (await store.listDeliveries()).filter((d) => d.state === 'IN_FLIGHT').length;
    } catch (err) {
      // A broken store cannot tell us when the acks are in, so stop waiting for them.
      log.warn({ err }, 'could not read the store while shutting down');
      return 0;
    }
  }
}
