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
import type { ChangeContactResult, Contact } from '../../src/types';
import { vi } from 'vitest';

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

const SMS = { guest: '+201001234567', channel: 'sms' } as const;
const EMAIL = { guest: 'ana@example.com', channel: 'email' } as const;

/** Like add, but the booking and the delivery have the SMS contact. */
async function addSms(store: Store, reservationId: string, code: string, delivery: Partial<Delivery> = {}) {
  const p = pair(reservationId, code, { ...SMS, ...delivery });
  p.booking = { ...p.booking, ...SMS };
  expect(await store.createBooking(p.booking, p.delivery)).toEqual({ ok: true });
  return p;
}

/** A `next` like the route's: null when the booking already has this contact. */
const changeTo = (contact: Contact) => (current: Contact) =>
  current.guest === contact.guest && current.channel === contact.channel ? null : { ...contact };

/** The write the ack route makes: complete the delivery if it is still open. */
const ackStyle = (store: Store, messageId: string) =>
  store.updateDelivery(messageId, { states: ['PENDING', 'IN_FLIGHT'] }, () => ({
    state: 'DELIVERED',
    leaseUntil: null,
    deliveredAt: '2026-12-20T11:00:00.000Z',
  }));

/**
 * A change to EMAIL and an ack-style update ran at once on a booking without a channel. Checks that
 * every reader sees the same one of the two valid ends, and returns which one it was.
 */
