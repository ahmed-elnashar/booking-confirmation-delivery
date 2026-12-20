import { describe, expect, it } from 'vitest';
import { makeAckToken } from '../../src/shared/signing';
import { shutdown } from '../../src/shutdown';
import { MemoryStore } from '../../src/store/memory-store';
import { addDelivery } from '../unit/delivery-fixtures';
import { makeApp, testConfig } from './helpers';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function setup(options: { stop?: () => Promise<void> } = {}) {
  const order: string[] = [];
  class TrackedStore extends MemoryStore {
    override async close() {
      order.push('store.close');
      await super.close();
    }
  }
  const store = new TrackedStore();
  const { app } = makeApp({ store });
  app.addHook('onClose', async () => {
    order.push('app.close');
  });
  const dispatcher = {
    stop: async () => {
      order.push('dispatcher.stop');
      await (options.stop ?? (async () => {}))();
    },
  };
  /** Runs shutdown and reports how long it took. */
  const run = async (graceMs: number) => {
    const started = Date.now();
    await shutdown({ app, dispatcher, store, graceMs });
    return Date.now() - started;
  };
  return { app, store, order, run };
}

describe('shutdown', () => {
  it('stops the dispatcher first, then closes the app, and closes the store last', async () => {
    const t = setup();
    await t.run(1_000);
    expect(t.order).toEqual(['dispatcher.stop', 'app.close', 'store.close']);
  });

  it('keeps the server open for the ack of an IN_FLIGHT delivery, then ends early', async () => {
    const t = setup();
    await addDelivery(t.store, 1, { state: 'IN_FLIGHT', attempts: 1, leaseUntil: Date.now() + 60_000 });

    const shuttingDown = t.run(5_000);
    await sleep(60);
    expect(t.order).toEqual(['dispatcher.stop']);

    const ack = await t.app.inject({
      method: 'POST',
      url: '/acks',
      payload: { messageId: 'msg-1', ackToken: makeAckToken(testConfig.ackSecret, 'msg-1') },
    });
    expect(ack.statusCode).toBe(204);

    const tookMs = await shuttingDown;
    expect(tookMs).toBeLessThan(1_000);
    expect(t.order).toEqual(['dispatcher.stop', 'app.close', 'store.close']);
    expect((await t.store.getDelivery('msg-1'))!.state).toBe('DELIVERED');
  });

  it('a delivery that stays IN_FLIGHT does not hold shutdown longer than the grace time', async () => {
    const t = setup();
    await addDelivery(t.store, 1, { state: 'IN_FLIGHT', attempts: 1, leaseUntil: Date.now() + 60_000 });

    const tookMs = await t.run(150);

    expect(tookMs).toBeGreaterThanOrEqual(140);
    expect(tookMs).toBeLessThan(600);
    expect(t.order).toEqual(['dispatcher.stop', 'app.close', 'store.close']);
  });

  it('a dispatcher stop() that never ends does not hold shutdown longer than the grace time', async () => {
    const t = setup({ stop: () => new Promise<void>(() => {}) });

    const tookMs = await t.run(150);

    expect(tookMs).toBeGreaterThanOrEqual(140);
    expect(tookMs).toBeLessThan(600);
    expect(t.order).toEqual(['dispatcher.stop', 'app.close', 'store.close']);
  });

  it('the grace time is one budget for the open sends and the acks together', async () => {
    const t = setup({ stop: () => sleep(300) });
    await addDelivery(t.store, 1, { state: 'IN_FLIGHT', attempts: 1, leaseUntil: Date.now() + 60_000 });

    const tookMs = await t.run(400);

    // Two separate budgets would take about 700 ms.
    expect(tookMs).toBeGreaterThanOrEqual(390);
    expect(tookMs).toBeLessThan(600);
  });
});
