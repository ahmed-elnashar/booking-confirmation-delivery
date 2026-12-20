import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../../src/store/file-store';
import { MemoryStore } from '../../src/store/memory-store';
import type { PgStore as PgStoreClass } from '../../src/store/pg-store';
import type { Booking, Delivery, DeliveryPatch, Store } from '../../src/types';

function pair(
  reservationId: string,
  code: string,
  delivery: Partial<Delivery> = {},
): { booking: Booking; delivery: Delivery } {
  const createdAt = '2026-12-20T10:00:00.000Z';
  const booking: Booking = { reservationId, guest: `${reservationId}@example.com`, confirmationCode: code, createdAt };
  return {
    booking,
    delivery: {
      messageId: `msg-${reservationId}`,
      reservationId,
      guest: booking.guest,
      confirmationCode: code,
      state: 'PENDING',
      attempts: 0,
      nextAttemptAt: 0,
      leaseUntil: null,
      stuck: false,
      createdAt,
      deliveredAt: null,
      history: [],
      ...delivery,
    },
  };
}

async function add(store: Store, reservationId: string, code: string, delivery: Partial<Delivery> = {}) {
  const p = pair(reservationId, code, delivery);
  expect(await store.createBooking(p.booking, p.delivery)).toEqual({ ok: true });
  return p;
}

type MakeStore = (options?: { latencyMs?: number }) => Promise<Store>;

