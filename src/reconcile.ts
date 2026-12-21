// "Do the books add up?" A pure check of a store snapshot, and optionally of what the devices show.
// No I/O here: scripts/reconcile.ts and scripts/chaos.ts read the data and pass it in.

import { maskContact } from './contacts';
import type { Booking, Delivery } from './types';

/** What one guest's device has shown. A guest-sim DeviceView fits this shape as it is. */
export interface DeviceCount {
  guest: string;
  /** Every arrival that was stored or matched a stored message. */
  received: number;
  /** Different messages shown. */
  displayed: number;
  /** The messages the device has shown, one entry per message it stored. */
  inbox: { messageId: string; confirmationCode: string }[];
}

export interface ReconcileCounts {
  bookings: number;
  deliveries: number;
  pending: number;
  inFlight: number;
  delivered: number;
  /** Deliveries flagged stuck right now. The ack clears the flag, so a delivered one is never counted. */
  stuck: number;
  /** Messages a device shows while the store does not have them DELIVERED yet: the ack may be on its way. */
  awaitingAck: number;
  /** Copies on the device of an old contact after a contact change: expected, so not a problem. Only set above 0. */
  onOldContact?: number;
}

export interface ReconcileProblem {
  /** A short stable name of the check that failed. */
  kind: string;
  /** A reservationId, a messageId or a guest. Never a confirmation code. */
  id: string;
  detail: string;
}

export interface ReconcileResult {
  ok: boolean;
  counts: ReconcileCounts;
  problems: ReconcileProblem[];
}

export interface ReconcileSnapshot {
  bookings: Booking[];
  deliveries: Delivery[];
}

/**
 * Every problem names a booking by reservationId and a message by messageId. The code is a secret,
 * and this output goes to a terminal or a log, so no detail below ever includes one.
 */
export function reconcile(snapshot: ReconcileSnapshot, devices?: DeviceCount[]): ReconcileResult {
  const problems: ReconcileProblem[] = [];
  const add = (kind: string, id: string, detail: string) => problems.push({ kind, id, detail });

  // Bookings: unique reservationId and unique code. The first one wins, later ones are reported.
  const bookingByReservation = new Map<string, Booking>();
  const reservationByCode = new Map<string, string>();
  for (const booking of snapshot.bookings) {
    if (bookingByReservation.has(booking.reservationId)) {
      add('duplicate_reservation', booking.reservationId, 'more than one booking has this reservationId');
      continue;
    }
    bookingByReservation.set(booking.reservationId, booking);
    const owner = reservationByCode.get(booking.confirmationCode);
    if (owner !== undefined) {
      add('duplicate_code', booking.reservationId, `has the same confirmation code as reservation ${owner}`);
    } else {
      reservationByCode.set(booking.confirmationCode, booking.reservationId);
    }
  }

  // Deliveries: unique messageId, exactly one per booking, and the same code and guest as the booking.
  const deliveryById = new Map<string, Delivery>();
  const deliveryByReservation = new Map<string, Delivery>();
  for (const delivery of snapshot.deliveries) {
    const { messageId, reservationId } = delivery;
    // A repeated messageId is reported once, and the delivery is still checked as its reservation's.
    // Skipping it would also report its booking as missing a delivery: two problems for one fault.
    if (deliveryById.has(messageId)) {
      add('duplicate_message_id', messageId, 'more than one delivery has this messageId');
    } else {
      deliveryById.set(messageId, delivery);
    }
    if (deliveryByReservation.has(reservationId)) {
      add('duplicate_delivery', reservationId, `message ${messageId} is a second delivery for this reservation`);
    } else {
      deliveryByReservation.set(reservationId, delivery);
    }
    const booking = bookingByReservation.get(reservationId);
    if (!booking) {
      add('orphan_delivery', messageId, `no booking for reservation ${reservationId}`);
    } else {
      if (delivery.confirmationCode !== booking.confirmationCode) {
        add('code_mismatch', messageId, `the code differs from the code of booking ${reservationId}`);
      }
      if (delivery.guest !== booking.guest) {
        add('guest_mismatch', messageId, `the guest differs from the guest of booking ${reservationId}`);
      }
      if (delivery.channel !== booking.channel) {
        add('channel_mismatch', messageId, `the channel differs from the channel of booking ${reservationId}`);
      }
    }
    checkState(delivery, add);
  }
  for (const reservationId of bookingByReservation.keys()) {
    if (!deliveryByReservation.has(reservationId))
      add('missing_delivery', reservationId, 'the booking has no delivery');
  }

  const counts: ReconcileCounts = {
    bookings: snapshot.bookings.length,
    deliveries: snapshot.deliveries.length,
    pending: 0,
    inFlight: 0,
    delivered: 0,
    stuck: 0,
    awaitingAck: 0,
  };
  for (const delivery of snapshot.deliveries) {
    if (delivery.state === 'PENDING') counts.pending += 1;
    else if (delivery.state === 'IN_FLIGHT') counts.inFlight += 1;
    else if (delivery.state === 'DELIVERED') counts.delivered += 1;
    if (delivery.stuck) counts.stuck += 1;
  }

  if (devices) {
    const found = checkDevices(deliveryById, devices, add);
    counts.awaitingAck = found.awaitingAck;
    if (found.onOldContact > 0) counts.onOldContact = found.onOldContact;
  }

  return { ok: problems.length === 0, counts, problems };
}

