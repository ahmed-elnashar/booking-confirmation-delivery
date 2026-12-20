import { afterEach, describe, expect, it } from 'vitest';
import type { DeviceMode } from '../../guest-sim/devices';
import { makeAckToken } from '../../src/shared/signing';
import { sleep, startStack, type Stack, type StackOptions } from './stack';

// Real servers, real sockets, real time: no fake timers. Timings are short (see E2E_TIMINGS) and
// every wait is a poll with a deadline.

const stacks: Stack[] = [];
async function stack(options: StackOptions = {}): Promise<Stack> {
  const started = await startStack(options);
  stacks.push(started);
  return started;
}
afterEach(async () => {
  await Promise.all(stacks.splice(0).map((s) => s.stop()));
});

interface BookingRef {
  reservationId: string;
  guest: string;
}

async function isDelivered(s: Stack, reservationId: string): Promise<boolean> {
  return (await s.delivery(reservationId)).status === 'DELIVERED';
}

/**
 * The two guarantees: every booking is DELIVERED on the server, and its guest's device shows each
 * message exactly once. The code on the device must also be the booking's code: GET /:code with it
 * must find that reservation.
 */
async function expectDeliveredExactlyOnce(s: Stack, bookings: BookingRef[]): Promise<void> {
  const messageIdsByGuest = new Map<string, string[]>();
  for (const { reservationId, guest } of bookings) {
    const delivery = await s.delivery(reservationId);
    expect(delivery.status, `${reservationId} status`).toBe('DELIVERED');
    messageIdsByGuest.set(guest, [...(messageIdsByGuest.get(guest) ?? []), delivery.messageId]);
  }
  for (const [guest, messageIds] of messageIdsByGuest) {
    const device = await s.device(guest);
    expect(device.displayed, `${guest} displayed`).toBe(messageIds.length);
    const inboxIds = device.inbox.map((item) => item.messageId);
    expect(new Set(inboxIds).size).toBe(inboxIds.length);
    expect([...inboxIds].sort()).toEqual([...messageIds].sort());
    for (const item of device.inbox) {
      const lookup = await fetch(`${s.serverUrl}/${item.confirmationCode}`);
      expect(lookup.status).toBe(200);
      expect(((await lookup.json()) as { reservationId: string }).reservationId).toBe(item.reservationId);
    }
  }
}

/** No log line has the code as a value, or a confirmationCode field. */
function expectNoCodeInLogs(s: Stack, codes: string[]): void {
  const text = JSON.stringify(s.logs);
  expect(text).not.toContain('confirmationCode');
  for (const code of codes) expect(text).not.toContain(`"${code}"`);
}

