import { describe, expect, it } from 'vitest';
import { reconcile, type DeviceCount, type ReconcileResult } from '../../src/reconcile';
import type { Booking, Delivery } from '../../src/types';

const createdAt = '2026-12-20T10:00:00.000Z';

function booking(n: number, overrides: Partial<Booking> = {}): Booking {
  return {
    reservationId: `R${n}`,
    guest: `guest${n}@example.com`,
    confirmationCode: `code${n}`,
    createdAt,
    ...overrides,
  };
}

function delivery(n: number, overrides: Partial<Delivery> = {}): Delivery {
  return {
    messageId: `msg-${n}`,
    reservationId: `R${n}`,
    guest: `guest${n}@example.com`,
    confirmationCode: `code${n}`,
    state: 'DELIVERED',
    attempts: 1,
    nextAttemptAt: 0,
    leaseUntil: null,
    stuck: false,
    createdAt,
    deliveredAt: '2026-12-20T10:00:01.000Z',
    history: [{ attempt: 1, sentAt: createdAt, outcome: 'accepted', httpStatus: 200, latencyMs: 3, error: null }],
    ...overrides,
  };
}

/** Three bookings: one DELIVERED, one PENDING after a failed send, one IN_FLIGHT and stuck. */
function cleanSnapshot(): { bookings: Booking[]; deliveries: Delivery[] } {
  return {
    bookings: [booking(1), booking(2), booking(3)],
    deliveries: [
      delivery(1),
      delivery(2, {
        state: 'PENDING',
        deliveredAt: null,
        history: [{ attempt: 1, sentAt: createdAt, outcome: 'rejected', httpStatus: 503, latencyMs: 2, error: null }],
      }),
      delivery(3, { state: 'IN_FLIGHT', attempts: 12, stuck: true, deliveredAt: null, leaseUntil: 1_000 }),
    ],
  };
}

/** What the guest-sim reports for one guest that shows the given messages once each. */
function device(guest: string, items: { messageId: string; confirmationCode: string }[]): DeviceCount {
  return { guest, received: items.length, displayed: items.length, inbox: items };
}

function cleanDevices(): DeviceCount[] {
  return [device('guest1@example.com', [{ messageId: 'msg-1', confirmationCode: 'code1' }])];
}

function kinds(result: ReconcileResult): string[] {
  return result.problems.map((p) => p.kind);
}

