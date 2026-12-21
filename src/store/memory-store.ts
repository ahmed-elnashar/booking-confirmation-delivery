import type {
  Booking,
  ChangeContactResult,
  Contact,
  CreateBookingResult,
  Delivery,
  DeliveryExpectation,
  DeliveryPatch,
  Store,
} from '../types';
import { StoreState } from './state';

export interface MemoryStoreOptions {
  /** Every call first waits a random 0..latencyMs ms, to make races show up in tests and demos. */
  latencyMs?: number;
}

/** Fields a patch may never change. The contact and sendsToOldContacts change only in changeContact. */
const READ_ONLY_FIELDS = [
  'messageId',
  'reservationId',
  'guest',
  'channel',
  'confirmationCode',
  'createdAt',
  'sendsToOldContacts',
] as const;

export class MemoryStore implements Store {
  private state = new StoreState();
  private readonly latencyMs: number;
  /** Tail of the mutex chain. Every call, reads too, runs after the one before it settled. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(options: MemoryStoreOptions = {}) {
    this.latencyMs = options.latencyMs ?? 0;
  }

  createBooking(booking: Booking, delivery: Delivery): Promise<CreateBookingResult> {
    return this.write<CreateBookingResult>((draft) => {
      // Reservation first: the contract says reservation_exists wins when both checks fail.
      const existing = draft.bookings.get(booking.reservationId);
      if (existing) {
        return {
          result: { ok: false, reason: 'reservation_exists', booking: structuredClone(existing) },
          changed: false,
        };
      }
      if (draft.reservationByCode.has(booking.confirmationCode)) {
        return { result: { ok: false, reason: 'code_taken' }, changed: false };
      }
      draft.insert(structuredClone(booking), structuredClone(delivery));
      return { result: { ok: true }, changed: true };
    });
  }

  getByCode(confirmationCode: string): Promise<Booking | null> {
    return this.read((state) => {
      const reservationId = state.reservationByCode.get(confirmationCode);
      return reservationId === undefined ? undefined : state.bookings.get(reservationId);
    });
  }

  getByReservation(reservationId: string): Promise<Booking | null> {
    return this.read((state) => state.bookings.get(reservationId));
  }

  getDelivery(messageId: string): Promise<Delivery | null> {
    return this.read((state) => state.deliveries.get(messageId));
  }

  getDeliveryByReservation(reservationId: string): Promise<Delivery | null> {
    return this.read((state) => {
      const messageId = state.messageIdByReservation.get(reservationId);
      return messageId === undefined ? undefined : state.deliveries.get(messageId);
    });
  }

  claimDue(now: number, limit: number, leaseMs: number): Promise<Delivery[]> {
    return this.write((draft) => {
      const due = [...draft.deliveries.values()]
        .filter((d) => d.state === 'PENDING' && d.nextAttemptAt <= now)
        // Array sort is stable, so equal times keep insertion order (oldest booking first).
        .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt)
        .slice(0, Math.max(0, limit));

      const claimed = due.map((d): Delivery => ({
        ...d,
        state: 'IN_FLIGHT',
        attempts: d.attempts + 1,
        leaseUntil: now + leaseMs,
      }));
      for (const d of claimed) draft.deliveries.set(d.messageId, d);
      return { result: structuredClone(claimed), changed: claimed.length > 0 };
    });
  }

  updateDelivery(
    messageId: string,
    expect: DeliveryExpectation,
    update: (current: Delivery) => DeliveryPatch,
  ): Promise<Delivery | null> {
    return this.write((draft) => {
      const current = draft.deliveries.get(messageId);
      const matches =
        current !== undefined &&
        expect.states.includes(current.state) &&
        (expect.attempts === undefined || current.attempts === expect.attempts);
      if (!matches) return { result: null, changed: false };

      // The callback gets a copy, so it cannot change the store behind our back.
      const patch: Record<string, unknown> = { ...update(structuredClone(current)) };
      for (const field of READ_ONLY_FIELDS) delete patch[field];
      // An explicit undefined in a Partial means "not given", not "erase this field".
      for (const key of Object.keys(patch)) if (patch[key] === undefined) delete patch[key];

      const next: Delivery = structuredClone({ ...current, ...patch });
      draft.deliveries.set(messageId, next);
      return { result: structuredClone(next), changed: true };
    });
  }

  changeContact(
    reservationId: string,
    now: number,
    next: (current: Contact) => Contact | null,
  ): Promise<ChangeContactResult> {
    return this.write<ChangeContactResult>((draft) => {
      const booking = draft.bookings.get(reservationId);
      const messageId = draft.messageIdByReservation.get(reservationId);
      const delivery = messageId === undefined ? undefined : draft.deliveries.get(messageId);
      if (!booking || !delivery) return { result: { ok: false, reason: 'not_found' }, changed: false };

      // The order of these checks is the contract: "same contact" wins over "already delivered".
      const contact = next(contactOf(booking));
      if (contact === null) {
        return { result: { ok: true, changed: false, delivery: structuredClone(delivery) }, changed: false };
      }
      if (delivery.state === 'DELIVERED') {
        return {
          result: { ok: false, reason: 'already_delivered', delivery: structuredClone(delivery) },
          changed: false,
        };
      }

      const reset: Delivery = {
        ...delivery,
        state: 'PENDING',
        nextAttemptAt: now,
        leaseUntil: null,
        wokenAt: null,
        stuck: false,
        sendsToOldContacts: delivery.attempts,
      };
      // Missing and 0 mean the same, and a record only gets the new keys when they have a value.
      if (reset.sendsToOldContacts === 0) delete reset.sendsToOldContacts;
      const changed = withContact(reset, contact);
      draft.bookings.set(reservationId, withContact(booking, contact));
      draft.deliveries.set(delivery.messageId, changed);
      return { result: { ok: true, changed: true, delivery: structuredClone(changed) }, changed: true };
    });
  }

  listDeliveries(): Promise<Delivery[]> {
    return this.run(() => structuredClone([...this.state.deliveries.values()]));
  }

  async close(): Promise<void> {
    // A call can join the chain while we wait, so wait until the tail stops moving.
    let tail: Promise<unknown>;
    do {
      tail = this.tail;
      await tail;
    } while (tail !== this.tail);
  }

  /**
   * Called inside the mutex after a write changed the state, with the new state. The new state only
   * becomes visible if this resolves. MemoryStore keeps nothing outside memory.
   */
  protected async commit(_next: StoreState): Promise<void> {}