/** The same contract tests, run against every Store implementation. */
function storeContract(name: string, setup: () => { makeStore: MakeStore }) {
  describe(`${name}: Store contract`, () => {
    let makeStore: MakeStore;
    let store: Store;

    beforeEach(async () => {
      makeStore = setup().makeStore;
      store = await makeStore();
    });

    afterEach(async () => {
      await store.close();
    });

    describe('createBooking', () => {
      it('stores the booking and its delivery, findable by code, reservation and messageId', async () => {
        const { booking, delivery } = await add(store, 'R1', 'aaaaa');
        expect(await store.getByCode('aaaaa')).toEqual(booking);
        expect(await store.getByReservation('R1')).toEqual(booking);
        expect(await store.getDelivery('msg-R1')).toEqual(delivery);
        expect(await store.getDeliveryByReservation('R1')).toEqual(delivery);
        expect(await store.listDeliveries()).toEqual([delivery]);
      });

      it('returns null for unknown keys', async () => {
        expect(await store.getByCode('zzzzz')).toBeNull();
        expect(await store.getByReservation('nope')).toBeNull();
        expect(await store.getDelivery('nope')).toBeNull();
        expect(await store.getDeliveryByReservation('nope')).toBeNull();
        expect(await store.listDeliveries()).toEqual([]);
      });

      it('reports code_taken for a code another booking has, and writes nothing', async () => {
        await add(store, 'R1', 'aaaaa');
        const second = pair('R2', 'aaaaa');
        expect(await store.createBooking(second.booking, second.delivery)).toEqual({ ok: false, reason: 'code_taken' });
        expect(await store.getByReservation('R2')).toBeNull();
        expect(await store.listDeliveries()).toHaveLength(1);
      });

      it('reports reservation_exists with the stored booking, and writes nothing', async () => {
        const { booking } = await add(store, 'R1', 'aaaaa');
        const again = pair('R1', 'bbbbb', { messageId: 'other' });
        expect(await store.createBooking(again.booking, again.delivery)).toEqual({
          ok: false,
          reason: 'reservation_exists',
          booking,
        });
        expect(await store.getByCode('bbbbb')).toBeNull();
        expect(await store.getDelivery('other')).toBeNull();
      });

      it('reports reservation_exists when both the code and the reservation are taken', async () => {
        await add(store, 'R1', 'aaaaa');
        const again = pair('R1', 'aaaaa', { messageId: 'other' });
        const result = await store.createBooking(again.booking, again.delivery);
        expect(result).toMatchObject({ ok: false, reason: 'reservation_exists' });
      });

      it('keeps a copy of the input, so later changes to it do not leak in', async () => {
        const p = pair('R1', 'aaaaa');
        await store.createBooking(p.booking, p.delivery);
        p.booking.guest = 'changed';
        p.delivery.history.push({
          attempt: 1,
          sentAt: 'x',
          outcome: 'accepted',
          httpStatus: 200,
          latencyMs: 1,
          error: null,
        });
        expect((await store.getByReservation('R1'))?.guest).toBe('R1@example.com');
        expect((await store.getDelivery('msg-R1'))?.history).toEqual([]);
      });
    });

    it('returns copies: changing a returned object does not change the store', async () => {
      await add(store, 'R1', 'aaaaa');
      const fromCode = await store.getByCode('aaaaa');
      fromCode!.guest = 'changed';
      const fromReservation = await store.getByReservation('R1');
      fromReservation!.guest = 'changed';
      const delivery = await store.getDelivery('msg-R1');
      delivery!.history.push({
        attempt: 9,
        sentAt: 'x',
        outcome: 'rejected',
        httpStatus: 500,
        latencyMs: 1,
        error: null,
      });
      const listed = await store.listDeliveries();
      listed[0]!.state = 'DELIVERED';
      const claimed = await store.claimDue(1000, 10, 100);
      claimed[0]!.attempts = 99;
      const updated = await store.updateDelivery('msg-R1', { states: ['IN_FLIGHT'] }, () => ({ stuck: true }));
      updated!.stuck = false;
      const again = pair('R1', 'bbbbb');
      const conflict = await store.createBooking(again.booking, again.delivery);
      if (!conflict.ok && conflict.reason === 'reservation_exists') conflict.booking.guest = 'changed';

      expect((await store.getByReservation('R1'))?.guest).toBe('R1@example.com');
      expect(await store.getDelivery('msg-R1')).toMatchObject({
        state: 'IN_FLIGHT',
        attempts: 1,
        stuck: true,
        history: [],
      });
    });

    describe('claimDue', () => {
      beforeEach(async () => {
        await add(store, 'late', 'aaaa1', { nextAttemptAt: 300 });
        await add(store, 'first', 'aaaa2', { nextAttemptAt: 100 });
        await add(store, 'second', 'aaaa3', { nextAttemptAt: 200 });
        await add(store, 'future', 'aaaa4', { nextAttemptAt: 5000 });
        await add(store, 'done', 'aaaa5', { nextAttemptAt: 0, state: 'DELIVERED' });
        await add(store, 'busy', 'aaaa6', { nextAttemptAt: 0, state: 'IN_FLIGHT', attempts: 1, leaseUntil: 9999 });
      });

      it('takes only PENDING and due deliveries, oldest due first, up to the limit', async () => {
        const claimed = await store.claimDue(1000, 2, 500);
        expect(claimed.map((d) => d.reservationId)).toEqual(['first', 'second']);
        expect((await store.claimDue(1000, 10, 500)).map((d) => d.reservationId)).toEqual(['late']);
        expect(await store.claimDue(1000, 10, 500)).toEqual([]);
      });

      it('counts nextAttemptAt == now as due', async () => {
        expect((await store.claimDue(100, 10, 500)).map((d) => d.reservationId)).toEqual(['first']);
      });

      it('moves each claimed delivery to IN_FLIGHT, adds 1 to attempts and sets leaseUntil', async () => {
        const [claimed] = await store.claimDue(1000, 1, 500);
        const expected = { state: 'IN_FLIGHT', attempts: 1, leaseUntil: 1500 };
        expect(claimed).toMatchObject(expected);
        expect(await store.getDelivery('msg-first')).toMatchObject(expected);
      });

      it('leaves deliveries it did not claim untouched', async () => {
        const before = await store.listDeliveries();
        await store.claimDue(1000, 0, 500);
        expect(await store.listDeliveries()).toEqual(before);
      });
    });

    it('two concurrent claimDue calls never return the same delivery', async () => {
      await store.close();
      store = await makeStore({ latencyMs: 5 });
      for (let i = 0; i < 30; i++) await add(store, `R${i}`, `c${String(i).padStart(4, '0')}`);

      const results = await Promise.all([
        store.claimDue(1000, 10, 500),
        store.claimDue(1000, 10, 500),
        store.claimDue(1000, 10, 500),
        store.claimDue(1000, 10, 500),
      ]);
      const ids = results.flat().map((d) => d.messageId);
      expect(ids).toHaveLength(30);
      expect(new Set(ids).size).toBe(30);
      expect((await store.listDeliveries()).every((d) => d.state === 'IN_FLIGHT' && d.attempts === 1)).toBe(true);
    });

    describe('updateDelivery', () => {
      beforeEach(async () => {
        await add(store, 'R1', 'aaaaa');
        await store.claimDue(1000, 10, 500); // IN_FLIGHT, attempts 1
      });

      it('applies the patch when the state matches, and returns the new delivery', async () => {
        const updated = await store.updateDelivery('msg-R1', { states: ['PENDING', 'IN_FLIGHT'] }, () => ({
          state: 'DELIVERED',
          leaseUntil: null,
          deliveredAt: '2026-12-20T11:00:00.000Z',
        }));
        expect(updated).toMatchObject({
          state: 'DELIVERED',
          leaseUntil: null,
          deliveredAt: '2026-12-20T11:00:00.000Z',
        });
        expect(await store.getDelivery('msg-R1')).toEqual(updated);
      });

      it('passes the current delivery to update', async () => {
        const updated = await store.updateDelivery('msg-R1', { states: ['IN_FLIGHT'] }, (current) => ({
          nextAttemptAt: current.attempts * 10,
        }));
        expect(updated?.nextAttemptAt).toBe(10);
      });

      it('applies the patch when attempts matches exactly', async () => {
        const updated = await store.updateDelivery('msg-R1', { states: ['IN_FLIGHT'], attempts: 1 }, () => ({
          state: 'PENDING',
        }));
        expect(updated?.state).toBe('PENDING');
      });

      it('returns null and changes nothing when the state does not match', async () => {
        const before = await store.getDelivery('msg-R1');
        let called = false;
        const result = await store.updateDelivery('msg-R1', { states: ['PENDING', 'DELIVERED'] }, () => {
          called = true;
          return { state: 'DELIVERED' };
        });
        expect(result).toBeNull();
        expect(called).toBe(false);
        expect(await store.getDelivery('msg-R1')).toEqual(before);
      });

      it('returns null and changes nothing when attempts does not match', async () => {
        const before = await store.getDelivery('msg-R1');
        expect(
          await store.updateDelivery('msg-R1', { states: ['IN_FLIGHT'], attempts: 2 }, () => ({ state: 'PENDING' })),
        ).toBeNull();
        expect(await store.getDelivery('msg-R1')).toEqual(before);
      });

      it('returns null for an unknown messageId', async () => {
        expect(await store.updateDelivery('nope', { states: ['IN_FLIGHT'] }, () => ({ stuck: true }))).toBeNull();
      });

      it('cannot change the read-only fields', async () => {
        const sneaky = {
          messageId: 'x',
          reservationId: 'x',
          guest: 'x',
          confirmationCode: 'xxxxx',
          createdAt: 'x',
          stuck: true,
        } as unknown as DeliveryPatch;
        const updated = await store.updateDelivery('msg-R1', { states: ['IN_FLIGHT'] }, () => sneaky);
        expect(updated).toMatchObject({
          messageId: 'msg-R1',
          reservationId: 'R1',
          guest: 'R1@example.com',
          confirmationCode: 'aaaaa',
          createdAt: '2026-12-20T10:00:00.000Z',
          stuck: true,
        });
        expect(await store.getDelivery('x')).toBeNull();
        expect(await store.getDelivery('msg-R1')).toEqual(updated);
      });

      it('ignores patch keys set to undefined', async () => {
        const updated = await store.updateDelivery('msg-R1', { states: ['IN_FLIGHT'] }, () => ({
          leaseUntil: undefined,
          stuck: true,
        }));
        expect(updated).toMatchObject({ leaseUntil: 1500, stuck: true });
      });

      it('gives update a copy, so changing it in place does nothing', async () => {
        await store.updateDelivery('msg-R1', { states: ['IN_FLIGHT'] }, (current) => {
          current.history.push({
            attempt: 1,
            sentAt: 'x',
            outcome: 'accepted',
            httpStatus: 200,
            latencyMs: 1,
            error: null,
          });
          current.state = 'DELIVERED';
          return {};
        });
        expect(await store.getDelivery('msg-R1')).toMatchObject({ state: 'IN_FLIGHT', history: [] });
      });
    });

    describe('mutex', () => {
      it('a failed call does not block or break later calls, and changes nothing', async () => {
        await add(store, 'R1', 'aaaaa');
        const failing = store.updateDelivery('msg-R1', { states: ['PENDING'] }, () => {
          throw new Error('boom');
        });
        const next = store.getDelivery('msg-R1');
        await expect(failing).rejects.toThrow('boom');
        expect(await next).toMatchObject({ state: 'PENDING', attempts: 0 });
        expect(await store.claimDue(1000, 10, 500)).toHaveLength(1);
      });

      it('a read started after a write sees that write', async () => {
        const p = pair('R1', 'aaaaa');
        const write = store.createBooking(p.booking, p.delivery);
        const read = store.getByReservation('R1');
        expect(await read).toEqual(p.booking);
        expect(await write).toEqual({ ok: true });
      });

      it('runs calls one at a time, in call order, even with random latency', async () => {
        await store.close();
        store = await makeStore({ latencyMs: 5 });
        const finished: number[] = [];
        const calls = Array.from({ length: 15 }, (_, i) => {
          const p = pair(`R${i}`, `c${String(i).padStart(4, '0')}`);
          const call: Promise<unknown> =
            i % 2 === 0 ? store.createBooking(p.booking, p.delivery) : store.listDeliveries();
          return call.then(() => finished.push(i));
        });
        await Promise.all(calls);
        expect(finished).toEqual([...Array(15).keys()]);
      });

      it('close() resolves only after the calls already queued have finished', async () => {
        await store.close();
        store = await makeStore({ latencyMs: 5 });
        let done = 0;
        for (let i = 0; i < 5; i++) {
          const p = pair(`R${i}`, `c000${i}`);
          void store.createBooking(p.booking, p.delivery).then(() => done++);
        }
        await store.close();
        expect(done).toBe(5);
      });
    });
  });
}