type AddProblem = (kind: string, id: string, detail: string) => void;

function checkState(delivery: Delivery, add: AddProblem): void {
  const { messageId, state } = delivery;
  if (state === 'DELIVERED') {
    if (!delivery.deliveredAt) add('delivered_without_time', messageId, 'DELIVERED but deliveredAt is not set');
    if (delivery.attempts < 1) add('delivered_without_attempt', messageId, 'DELIVERED with 0 attempts');
    if (delivery.leaseUntil !== null) add('delivered_with_lease', messageId, 'DELIVERED but still has a lease');
  } else if (delivery.deliveredAt) {
    add('undelivered_with_time', messageId, `${state} but deliveredAt is set`);
  }
  if (state === 'IN_FLIGHT' && delivery.leaseUntil === null) {
    add('in_flight_without_lease', messageId, 'IN_FLIGHT but has no lease');
  }
  if (state === 'PENDING' && delivery.leaseUntil !== null) {
    add('pending_with_lease', messageId, 'PENDING but still has a lease');
  }
  if (delivery.attempts < delivery.history.length) {
    add(
      'attempts_below_history',
      messageId,
      `attempts is ${delivery.attempts} but history has ${delivery.history.length} entries`,
    );
  }
}

/**
 * A contact for a problem line. Never in full: the lines go to a terminal or a log. A device has no
 * channel, so a phone number is told by its form. Two contacts can get the same mask, and each
 * problem still has its own line.
 */
function masked(guest: string): string {
  return maskContact(/^\+\d+$/.test(guest) ? { guest, channel: 'sms' } : { guest });
}

/** Returns how many shown messages wait for their ack to land, and how many sit on an old contact. */
function checkDevices(
  deliveryById: Map<string, Delivery>,
  devices: DeviceCount[],
  add: AddProblem,
): { awaitingAck: number; onOldContact: number } {
  let awaitingAck = 0;
  let onOldContact = 0;
  const timesShown = new Map<string, number>();

  for (const device of devices) {
    const ids = new Set<string>();
    for (const item of device.inbox) {
      if (ids.has(item.messageId)) {
        add('shown_twice', item.messageId, `the device of ${masked(device.guest)} shows this message more than once`);
        continue;
      }
      ids.add(item.messageId);
      const delivery = deliveryById.get(item.messageId);
      if (!delivery) {
        add(
          'unknown_on_device',
          item.messageId,
          `the device of ${masked(device.guest)} shows a message the store does not know`,
        );
        continue;
      }
      if (delivery.guest !== device.guest) {
        // After a contact change the code was also sent to the old contact. That copy is expected.
        if ((delivery.sendsToOldContacts ?? 0) > 0) {
          // A contact change never changes the code, so the old copy must show the same one.
          if (item.confirmationCode !== delivery.confirmationCode) {
            add('device_code_mismatch', item.messageId, 'the device shows another code than the store has');
          } else {
            onOldContact += 1;
          }
          continue;
        }
        add(
          'wrong_device',
          item.messageId,
          `shown on the device of ${masked(device.guest)}, not on its own guest's device`,
        );
        continue;
      }
      // It is on the right device, so a wrong code is its one problem, not also "missing" below.
      timesShown.set(item.messageId, (timesShown.get(item.messageId) ?? 0) + 1);
      if (item.confirmationCode !== delivery.confirmationCode) {
        add('device_code_mismatch', item.messageId, 'the device shows another code than the store has');
        continue;
      }
      if (delivery.state !== 'DELIVERED') awaitingAck += 1;
    }
    if (device.displayed !== ids.size) {
      add(
        'displayed_mismatch',
        masked(device.guest),
        `displayed is ${device.displayed} but ${ids.size} different messages`,
      );
    }
    if (device.received < device.displayed) {
      add('received_below_displayed', masked(device.guest), `received ${device.received} is lower than displayed`);
    }
  }

  // Shown more than once was reported above; here only "not shown at all" is left.
  for (const delivery of deliveryById.values()) {
    if (delivery.state === 'DELIVERED' && !timesShown.has(delivery.messageId)) {
      add(
        'missing_on_device',
        delivery.messageId,
        `DELIVERED but not shown on the device of ${masked(delivery.guest)}`,
      );
    }
  }
  return { awaitingAck, onOldContact };
}