describe('delivery end to end', () => {
  it('1. happy path: delivered on the first attempt with the right code', async () => {
    const s = await stack();
    const booking = { reservationId: 'R1', guest: 'ana@example.com' };
    await s.book(booking.reservationId, booking.guest);

    await s.waitFor(() => isDelivered(s, 'R1'), 3_000, 'R1 delivered');

    const delivery = await s.delivery('R1');
    expect(delivery.attempts).toBe(1);
    expect(delivery.history).toEqual([expect.objectContaining({ attempt: 1, outcome: 'accepted', httpStatus: 200 })]);
    expect(delivery.nextAttemptAt).toBeNull();
    const device = await s.device(booking.guest);
    expect(device.inbox).toEqual([expect.objectContaining({ reservationId: 'R1', receivedCount: 1, acksSent: 1 })]);
    expect(device.inbox[0]!.confirmationCode).toMatch(/^[a-z0-9]{5}$/);
    await expectDeliveredExactlyOnce(s, [booking]);
    expectNoCodeInLogs(s, [device.inbox[0]!.confirmationCode]);
  });

  it('2. device offline for several attempts, then online: delivered once', async () => {
    const s = await stack();
    const booking = { reservationId: 'R2', guest: 'off@example.com' };
    await s.setMode(booking.guest, 'offline');
    await s.book(booking.reservationId, booking.guest);

    await s.waitFor(async () => (await s.delivery('R2')).attempts >= 3, 3_000, 'three failed sends');
    const before = await s.delivery('R2');
    expect(before.status).not.toBe('DELIVERED');
    expect(before.history.every((h) => h.outcome === 'rejected' && h.httpStatus === 503)).toBe(true);
    expect((await s.device(booking.guest)).displayed).toBe(0);

    await s.setMode(booking.guest, 'online');
    await s.waitFor(() => isDelivered(s, 'R2'), 3_000, 'R2 delivered');

    expect((await s.delivery('R2')).attempts).toBeGreaterThan(1);
    await expectDeliveredExactlyOnce(s, [booking]);
  });

  it('3. lost ack: the server sends again, the device shows it once, retries stop after the ack', async () => {
    const s = await stack();
    const booking = { reservationId: 'R3', guest: 'lose@example.com' };
    await s.setMode(booking.guest, 'lose-ack');
    await s.book(booking.reservationId, booking.guest);

    await s.waitFor(async () => (await s.device(booking.guest)).received >= 2, 3_000, 'a repeat to arrive');
    expect((await s.delivery('R3')).status).not.toBe('DELIVERED');

    await s.setMode(booking.guest, 'online');
    await s.waitFor(() => isDelivered(s, 'R3'), 3_000, 'R3 delivered');

    const device = await s.device(booking.guest);
    expect(device.received).toBeGreaterThanOrEqual(2);
    await expectDeliveredExactlyOnce(s, [booking]);

    // Several ack timeouts and backoff periods later, nothing was sent again.
    const attempts = (await s.delivery('R3')).attempts;
    await sleep(600);
    const after = await s.delivery('R3');
    expect(after.attempts).toBe(attempts);
    expect(after.status).toBe('DELIVERED');
  });

  it('4. slow ack: a retry goes out before the first ack lands, the late ack is accepted', async () => {
    const s = await stack();
    const booking = { reservationId: 'R4', guest: 'slow@example.com' };
    // Three times ackTimeoutMs (200), so the lease runs out and a retry is sent before any ack.
    await s.setMode(booking.guest, 'slow-ack', { slowAckMs: 600 });
    await s.book(booking.reservationId, booking.guest);

    await s.waitFor(() => isDelivered(s, 'R4'), 5_000, 'R4 delivered');
    const delivered = await s.delivery('R4');
    expect(delivered.attempts).toBeGreaterThanOrEqual(2);
    expect((await s.device(booking.guest)).received).toBeGreaterThanOrEqual(2);

    // Let the acks of the repeats land too: they are late acks on a DELIVERED delivery.
    await s.waitFor(
      async () => {
        const item = (await s.device(booking.guest)).inbox[0]!;
        return item.acksSent === item.receivedCount;
      },
      5_000,
      'every ack sent',
    );
    await sleep(50);
    const after = await s.delivery('R4');
    expect(after.status).toBe('DELIVERED');
    expect(after.deliveredAt).toBe(delivered.deliveredAt);
    expect(after.attempts).toBe(delivered.attempts);
    await expectDeliveredExactlyOnce(s, [booking]);
  });

  it('5. duplicate acks: the same valid ack twice gives 204 both times and changes nothing the second time', async () => {
    const s = await stack();
    const booking = { reservationId: 'R5', guest: 'dup@example.com' };
    await s.setMode(booking.guest, 'lose-ack');
    await s.book(booking.reservationId, booking.guest);
    await s.waitFor(async () => (await s.device(booking.guest)).received >= 1, 3_000, 'the message to arrive');

    const { messageId } = await s.delivery('R5');
    const ack = { messageId, ackToken: makeAckToken(s.config.ackSecret, messageId) };
    expect((await s.postAck(ack)).status).toBe(204);
    const first = await s.delivery('R5');
    expect(first.status).toBe('DELIVERED');

    expect((await s.postAck(ack)).status).toBe(204);
    const second = await s.delivery('R5');
    expect(second.status).toBe('DELIVERED');
    expect(second.deliveredAt).toBe(first.deliveredAt);
    expect(second.attempts).toBe(first.attempts);
    await expectDeliveredExactlyOnce(s, [booking]);
  });

  it('6. a bad ack token gives 401 and does not deliver; an unknown message with a valid-looking token gives 401', async () => {
    const s = await stack();
    const booking = { reservationId: 'R6', guest: 'bad@example.com' };
    await s.setMode(booking.guest, 'lose-ack');
    await s.book(booking.reservationId, booking.guest);
    await s.waitFor(async () => (await s.device(booking.guest)).received >= 1, 3_000, 'the message to arrive');
    const { messageId } = await s.delivery('R6');

    for (const body of [
      { messageId, ackToken: 'f'.repeat(64) },
      { messageId, ackToken: makeAckToken('not-the-ack-secret', messageId) },
      { messageId },
      { messageId: '00000000-0000-4000-8000-000000000000', ackToken: 'a'.repeat(64) },
    ]) {
      const res = await s.postAck(body);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'invalid_ack_token' });
    }
    expect((await s.delivery('R6')).status).not.toBe('DELIVERED');

    // The real ack still works afterwards.
    await s.setMode(booking.guest, 'online');
    await s.waitFor(() => isDelivered(s, 'R6'), 3_000, 'R6 delivered');
    await expectDeliveredExactlyOnce(s, [booking]);
  });

  it('7. wrong webhook secret: the device rejects every send, nothing is delivered or shown, the delivery turns stuck', async () => {
    const s = await stack({ simWebhookSecret: 'the-device-knows-another-secret', config: { alertAfterAttempts: 3 } });
    const booking = { reservationId: 'R7', guest: 'sig@example.com' };
    await s.book(booking.reservationId, booking.guest);

    await s.waitFor(async () => (await s.delivery('R7')).attempts >= 4, 3_000, 'four sends');

    // The opposite of the invariant, on purpose: a message with a bad signature must never be shown.
    const delivery = await s.delivery('R7');
    expect(delivery.status).not.toBe('DELIVERED');
    expect(delivery.stuck).toBe(true);
    expect(delivery.history.every((h) => h.outcome === 'rejected' && h.httpStatus === 401)).toBe(true);
    const device = await s.device(booking.guest);
    expect(device.displayed).toBe(0);
    expect(device.received).toBe(0);
    expect(s.logs.filter((l) => l.level === 'warn')).toHaveLength(1);
  });

  it('8. reconnect fast path: back online, delivered long before the backoff would allow', async () => {
    const backoffMs = 5_000;
    // random() near 1 pins each backoff near its ceiling: about 5 seconds.
    const s = await stack({
      config: { backoffBaseMs: backoffMs, backoffCapMs: backoffMs },
      random: () => 0.999,
    });
    const booking = { reservationId: 'R8', guest: 'back@example.com' };
    await s.setMode(booking.guest, 'offline');
    await s.book(booking.reservationId, booking.guest);

    await s.waitFor(
      async () => {
        const d = await s.delivery('R8');
        return d.status === 'PENDING' && d.history.length === 1;
      },
      3_000,
      'the first failed send',
    );
    const waiting = await s.delivery('R8');
    expect(Date.parse(waiting.nextAttemptAt!) - Date.now()).toBeGreaterThan(3_000);

    const switchedAt = Date.now();
    await s.setMode(booking.guest, 'online');
    await s.waitFor(() => isDelivered(s, 'R8'), 2_000, 'R8 delivered');

    expect(Date.now() - switchedAt).toBeLessThan(2_000);
    expect((await s.delivery('R8')).attempts).toBe(2);
    await expectDeliveredExactlyOnce(s, [booking]);
  });

  it('9. restart: a new server and dispatcher on the same file finish the delivery', async () => {
    const s = await stack({ store: 'file' });
    const booking = { reservationId: 'R9', guest: 'restart@example.com' };
    await s.setMode(booking.guest, 'lose-ack');
    await s.book(booking.reservationId, booking.guest);
    await s.waitFor(async () => (await s.device(booking.guest)).received >= 1, 3_000, 'the message to arrive');
    const before = await s.delivery('R9');
    expect(['PENDING', 'IN_FLIGHT']).toContain(before.status);

    await s.restartServer();

    const reloaded = await s.delivery('R9');
    expect(reloaded.messageId).toBe(before.messageId);
    expect(reloaded.status).not.toBe('DELIVERED');
    expect(reloaded.attempts).toBeGreaterThanOrEqual(before.attempts);

    await s.setMode(booking.guest, 'online');
    await s.waitFor(() => isDelivered(s, 'R9'), 3_000, 'R9 delivered');
    await expectDeliveredExactlyOnce(s, [booking]);
  });

  it('10. chaos: 50 bookings, 10 guests, random modes for 3 s, then all delivered and shown exactly once', async () => {
    const s = await stack();
    // Seeded, so a failing run can be repeated: the seed is in the failure message.
    const seed = Date.now() % 1_000_000;
    const random = mulberry32(seed);
    const modes: DeviceMode[] = ['online', 'offline', 'flaky', 'lose-ack', 'slow-ack'];
    const guests = Array.from({ length: 10 }, (_, i) => `guest${i}@example.com`);
    const bookings = Array.from({ length: 50 }, (_, i) => ({ reservationId: `C${i}`, guest: guests[i % 10]! }));

    const chaos = (async () => {
      const end = Date.now() + 3_000;
      while (Date.now() < end) {
        await Promise.all(
          guests.map((guest) =>
            s.setMode(guest, modes[Math.floor(random() * modes.length)]!, {
              dropRate: 0.5,
              slowAckMs: Math.floor(random() * 400),
            }),
          ),
        );
        await sleep(100);
      }
    })();
    // Book while the modes change, so the first sends already meet every mode.
    for (const { reservationId, guest } of bookings) await s.book(reservationId, guest);
    await chaos;

    await Promise.all(guests.map((guest) => s.setMode(guest, 'online')));
    await s.waitFor(
      async () => (await Promise.all(bookings.map((b) => isDelivered(s, b.reservationId)))).every(Boolean),
      15_000,
      `all 50 delivered (seed ${seed})`,
    );

    await expectDeliveredExactlyOnce(s, bookings);
    const codes = (await Promise.all(guests.map((g) => s.device(g)))).flatMap((d) =>
      d.inbox.map((item) => item.confirmationCode),
    );
    expect(codes).toHaveLength(50);
    expectNoCodeInLogs(s, codes);
  }, 30_000);
});

/** Small seeded PRNG, good enough to pick test modes. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