storeContract('MemoryStore', () => ({
  makeStore: async (options) => new MemoryStore(options),
}));

describe('FileStore', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'bcd-store-'));
    file = path.join(dir, 'nested', 'store.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  storeContract('FileStore', () => ({
    // A new file per store: a test that remakes its store with latency starts from empty, like MemoryStore.
    makeStore: async (options) => FileStore.open({ file: path.join(dir, `${Math.random()}.json`), ...options }),
  }));

  it('starts empty when the file does not exist, and does not create it on reads', async () => {
    const store = await FileStore.open({ file });
    expect(await store.listDeliveries()).toEqual([]);
    expect(await store.getByCode('aaaaa')).toBeNull();
    await store.close();
    await expect(readdir(dir)).resolves.toEqual([]);
  });

  it('data survives close() and a new FileStore.open on the same file', async () => {
    const first = await FileStore.open({ file });
    const { booking } = await add(first, 'R1', 'aaaaa');
    await add(first, 'R2', 'bbbbb');
    await first.claimDue(1000, 1, 500);
    await first.updateDelivery('msg-R1', { states: ['IN_FLIGHT'] }, () => ({
      history: [{ attempt: 1, sentAt: 'x', outcome: 'accepted', httpStatus: 200, latencyMs: 3, error: null }],
    }));
    const deliveries = await first.listDeliveries();
    await first.close();

    const second = await FileStore.open({ file });
    expect(await second.getByCode('aaaaa')).toEqual(booking);
    expect(await second.listDeliveries()).toEqual(deliveries);
    // Indexes are rebuilt too: uniqueness still holds after a reload.
    const again = pair('R3', 'aaaaa');
    expect(await second.createBooking(again.booking, again.delivery)).toEqual({ ok: false, reason: 'code_taken' });
    await second.close();
  });

  it('writes a version 1 JSON file and leaves no .tmp file behind', async () => {
    const store = await FileStore.open({ file });
    await add(store, 'R1', 'aaaaa');
    await store.claimDue(1000, 10, 500);
    await store.close();

    expect(await readdir(path.dirname(file))).toEqual(['store.json']);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    expect(saved).toMatchObject({
      version: 1,
      bookings: [{ reservationId: 'R1' }],
      deliveries: [{ state: 'IN_FLIGHT' }],
    });
  });

  it('a failing save rejects, keeps the old state, and does not block later calls', async () => {
    const store = await FileStore.open({ file });
    await add(store, 'R1', 'aaaaa');
    // A folder where the temp file should go makes the next save fail.
    await mkdir(`${file}.tmp`);

    const failed = pair('R2', 'bbbbb');
    await expect(store.createBooking(failed.booking, failed.delivery)).rejects.toThrow();
    expect(await store.getByReservation('R2')).toBeNull();
    expect(await store.listDeliveries()).toHaveLength(1);

    await rm(`${file}.tmp`, { recursive: true });
    await add(store, 'R3', 'ccccc');
    await store.close();

    const reopened = await FileStore.open({ file });
    expect((await reopened.listDeliveries()).map((d) => d.reservationId)).toEqual(['R1', 'R3']);
    await reopened.close();
  });

  it('refuses to open a broken file instead of starting empty', async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{ not json');
    await expect(FileStore.open({ file })).rejects.toThrow();
    await writeFile(file, JSON.stringify({ version: 2, bookings: [], deliveries: [] }));
    await expect(FileStore.open({ file })).rejects.toThrow('version 1');
  });
});