async function expectOneEnd(
  readers: Store[],
  reservationId: string,
  change: ChangeContactResult,
  acked: Delivery | null,
): Promise<'ack first' | 'change first'> {
  const booking = await readers[0]!.getByReservation(reservationId);
  const delivery = await readers[0]!.getDeliveryByReservation(reservationId);
  for (const other of readers.slice(1)) {
    expect(await other.getByReservation(reservationId)).toEqual(booking);
    expect(await other.getDeliveryByReservation(reservationId)).toEqual(delivery);
  }
  // The update matches in both orders, because a change leaves the delivery PENDING.
  expect(acked).not.toBeNull();
  expect(delivery).toEqual(acked);
  expect(delivery?.state).toBe('DELIVERED');

  if (change.ok) {
    expect(change.changed).toBe(true);
    expect(booking).toMatchObject(EMAIL);
    expect(delivery).toMatchObject({ ...EMAIL, sendsToOldContacts: 1 });
    return 'change first';
  }
  expect(change).toEqual({ ok: false, reason: 'already_delivered', delivery });
  const oldGuest = `${reservationId}@example.com`;
  expect(booking?.guest).toBe(oldGuest);
  expect(booking).not.toHaveProperty('channel');
  expect(delivery?.guest).toBe(oldGuest);
  expect(delivery).not.toHaveProperty('channel');
  expect(delivery).not.toHaveProperty('sendsToOldContacts');
  return 'ack first';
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

    describe('changeContact', () => {
      it('changeContact changes the booking and the delivery in one write and makes it due now', async () => {
        const { booking } = await addSms(store, 'R1', 'aaaaa', { nextAttemptAt: 5000 });
        const seen: Contact[] = [];
        const result = await store.changeContact('R1', 1000, (current) => {
          seen.push(current);
          return { ...EMAIL };
        });
        expect(seen).toStrictEqual([{ ...SMS }]);
        expect(result).toMatchObject({ ok: true, changed: true, delivery: { ...EMAIL, state: 'PENDING' } });
        const changed = { ...booking, ...EMAIL };
        expect(await store.getByReservation('R1')).toEqual(changed);
        expect(await store.getByCode('aaaaa')).toEqual(changed);
        expect(await store.getDelivery('msg-R1')).toMatchObject({ ...EMAIL, nextAttemptAt: 1000 });
        if (result.ok) expect(await store.getDelivery('msg-R1')).toEqual(result.delivery);
        expect((await store.claimDue(1000, 10, 500)).map((d) => d.messageId)).toEqual(['msg-R1']);

        // A contact without a channel removes the key from both records.
        await store.changeContact('R1', 1000, () => ({ guest: 'R1-new' }));
        expect(await store.getByReservation('R1')).not.toHaveProperty('channel');
        expect(await store.getDelivery('msg-R1')).not.toHaveProperty('channel');
        expect((await store.getDelivery('msg-R1'))?.guest).toBe('R1-new');

        // A booking from before change 1 gets no channel key in `next`, and a channel adds the key.
        const old = await add(store, 'R2', 'bbbbb');
        const oldSeen: Contact[] = [];
        await store.changeContact('R2', 1000, (current) => {
          oldSeen.push(current);
          return { ...SMS };
        });
        expect(oldSeen).toStrictEqual([{ guest: 'R2@example.com' }]);
        expect(await store.getByReservation('R2')).toEqual({ ...old.booking, ...SMS });
        expect(await store.getDelivery('msg-R2')).toMatchObject(SMS);
      });

      it('it clears the lease, wokenAt and stuck, keeps attempts, messageId, code, history and ignoredAcks, and sets sendsToOldContacts to attempts', async () => {
        const history: Delivery['history'] = [
          { attempt: 4, sentAt: 'x', outcome: 'accepted', httpStatus: 200, latencyMs: 3, error: null },
        ];
        await addSms(store, 'R1', 'aaaaa', {
          state: 'IN_FLIGHT',
          attempts: 4,
          leaseUntil: 9999,
          stuck: true,
          wokenAt: 1200,
          history,
          ignoredAcks: 3,
        });
        const before = (await store.getDelivery('msg-R1'))!;
        const result = await store.changeContact('R1', 2000, changeTo(EMAIL));
        expect(result).toMatchObject({ ok: true, changed: true });
        const after = (await store.getDelivery('msg-R1'))!;
        if (result.ok) expect(after).toEqual(result.delivery);

        // The stores keep a cleared wokenAt as null or leave it out, both mean "not set".
        const { wokenAt: wokenBefore, ...restBefore } = before;
        const { wokenAt, ...rest } = after;
        expect(wokenBefore).toBe(1200);
        expect(wokenAt ?? null).toBeNull();
        expect(rest).toEqual({
          ...restBefore,
          ...EMAIL,
          state: 'PENDING',
          nextAttemptAt: 2000,
          leaseUntil: null,
          stuck: false,
          sendsToOldContacts: 4,
        });
        expect(after).toMatchObject({
          messageId: 'msg-R1',
          confirmationCode: 'aaaaa',
          attempts: 4,
          history,
          ignoredAcks: 3,
        });
      });

      it('an IN_FLIGHT delivery goes back to PENDING, and the next claimDue returns it with the new contact', async () => {
        await addSms(store, 'R1', 'aaaaa');
        await store.claimDue(1000, 10, 500);
        expect(await store.claimDue(1100, 10, 500)).toEqual([]);

        expect(await store.changeContact('R1', 1100, changeTo(EMAIL))).toMatchObject({
          ok: true,
          changed: true,
          delivery: { state: 'PENDING', leaseUntil: null, attempts: 1 },
        });
        const claimed = await store.claimDue(1100, 10, 500);
        expect(claimed).toHaveLength(1);
        expect(claimed[0]).toMatchObject({
          ...EMAIL,
          messageId: 'msg-R1',
          state: 'IN_FLIGHT',
          attempts: 2,
          leaseUntil: 1600,
          sendsToOldContacts: 1,
        });
      });

      it('a DELIVERED delivery gives already_delivered and nothing is written', async () => {
        const { booking } = await addSms(store, 'R1', 'aaaaa', {
          state: 'DELIVERED',
          attempts: 2,
          deliveredAt: '2026-12-20T11:00:00.000Z',
        });
        const before = await store.getDelivery('msg-R1');
        expect(await store.changeContact('R1', 1000, changeTo(EMAIL))).toEqual({
          ok: false,
          reason: 'already_delivered',
          delivery: before,
        });
        expect(await store.getByReservation('R1')).toEqual(booking);
        expect(await store.getDelivery('msg-R1')).toEqual(before);
      });

      it('an unknown reservation gives not_found', async () => {
        await add(store, 'R1', 'aaaaa');
        let called = false;
        const result = await store.changeContact('nope', 1000, () => {
          called = true;
          return { ...EMAIL };
        });
        expect(result).toEqual({ ok: false, reason: 'not_found' });
        expect(called).toBe(false);
      });

      it('when next returns null nothing is written, also for a DELIVERED delivery', async () => {
        const open = await addSms(store, 'R1', 'aaaaa', { nextAttemptAt: 5000 });
        const done = await addSms(store, 'R2', 'bbbbb', {
          state: 'DELIVERED',
          deliveredAt: '2026-12-20T11:00:00.000Z',
        });
        const before = await store.listDeliveries();

        // `next` gets a copy: changing it in place does nothing.
        const result = await store.changeContact('R1', 1000, (current) => {
          current.guest = 'changed';
          return null;
        });
        expect(result).toEqual({ ok: true, changed: false, delivery: before[0] });
        expect(await store.changeContact('R2', 1000, changeTo(SMS))).toEqual({
          ok: true,
          changed: false,
          delivery: before[1],
        });
        expect(await store.getByReservation('R1')).toEqual(open.booking);
        expect(await store.getByReservation('R2')).toEqual(done.booking);
        expect(await store.listDeliveries()).toEqual(before);
      });

      it('updateDelivery cannot change guest, channel or sendsToOldContacts, and can change ignoredAcks', async () => {
        await addSms(store, 'R1', 'aaaaa', { attempts: 2 });
        await store.changeContact('R1', 1000, changeTo(EMAIL));
        await add(store, 'R2', 'bbbbb');
        const sneaky = {
          guest: 'x',
          channel: 'sms',
          sendsToOldContacts: 0,
          ignoredAcks: 5,
        } as unknown as DeliveryPatch;

        const updated = await store.updateDelivery('msg-R1', { states: ['PENDING'] }, () => sneaky);
        expect(updated).toMatchObject({ ...EMAIL, sendsToOldContacts: 2, ignoredAcks: 5 });
        expect(await store.getDelivery('msg-R1')).toEqual(updated);
        expect(await store.updateDelivery('msg-R1', { states: ['PENDING'] }, () => ({ ignoredAcks: 6 }))).toMatchObject(
          { ignoredAcks: 6 },
        );
        expect((await store.getDelivery('msg-R1'))?.ignoredAcks).toBe(6);

        // On a delivery without a channel the patch cannot add one either.
        const old = await store.updateDelivery('msg-R2', { states: ['PENDING'] }, () => sneaky);
        expect(old).toMatchObject({ guest: 'R2@example.com', ignoredAcks: 5 });
        expect(old).not.toHaveProperty('channel');
        expect(old).not.toHaveProperty('sendsToOldContacts');
        expect(await store.getDelivery('msg-R2')).toEqual(old);
      });

      it('20 changeContact calls at once to the same new contact: one change, 19 unchanged', async () => {
        await store.close();
        store = await makeStore({ latencyMs: 5 });
        const { booking } = await addSms(store, 'R1', 'aaaaa');

        const results = await Promise.all(
          Array.from({ length: 20 }, () => store.changeContact('R1', 1000, changeTo(EMAIL))),
        );
        expect(results.filter((r) => r.ok && r.changed)).toHaveLength(1);
        expect(results.filter((r) => r.ok && !r.changed)).toHaveLength(19);
        expect(await store.getByReservation('R1')).toEqual({ ...booking, ...EMAIL });
        expect(await store.getDelivery('msg-R1')).toMatchObject({ ...EMAIL, state: 'PENDING', nextAttemptAt: 1000 });
      });

      it('a change and an ack-style update at once, 50 rounds: always one of the two valid end states', async () => {
        await store.close();
        store = await makeStore({ latencyMs: 5 });
        const ends = new Set<string>();
        for (let i = 0; i < 50; i++) {
          const id = `R${i}`;
          await add(store, id, `c${String(i).padStart(4, '0')}`, { state: 'IN_FLIGHT', attempts: 1, leaseUntil: 9999 });
          // One process runs its calls in call order, so swap the order to reach both ends.
          const change = () => store.changeContact(id, 1000, changeTo(EMAIL));
          const ack = () => ackStyle(store, `msg-${id}`);
          const [changed, acked] =
            i % 2 === 0
              ? await Promise.all([change(), ack()])
              : await Promise.all([ack(), change()]).then(([a, c]) => [c, a] as const);
          ends.add(await expectOneEnd([store], id, changed, acked));
        }
        expect([...ends].sort()).toEqual(['ack first', 'change first']);
      });

      it('the result is a copy: changing it does not change the store', async () => {
        await addSms(store, 'R1', 'aaaaa');
        await addSms(store, 'R2', 'bbbbb', { state: 'DELIVERED', deliveredAt: '2026-12-20T11:00:00.000Z' });
        const entry = {
          attempt: 9,
          sentAt: 'x',
          outcome: 'rejected',
          httpStatus: 500,
          latencyMs: 1,
          error: null,
        } as const;

        const results = [
          await store.changeContact('R1', 1000, changeTo(EMAIL)),
          await store.changeContact('R1', 1000, changeTo(EMAIL)),
          await store.changeContact('R2', 1000, changeTo(EMAIL)),
        ];
        const before = await store.listDeliveries();
        for (const result of results) {
          if (!('delivery' in result)) throw new Error('expected a delivery in the result');
          result.delivery.guest = 'changed';
          result.delivery.state = 'IN_FLIGHT';
          result.delivery.history.push(entry);
        }
        expect(await store.listDeliveries()).toEqual(before);
        expect((await store.getByReservation('R1'))?.guest).toBe(EMAIL.guest);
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

  it('a v1.3 store file loads, a change on it works, and the change and ignoredAcks survive a reopen', async () => {
    // The exact records v1.3 wrote: none of the change 1 fields, and no wokenAt.
    const booking = {
      reservationId: 'R1',
      guest: 'R1@example.com',
      confirmationCode: 'aaaaa',
      createdAt: '2026-12-20T10:00:00.000Z',
    };
    const delivery = {
      messageId: 'msg-R1',
      reservationId: 'R1',
      guest: 'R1@example.com',
      confirmationCode: 'aaaaa',
      state: 'IN_FLIGHT',
      attempts: 2,
      nextAttemptAt: 0,
      leaseUntil: 9999,
      stuck: false,
      createdAt: '2026-12-20T10:00:00.000Z',
      deliveredAt: null,
      history: [{ attempt: 2, sentAt: 'x', outcome: 'accepted', httpStatus: 200, latencyMs: 3, error: null }],
    };
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, bookings: [booking], deliveries: [delivery] }));

    const first = await FileStore.open({ file });
    expect(await first.getByReservation('R1')).toStrictEqual(booking);
    expect(await first.getDelivery('msg-R1')).toStrictEqual(delivery);
    expect(await first.changeContact('R1', 3000, changeTo(EMAIL))).toMatchObject({ ok: true, changed: true });
    await first.updateDelivery('msg-R1', { states: ['PENDING'] }, () => ({ ignoredAcks: 1 }));
    const changedBooking = await first.getByReservation('R1');
    const deliveries = await first.listDeliveries();
    await first.close();

    const second = await FileStore.open({ file });
    expect(await second.getByReservation('R1')).toStrictEqual(changedBooking);
    expect(await second.listDeliveries()).toEqual(deliveries);
    expect(changedBooking).toEqual({ ...booking, ...EMAIL });
    expect(deliveries[0]).toMatchObject({ ...EMAIL, attempts: 2, sendsToOldContacts: 2, ignoredAcks: 1 });
    await second.close();
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ version: 1 });
  });

  it('a failed save during a change leaves the booking and the delivery as they were', async () => {
    const store = await FileStore.open({ file });
    const { booking } = await add(store, 'R1', 'aaaaa');
    await add(store, 'R2', 'bbbbb', { state: 'DELIVERED', deliveredAt: '2026-12-20T11:00:00.000Z' });
    const before = await store.listDeliveries();
    // A folder where the temp file should go makes the next save fail.
    await mkdir(`${file}.tmp`);

    await expect(store.changeContact('R1', 1000, changeTo(EMAIL))).rejects.toThrow();
    expect(await store.getByReservation('R1')).toEqual(booking);
    expect(await store.listDeliveries()).toEqual(before);

    // The two "nothing is written" answers do not save, so they still work while saving fails.
    expect(await store.changeContact('R1', 1000, () => null)).toMatchObject({ ok: true, changed: false });
    expect(await store.changeContact('R2', 1000, changeTo(EMAIL))).toMatchObject({
      ok: false,
      reason: 'already_delivered',
    });

    await rm(`${file}.tmp`, { recursive: true });
    await store.close();
    const reopened = await FileStore.open({ file });
    expect(await reopened.getByReservation('R1')).toEqual(booking);
    expect(await reopened.listDeliveries()).toEqual(before);
    await reopened.close();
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

  it('two processes: one changes the contact while the other acks, 30 rounds: one result, seen by both', async () => {
    const schema = newSchema();
    const a = await open(schema, { latencyMs: 5 });
    const b = await open(schema, { latencyMs: 5 });
    for (let i = 0; i < 30; i++) {
      const id = `R${i}`;
      await add(a, id, `c${String(i).padStart(4, '0')}`, { state: 'IN_FLIGHT', attempts: 1, leaseUntil: 9999 });
      // Swap which process changes and which acks, so both directions are tried.
      const [changer, acker] = i % 2 === 0 ? [a, b] : [b, a];
      const [changed, acked] = await Promise.all([
        changer.changeContact(id, 1000, changeTo(EMAIL)),
        ackStyle(acker, `msg-${id}`),
      ]);
      await expectOneEnd([a, b], id, changed, acked);
    }
    await a.close();
    await b.close();
  });

  /** Every column of the two tables, so a new database and an upgraded one can be compared. */
  const columns = async (schema: string) =>
    (
      await admin.query(
        `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
         WHERE table_schema = $1 ORDER BY table_name, column_name`,
        [schema],
      )
    ).rows;

  it('tables without the new columns get them at open, and old rows read as before', async () => {
    const fresh = newSchema();
    await (await open(fresh)).close();
    const schema = newSchema();
    const first = await open(schema);
    const { booking } = await add(first, 'R1', 'aaaaa');
    await first.claimDue(1000, 10, 500);
    const delivery = await first.getDelivery('msg-R1');
    await first.close();

    await admin.query(`ALTER TABLE "${schema}".bookings DROP COLUMN channel`);
    await admin.query(
      `ALTER TABLE "${schema}".deliveries DROP COLUMN channel, DROP COLUMN sends_to_old_contacts, DROP COLUMN ignored_acks`,
    );
    const dropped = (await columns(schema)).map((c) => `${c.table_name}.${c.column_name}`);
    for (const name of [
      'bookings.channel',
      'deliveries.channel',
      'deliveries.sends_to_old_contacts',
      'deliveries.ignored_acks',
    ]) {
      expect(dropped).not.toContain(name);
    }

    const reopened = await open(schema);
    expect(await columns(schema)).toEqual(await columns(fresh));
    expect(await reopened.getByReservation('R1')).toStrictEqual(booking);
    expect(await reopened.getDelivery('msg-R1')).toStrictEqual(delivery);
    expect(await reopened.changeContact('R1', 2000, changeTo(EMAIL))).toMatchObject({
      ok: true,
      changed: true,
      delivery: { ...EMAIL, sendsToOldContacts: 1 },
    });
    await reopened.close();
  });

  it('a second open on current tables runs no ALTER TABLE', async () => {
    const { default: pgModule } = await import('pg');
    /** Opens and closes a store on the schema, and returns the SQL texts its connections sent. */
    const sqlOfOpen = async (schema: string) => {
      const query = vi.spyOn(pgModule.Client.prototype, 'query');
      try {
        await (await open(schema)).close();
        const texts = query.mock.calls.map(([q]) => (typeof q === 'string' ? q : (q as { text: string }).text));
        return texts;
      } finally {
        query.mockRestore();
      }
    };
    const schema = newSchema();

    // The first open makes the tables without the new columns, so it must add them: the spy sees it.
    expect((await sqlOfOpen(schema)).filter((sql) => sql.includes('ALTER TABLE'))).toHaveLength(2);
    const second = await sqlOfOpen(schema);
    expect(second.some((sql) => sql.includes('information_schema.columns'))).toBe(true);
    expect(second.filter((sql) => sql.includes('ALTER TABLE'))).toEqual([]);
  });

  it('the change and ignoredAcks survive close and a new open', async () => {
    const schema = newSchema();
    const first = await open(schema);
    await addSms(first, 'R1', 'aaaaa');
    await first.claimDue(1000, 10, 500);
    await first.changeContact('R1', 1100, changeTo(EMAIL));
    await first.updateDelivery('msg-R1', { states: ['PENDING'] }, () => ({ ignoredAcks: 2 }));
    const booking = await first.getByReservation('R1');
    const deliveries = await first.listDeliveries();
    await first.close();

    const reopened = await open(schema);
    expect(await reopened.getByReservation('R1')).toStrictEqual(booking);
    expect(await reopened.listDeliveries()).toStrictEqual(deliveries);
    expect(await reopened.snapshot()).toStrictEqual({ bookings: [booking], deliveries });
    expect(booking).toMatchObject(EMAIL);
    expect(deliveries[0]).toMatchObject({ ...EMAIL, sendsToOldContacts: 1, ignoredAcks: 2 });
    await reopened.close();
  });
});