describe('reconcile', () => {
  it('a clean snapshot is ok, with the right counts', () => {
    const result = reconcile(cleanSnapshot());
    expect(result).toEqual({
      ok: true,
      counts: { bookings: 3, deliveries: 3, pending: 1, inFlight: 1, delivered: 1, stuck: 1, awaitingAck: 0 },
      problems: [],
    });
  });

  it('a clean snapshot with matching devices is ok', () => {
    const result = reconcile(cleanSnapshot(), cleanDevices());
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });

  describe('store checks, one broken thing each', () => {
    const cases: [string, string, (s: { bookings: Booking[]; deliveries: Delivery[] }) => void][] = [
      ['a booking without a delivery', 'missing_delivery', (s) => s.deliveries.splice(1, 1)],
      ['a delivery without a booking', 'orphan_delivery', (s) => s.bookings.splice(1, 1)],
      [
        'two bookings with the same code',
        'duplicate_code',
        (s) => {
          s.bookings[1] = booking(2, { confirmationCode: 'code1' });
          s.deliveries[1] = { ...s.deliveries[1]!, confirmationCode: 'code1' };
        },
      ],
      ['two bookings with the same reservation', 'duplicate_reservation', (s) => s.bookings.push(booking(1))],
      [
        'two deliveries with the same messageId',
        'duplicate_message_id',
        (s) => (s.deliveries[1] = { ...s.deliveries[1]!, messageId: 'msg-1' }),
      ],
      [
        'a second delivery for one booking',
        'duplicate_delivery',
        (s) => s.deliveries.push(delivery(1, { messageId: 'msg-1b' })),
      ],
      [
        'a delivery with another code than its booking',
        'code_mismatch',
        (s) => (s.deliveries[0] = { ...s.deliveries[0]!, confirmationCode: 'other' }),
      ],
      [
        'a delivery with another guest than its booking',
        'guest_mismatch',
        (s) => (s.deliveries[0] = { ...s.deliveries[0]!, guest: 'someone@example.com' }),
      ],
      [
        'DELIVERED without deliveredAt',
        'delivered_without_time',
        (s) => (s.deliveries[0] = { ...s.deliveries[0]!, deliveredAt: null }),
      ],
      [
        'DELIVERED with 0 attempts',
        'delivered_without_attempt',
        (s) => (s.deliveries[0] = { ...s.deliveries[0]!, attempts: 0, history: [] }),
      ],
      [
        'DELIVERED with a lease',
        'delivered_with_lease',
        (s) => (s.deliveries[0] = { ...s.deliveries[0]!, leaseUntil: 5_000 }),
      ],
      [
        'PENDING with deliveredAt',
        'undelivered_with_time',
        (s) => (s.deliveries[1] = { ...s.deliveries[1]!, deliveredAt: '2026-12-20T10:00:02.000Z' }),
      ],
      [
        'IN_FLIGHT without a lease',
        'in_flight_without_lease',
        (s) => (s.deliveries[2] = { ...s.deliveries[2]!, leaseUntil: null }),
      ],
      [
        'PENDING with a lease',
        'pending_with_lease',
        (s) => (s.deliveries[1] = { ...s.deliveries[1]!, leaseUntil: 5_000 }),
      ],
      [
        'attempts lower than the history',
        'attempts_below_history',
        (s) => (s.deliveries[1] = { ...s.deliveries[1]!, attempts: 0 }),
      ],
    ];

    for (const [name, kind, breakIt] of cases) {
      it(`${name} is ${kind}`, () => {
        const snapshot = cleanSnapshot();
        breakIt(snapshot);
        const result = reconcile(snapshot);
        expect(result.ok).toBe(false);
        expect(kinds(result)).toEqual([kind]);
      });
    }
  });

  describe('device checks', () => {
    it('a DELIVERED message that is not on its device is missing_on_device', () => {
      const result = reconcile(cleanSnapshot(), [device('guest1@example.com', [])]);
      expect(kinds(result)).toEqual(['missing_on_device']);
      expect(result.problems[0]!.id).toBe('msg-1');
    });

    it('a DELIVERED message of a guest with no device at all is missing_on_device', () => {
      expect(kinds(reconcile(cleanSnapshot(), []))).toEqual(['missing_on_device']);
    });

    it('a message on the device twice is shown_twice', () => {
      const item = { messageId: 'msg-1', confirmationCode: 'code1' };
      const twice: DeviceCount = { guest: 'guest1@example.com', received: 2, displayed: 2, inbox: [item, item] };
      const result = reconcile(cleanSnapshot(), [twice]);
      expect(kinds(result)).toContain('shown_twice');
      expect(kinds(result)).toContain('displayed_mismatch');
      expect(kinds(result)).not.toContain('missing_on_device');
    });

    it('a displayed counter above the number of different messages is displayed_mismatch', () => {
      const devices = cleanDevices();
      devices[0]!.displayed = 2;
      devices[0]!.received = 2;
      expect(kinds(reconcile(cleanSnapshot(), devices))).toEqual(['displayed_mismatch']);
    });

    it('a message the store does not know is unknown_on_device', () => {
      const devices = cleanDevices();
      devices.push(device('guest9@example.com', [{ messageId: 'msg-9', confirmationCode: 'code9' }]));
      const result = reconcile(cleanSnapshot(), devices);
      expect(kinds(result)).toEqual(['unknown_on_device']);
      expect(result.problems[0]!.id).toBe('msg-9');
    });

    it('a message on the device with another code is device_code_mismatch', () => {
      const devices = [device('guest1@example.com', [{ messageId: 'msg-1', confirmationCode: 'zzzzz' }])];
      expect(kinds(reconcile(cleanSnapshot(), devices))).toEqual(['device_code_mismatch']);
    });

    it('a message on another guest device is wrong_device', () => {
      const devices = [
        ...cleanDevices(),
        device('guest2@example.com', [{ messageId: 'msg-1', confirmationCode: 'code1' }]),
      ];
      expect(kinds(reconcile(cleanSnapshot(), devices))).toEqual(['wrong_device']);
    });

    it('a message on the device that is still PENDING counts as awaitingAck, not as a problem', () => {
      const devices = [
        ...cleanDevices(),
        device('guest2@example.com', [{ messageId: 'msg-2', confirmationCode: 'code2' }]),
      ];
      const result = reconcile(cleanSnapshot(), devices);
      expect(result.ok).toBe(true);
      expect(result.problems).toEqual([]);
      expect(result.counts.awaitingAck).toBe(1);
    });
  });

  it('no problem text contains a confirmation code', () => {
    // Everything broken at once, with codes that cannot appear in ids or words by chance.
    const codes = ['q7x2k', 'w9v4m', 'p3j8z'];
    const snapshot = {
      bookings: [
        booking(1, { confirmationCode: codes[0] }),
        booking(2, { confirmationCode: codes[0] }),
        booking(2, { confirmationCode: codes[1] }),
        booking(3, { confirmationCode: codes[2] }),
      ],
      deliveries: [
        delivery(1, { confirmationCode: codes[1], deliveredAt: null, leaseUntil: 9 }),
        delivery(2, { confirmationCode: codes[0], guest: 'x@example.com', attempts: 0 }),
        delivery(4, { confirmationCode: codes[2], state: 'IN_FLIGHT' }),
        delivery(4, { confirmationCode: codes[2] }),
      ],
    };
    const devices: DeviceCount[] = [
      {
        guest: 'guest1@example.com',
        received: 0,
        displayed: 3,
        inbox: [{ messageId: 'msg-1', confirmationCode: codes[2]! }],
      },
      device('guest3@example.com', [{ messageId: 'msg-77', confirmationCode: codes[1]! }]),
    ];
    const result = reconcile(snapshot, devices);
    expect(result.problems.length).toBeGreaterThan(5);
    const text = JSON.stringify(result.problems);
    for (const code of codes) expect(text).not.toContain(code);
  });

  describe('change 1', () => {
    it('a booking and a delivery with different channels is channel_mismatch', () => {
      const snapshot = cleanSnapshot();
      snapshot.bookings[0] = { ...snapshot.bookings[0]!, channel: 'email' };
      snapshot.deliveries[0] = { ...snapshot.deliveries[0]!, channel: 'sms' };
      const result = reconcile(snapshot);
      expect(kinds(result)).toEqual(['channel_mismatch']);
      expect(result.problems[0]!.id).toBe('msg-1');
    });

    it('after a contact change, a copy on another device is counted as onOldContact, not as a problem', () => {
      const snapshot = cleanSnapshot();
      snapshot.deliveries[0] = { ...snapshot.deliveries[0]!, sendsToOldContacts: 1 };
      const devices = [
        ...cleanDevices(),
        device('old@example.com', [{ messageId: 'msg-1', confirmationCode: 'code1' }]),
      ];
      const result = reconcile(snapshot, devices);
      expect(result.problems).toEqual([]);
      expect(result.counts.onOldContact).toBe(1);
    });

    it('without a contact change, a copy on another device is still wrong_device', () => {
      const devices = [
        ...cleanDevices(),
        device('old@example.com', [{ messageId: 'msg-1', confirmationCode: 'code1' }]),
      ];
      const result = reconcile(cleanSnapshot(), devices);
      expect(kinds(result)).toEqual(['wrong_device']);
      expect(result.counts).not.toHaveProperty('onOldContact');
    });

    it('a copy on an old contact with another code is device_code_mismatch, not an expected copy', () => {
      const snapshot = cleanSnapshot();
      snapshot.deliveries[0] = delivery(1, { sendsToOldContacts: 1, attempts: 2 });
      const devices = [
        ...cleanDevices(),
        device('old@example.com', [{ messageId: 'msg-1', confirmationCode: 'zzzzz' }]),
      ];
      const result = reconcile(snapshot, devices);
      expect(kinds(result)).toEqual(['device_code_mismatch']);
      expect(result.counts).not.toHaveProperty('onOldContact');
      expect(JSON.stringify(result.problems)).not.toContain('zzzzz');
    });

    it('a clean snapshot has no onOldContact key', () => {
      const result = reconcile(cleanSnapshot(), cleanDevices());
      expect(result.counts).not.toHaveProperty('onOldContact');
    });
  });

  it('no problem line holds a full contact, only its mask', () => {
    // Every kind of problem that names a device or a guest, for a phone number and for an email.
    const phone = '+447700900123';
    const email = 'maria.lopez@example.org';
    const other = '+447700900999';
    const snapshot = {
      bookings: [booking(1, { guest: phone, channel: 'sms' }), booking(2, { guest: email, channel: 'email' })],
      deliveries: [delivery(1, { guest: phone, channel: 'sms' }), delivery(2, { guest: email, channel: 'email' })],
    };
    const item = (n: number) => ({ messageId: `msg-${n}`, confirmationCode: `code${n}` });
    const devices: DeviceCount[] = [
      // msg-1 twice, a message the store does not know, and counters that do not add up.
      { guest: phone, received: 1, displayed: 5, inbox: [item(1), item(1), item(9)] },
      // msg-1 on a device that is not its guest's, with no contact change. msg-2 is on no device.
      { guest: other, received: 0, displayed: 1, inbox: [item(1)] },
      { guest: email, received: 0, displayed: 2, inbox: [] },
    ];
    const result = reconcile(snapshot, devices);

    expect([...new Set(kinds(result))].sort()).toEqual([
      'displayed_mismatch',
      'missing_on_device',
      'received_below_displayed',
      'shown_twice',
      'unknown_on_device',
      'wrong_device',
    ]);
    const text = result.problems.map((p) => `${p.id} ${p.detail}`).join('\n');
    for (const contact of [phone, other, email]) {
      expect(text).not.toContain(contact);
      expect(text).not.toContain(contact.replace('+', ''));
    }
    // The line still says which device, by its mask.
    expect(text).toContain('+***23');
    expect(text).toContain('+***99');
    expect(text).toContain('m***@example.org');
  });
});