const databaseUrl = process.env.TEST_DATABASE_URL;

// Runs only with a database: TEST_DATABASE_URL=postgres://... npm test
// `pg` is an optional dependency, so pg-store and pg are imported here, inside the guarded block:
// without a database this file still loads when `pg` is not installed.
describe.skipIf(!databaseUrl)('PgStore', () => {
  let PgStore: typeof PgStoreClass;
  let admin: pg.Pool;
  const schemas: string[] = [];

  /** A fresh schema name per store, so every store starts empty. PgStore.open creates it. */
  const newSchema = () => {
    const schema = `test_${randomUUID().replaceAll('-', '')}`;
    schemas.push(schema);
    return schema;
  };
  const open = (schema: string, options: { latencyMs?: number } = {}) =>
    PgStore.open({ connectionString: databaseUrl!, schema, ...options });

  beforeAll(async () => {
    ({ PgStore } = await import('../../src/store/pg-store'));
    const { default: pgModule } = await import('pg');
    admin = new pgModule.Pool({ connectionString: databaseUrl });
  });

  // Runs after the contract's own afterEach, so its stores are closed by then.
  afterEach(async () => {
    for (const schema of schemas.splice(0)) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  });

  afterAll(async () => {
    await admin.end();
  });

  storeContract('PgStore', () => ({
    makeStore: async (options) => open(newSchema(), options),
  }));

  it('data survives close() and a new PgStore.open on the same schema', async () => {
    const schema = newSchema();
    const first = await open(schema);
    const { booking } = await add(first, 'R1', 'aaaaa');
    const second = await add(first, 'R2', 'bbbbb');
    await first.claimDue(1000, 1, 500);
    await first.updateDelivery('msg-R1', { states: ['IN_FLIGHT'] }, () => ({
      history: [{ attempt: 1, sentAt: 'x', outcome: 'accepted', httpStatus: 200, latencyMs: 3, error: null }],
      wokenAt: 1200,
    }));
    const deliveries = await first.listDeliveries();
    await first.close();

    const reopened = await open(schema);
    expect(await reopened.getByCode('aaaaa')).toEqual(booking);
    expect(await reopened.listDeliveries()).toEqual(deliveries);
    expect((await reopened.getDelivery('msg-R1'))?.wokenAt).toBe(1200);
    expect(await reopened.snapshot()).toEqual({ bookings: [booking, second.booking], deliveries });
    // The unique constraint is still there after a reopen.
    const again = pair('R3', 'aaaaa');
    expect(await reopened.createBooking(again.booking, again.delivery)).toEqual({ ok: false, reason: 'code_taken' });
    await reopened.close();
  });

  it('two processes on one schema never claim the same delivery', async () => {
    const schema = newSchema();
    const a = await open(schema);
    const b = await open(schema);
    for (let i = 0; i < 50; i++) await add(a, `R${i}`, `c${String(i).padStart(4, '0')}`);

    const [fromA, fromB] = await Promise.all([a.claimDue(1000, 50, 500), b.claimDue(1000, 50, 500)]);
    const ids = [...fromA, ...fromB].map((d) => d.messageId);
    expect(ids).toHaveLength(50);
    expect(new Set(ids).size).toBe(50);
    expect((await a.listDeliveries()).every((d) => d.state === 'IN_FLIGHT' && d.attempts === 1)).toBe(true);
    await a.close();
    await b.close();
  });

  it('two processes booking different reservations with one code get exactly one ok', async () => {
    const schema = newSchema();
    const a = await open(schema);
    const b = await open(schema);
    const first = pair('R1', 'aaaaa');
    const second = pair('R2', 'aaaaa');

    const results = await Promise.all([
      a.createBooking(first.booking, first.delivery),
      b.createBooking(second.booking, second.delivery),
    ]);
    expect(results).toContainEqual({ ok: true });
    expect(results).toContainEqual({ ok: false, reason: 'code_taken' });
    expect(await a.listDeliveries()).toHaveLength(1);
    await a.close();
    await b.close();
  });

  it('a database error it does not expect leaves without the row values', async () => {
    const store = await open(newSchema());
    await add(store, 'R1', 'aaaaa');
    // Same messageId, new reservation and code: only the deliveries primary key refuses it.
    const clash = pair('R2', 'bbbbb', { messageId: 'msg-R1' });
    const error = await store.createBooking(clash.booking, clash.delivery).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty('detail');
    expect((error as Error).message).not.toContain('bbbbb');
    expect(await store.getByReservation('R2')).toBeNull();
    await store.close();
  });
});
