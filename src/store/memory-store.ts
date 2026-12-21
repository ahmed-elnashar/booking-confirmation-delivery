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

/** Fields a patch may never change. */
const READ_ONLY_FIELDS = ['messageId', 'reservationId', 'guest', 'confirmationCode', 'createdAt'] as const;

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

  // Change 1, not built yet: the store lane replaces this.
  changeContact(
    _reservationId: string,
    _now: number,
    _next: (current: Contact) => Contact | null,
  ): Promise<ChangeContactResult> {
    return Promise.reject(new Error('changeContact is not built yet'));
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
