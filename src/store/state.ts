import type { Booking, Delivery } from '../types';

/** The on-disk shape of the store. */
export interface Snapshot {
  version: 1;
  bookings: Booking[];
  deliveries: Delivery[];
}

/**
 * The in-memory data with its indexes.
 *
 * Objects inside are never changed in place: an update stores a new object. That keeps clone()
 * cheap (it copies the maps, not the objects) and lets a write work on a clone that is thrown away
 * if anything fails before it is committed.
 */
export class StoreState {
  /** By reservationId. */
  readonly bookings = new Map<string, Booking>();
  /** confirmationCode to reservationId. */
  readonly reservationByCode = new Map<string, string>();
  /** By messageId. */
  readonly deliveries = new Map<string, Delivery>();
  /** reservationId to messageId. */
  readonly messageIdByReservation = new Map<string, string>();

  insert(booking: Booking, delivery: Delivery): void {
    if (delivery.reservationId !== booking.reservationId || delivery.confirmationCode !== booking.confirmationCode) {
      throw new Error('delivery does not belong to the booking');
    }
    if (this.deliveries.has(delivery.messageId)) {
      throw new Error('duplicate messageId');
    }
    this.bookings.set(booking.reservationId, booking);
    this.reservationByCode.set(booking.confirmationCode, booking.reservationId);
    this.deliveries.set(delivery.messageId, delivery);
    this.messageIdByReservation.set(booking.reservationId, delivery.messageId);
  }

  clone(): StoreState {
    const copy = new StoreState();
    for (const [key, value] of this.bookings) copy.bookings.set(key, value);
    for (const [key, value] of this.reservationByCode) copy.reservationByCode.set(key, value);
    for (const [key, value] of this.deliveries) copy.deliveries.set(key, value);
    for (const [key, value] of this.messageIdByReservation) copy.messageIdByReservation.set(key, value);
    return copy;
  }

  toSnapshot(): Snapshot {
    return { version: 1, bookings: [...this.bookings.values()], deliveries: [...this.deliveries.values()] };
  }

  static fromSnapshot(snapshot: Snapshot): StoreState {
    const state = new StoreState();
    const deliveryByReservation = new Map(snapshot.deliveries.map((d) => [d.reservationId, d]));
    for (const booking of snapshot.bookings) {
      const delivery = deliveryByReservation.get(booking.reservationId);
      if (!delivery) throw new Error(`no delivery for reservation ${booking.reservationId}`);
      if (state.bookings.has(booking.reservationId) || state.reservationByCode.has(booking.confirmationCode)) {
        throw new Error(`duplicate booking for reservation ${booking.reservationId}`);
      }
      state.insert(booking, delivery);
    }
    if (state.deliveries.size !== snapshot.deliveries.length) {
      throw new Error('some deliveries have no booking');
    }
    return state;
  }
}