  /** Replaces the whole state. Only for loading, before the store is used. */
  protected load(state: StoreState): void {
    this.state = state;
  }

  private read<T>(get: (state: StoreState) => T | undefined): Promise<T | null> {
    return this.run(() => {
      const value = get(this.state);
      return value === undefined ? null : structuredClone(value);
    });
  }

  /**
   * Runs `mutate` on a clone of the state and swaps it in only after commit() succeeded. A write
   * that throws or fails to save leaves the state exactly as it was.
   */
  private write<T>(mutate: (draft: StoreState) => { result: T; changed: boolean }): Promise<T> {
    return this.run(async () => {
      const draft = this.state.clone();
      const { result, changed } = mutate(draft);
      if (changed) {
        await this.commit(draft);
        this.state = draft;
      }
      return result;
    });
  }

  private run<T>(task: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      await this.simulateLatency();
      return task();
    });
    // The next call waits for this one to settle, but must not inherit its error.
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async simulateLatency(): Promise<void> {
    if (this.latencyMs <= 0) return;
    const ms = Math.random() * this.latencyMs;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/** A new object, so `next` cannot change the stored booking. No channel key when there is none. */
function contactOf(booking: Booking): Contact {
  return booking.channel === undefined ? { guest: booking.guest } : { guest: booking.guest, channel: booking.channel };
}

/** A copy with the new contact. Only guest and channel are taken from it, never other keys. */
function withContact<T extends Booking | Delivery>(record: T, contact: Contact): T {
  const copy: T = { ...record, guest: contact.guest };
  // A missing channel removes the stored one: the key goes, it is not kept as undefined.
  if (contact.channel === undefined) delete copy.channel;
  else copy.channel = contact.channel;
  return copy;
}
