import { afterEach, describe, expect, it } from 'vitest';
import type { DeviceMode } from '../../guest-sim/devices';
import { reconcile } from '../../src/reconcile';
import type { Channel } from '../../src/types';
import { sleep, startStack, type Stack, type StackOptions } from './stack';

// A contact change with the real server, the real simulator and real HTTP. Timings are short (see
// E2E_TIMINGS) and every wait is a poll with a deadline, as in delivery.test.ts.

const stacks: Stack[] = [];
async function stack(options: StackOptions = {}): Promise<Stack> {
  const started = await startStack(options);
  stacks.push(started);
  return started;
}
afterEach(async () => {
  await Promise.all(stacks.splice(0).map((s) => s.stop()));
});

async function isDelivered(s: Stack, reservationId: string): Promise<boolean> {
  return (await s.delivery(reservationId)).status === 'DELIVERED';
}

/** Checks the store against every device and returns the result, so a test can read the counts. */
async function booksAddUp(s: Stack) {
  const result = reconcile(await s.snapshot(), await s.devices());
  expect(result.problems).toEqual([]);
  expect(result.ok).toBe(true);
  return result;
}

describe('contact change end to end', () => {
  it('E1 old contact offline, change from email to sms: delivered once on the new contact, nothing on the old one, also after it comes back', async () => {
    const s = await stack();
    const oldGuest = 'old1@example.org';
    const newGuest = '+447700900101';
    await s.setMode(oldGuest, 'offline');
    await s.bookContact('R1', oldGuest, 'email');
    await s.waitFor(async () => (await s.delivery('R1')).attempts >= 2, 3_000, 'two failed sends to the old contact');

    const change = await s.changeContact('R1', '+44 7700 900101', 'sms');
    expect(change).toMatchObject({ status: 200, body: { changed: true, status: 'pending_delivery' } });
    await s.waitFor(() => isDelivered(s, 'R1'), 3_000, 'R1 delivered');

    const fresh = await s.device(newGuest);
    expect(fresh.displayed).toBe(1);
    expect(fresh.inbox).toEqual([expect.objectContaining({ reservationId: 'R1', channel: 'sms' })]);
    const delivered = await s.delivery('R1');

    // The old contact comes back, which also makes its "I am online" call. Nothing must reach it.
    await s.setMode(oldGuest, 'online');
    await sleep(600);
    expect(await s.device(oldGuest)).toMatchObject({ received: 0, displayed: 0, inbox: [] });
    expect((await s.device(newGuest)).displayed).toBe(1);
    const after = await s.delivery('R1');
    expect(after).toMatchObject({ status: 'DELIVERED', attempts: delivered.attempts });
    expect(after.ignoredAcks).toBeUndefined();
    expect((await booksAddUp(s)).counts.onOldContact).toBeUndefined();
  });

  it('E2 the send to the old contact is open and its ack comes late: not delivered by it, ignoredAcks is 1, then delivered by the new contact', async () => {
    const s = await stack();
    const oldGuest = 'old2@example.org';
    const newGuest = '+447700900102';
    // The ack comes three times ackTimeoutMs (200) after the message, long after the change.
    await s.setMode(oldGuest, 'slow-ack', { slowAckMs: 600 });
    await s.setMode(newGuest, 'offline');
    await s.bookContact('R2', oldGuest, 'email');
    await s.waitFor(async () => (await s.device(oldGuest)).received >= 1, 3_000, 'the old contact to get it');

    expect((await s.changeContact('R2', newGuest, 'sms')).body).toMatchObject({ changed: true });
    // The change came before the lease of the first send ran out, so no second send went to the old contact.
    expect((await s.device(oldGuest)).received).toBe(1);

    await s.waitFor(
      async () => (await s.delivery('R2')).ignoredAcks === 1,
      3_000,
      'the late ack of the old contact to be ignored',
    );
    const ignored = await s.delivery('R2');
    expect(ignored.status).not.toBe('DELIVERED');
    expect(ignored.sendsToOldContacts).toBe(1);
    expect((await s.device(oldGuest)).inbox).toEqual([expect.objectContaining({ acksSent: 1 })]);
    expect((await s.device(newGuest)).displayed).toBe(0);

    await s.setMode(newGuest, 'online');
    await s.waitFor(() => isDelivered(s, 'R2'), 3_000, 'R2 delivered');
    const fresh = await s.device(newGuest);
    expect(fresh.displayed).toBe(1);
    expect(fresh.inbox).toEqual([expect.objectContaining({ reservationId: 'R2', channel: 'sms', acksSent: 1 })]);
    expect((await s.delivery('R2')).ignoredAcks).toBe(1);
    // The old contact had shown it before the change: the limit of E3, counted as such.
    expect((await booksAddUp(s)).counts.onOldContact).toBe(1);
  });

  it('E3 known limit: the old contact showed it and lost the ack, the new contact shows it too, counted as onOldContact', async () => {
    const s = await stack();
    const oldGuest = 'old3@example.org';
    const newGuest = '+447700900103';
    await s.setMode(oldGuest, 'lose-ack');
    await s.bookContact('R3', oldGuest, 'email');
    await s.waitFor(async () => (await s.device(oldGuest)).displayed === 1, 3_000, 'the old contact to show it');

    expect((await s.changeContact('R3', newGuest, 'sms')).body).toMatchObject({ changed: true });
    await s.waitFor(() => isDelivered(s, 'R3'), 3_000, 'R3 delivered');

    // No server can take back a code that a device already showed. So the guest sees it on both
    // contacts, once on each. This is the limit written in PROTOCOL.md, asserted openly.
    const old = await s.device(oldGuest);
    const fresh = await s.device(newGuest);
    expect(old.displayed).toBe(1);
    expect(fresh.displayed).toBe(1);
    expect(old.inbox[0]!.messageId).toBe(fresh.inbox[0]!.messageId);
    expect(old.inbox[0]!.acksSent).toBe(0);
    const delivery = await s.delivery('R3');
    expect(delivery.sendsToOldContacts).toBeGreaterThanOrEqual(1);
    // lose-ack never acks, so nothing was ignored: this copy is only seen by reconcile.
    expect(delivery.ignoredAcks).toBeUndefined();
    const result = await booksAddUp(s);
    expect(result.counts.onOldContact).toBe(1);
  });

  it('E4 A -> B -> A: A shows it once', async () => {
    const s = await stack();
    const a = 'a4@example.org';
    const b = '+447700900104';
    await s.setMode(a, 'lose-ack');
    await s.setMode(b, 'offline');
    await s.bookContact('R4', a, 'email');
    await s.waitFor(async () => (await s.device(a)).displayed === 1, 3_000, 'A to show it');

    expect((await s.changeContact('R4', b, 'sms')).body).toMatchObject({ changed: true });
    const atChange = (await s.delivery('R4')).sendsToOldContacts!;
    await s.waitFor(async () => (await s.delivery('R4')).attempts > atChange, 3_000, 'a send to B');

    await s.setMode(a, 'online');
    expect((await s.changeContact('R4', 'A4@Example.org', 'email')).body).toMatchObject({ changed: true });
    await s.waitFor(() => isDelivered(s, 'R4'), 3_000, 'R4 delivered');

    const deviceA = await s.device(a);
    expect(deviceA.displayed).toBe(1);
    expect(deviceA.inbox).toHaveLength(1);
    // A got the same message again after the change back and dropped the repeat.
    expect(deviceA.received).toBeGreaterThanOrEqual(2);
    expect(await s.device(b)).toMatchObject({ received: 0, displayed: 0 });
    // A is the contact the booking has now, so its copy is not one on an old contact.
    expect((await booksAddUp(s)).counts.onOldContact).toBeUndefined();
  });

  it('E5 restart after a change on the file store: the new server sends to the new contact', async () => {
    const s = await stack({ store: 'file' });
    const oldGuest = 'old5@example.org';
    const newGuest = '+447700900105';
    await s.setMode(oldGuest, 'offline');
    await s.setMode(newGuest, 'offline');
    await s.bookContact('R5', oldGuest, 'email');
    await s.waitFor(async () => (await s.delivery('R5')).attempts >= 1, 3_000, 'a send to the old contact');
    expect((await s.changeContact('R5', newGuest, 'sms')).body).toMatchObject({ changed: true });
    const before = await s.delivery('R5');

    await s.restartServer();

    const reloaded = await s.delivery('R5');
    expect(reloaded.messageId).toBe(before.messageId);
    expect(reloaded.sendsToOldContacts).toBe(before.sendsToOldContacts);
    expect(reloaded.attempts).toBeGreaterThanOrEqual(before.attempts);
    const { bookings } = await s.snapshot();
    expect(bookings).toEqual([expect.objectContaining({ reservationId: 'R5', guest: newGuest, channel: 'sms' })]);

    // Coming back online also tells the new server, which sends at once.
    await s.setMode(newGuest, 'online');
    await s.waitFor(() => isDelivered(s, 'R5'), 3_000, 'R5 delivered');
    expect((await s.device(newGuest)).displayed).toBe(1);
    await s.setMode(oldGuest, 'online');
    await sleep(300);
    expect((await s.device(oldGuest)).displayed).toBe(0);
    await booksAddUp(s);
  });

  it('E6 30 bookings, random device modes, one random contact change each: all delivered, no device shows a message twice, every current contact shows its message once, the books add up', async () => {
    const s = await stack();
    // A fixed seed, so every run makes the same plan. E6_SEED=<number> tries another one, and a
    // failing run prints its seed in every message.
    const seed = Number(process.env.E6_SEED ?? 20_261_221);
    expect(Number.isSafeInteger(seed) && seed >= 0, 'E6_SEED must be a whole number').toBe(true);
    console.log(`E6 seed ${seed}`);
    const random = mulberry32(seed);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const modes: DeviceMode[] = ['online', 'offline', 'flaky', 'lose-ack', 'slow-ack'];
    const channels: Channel[] = ['sms', 'email'];
    const contact = (side: 'a' | 'b', i: number, channel: Channel) =>
      channel === 'sms'
        ? { guest: `+4477009${side === 'a' ? 1 : 2}${String(i).padStart(3, '0')}`, channel }
        : { guest: `${side}${i}@example.org`, channel };

    // Everything random is drawn here, before anything runs, so the seed alone repeats the plan.
    // Only the flaky drops of the simulator use its own random source.
    const bookings = Array.from({ length: 30 }, (_, i) => ({
      reservationId: `X${i}`,
      from: contact('a', i, pick(channels)),
      to: contact('b', i, pick(channels)),
      changeAfterMs: Math.floor(random() * 600),
    }));
    const guests = bookings.flatMap((b) => [b.from.guest, b.to.guest]);
    const oldGuests = new Set(bookings.map((b) => b.from.guest));
    // In the first round no old contact is online, else most messages are acked before any change
    // and the test would mostly see refused changes. Every mode that can still show it is in.
    const notAtOnce = modes.filter((mode) => mode !== 'online');
    const ROUNDS = 20;
    const schedule = Array.from({ length: ROUNDS }, (_, round) =>
      guests.map((guest) => ({
        guest,
        mode: pick(round === 0 && oldGuests.has(guest) ? notAtOnce : modes),
        slowAckMs: Math.floor(random() * 400),
      })),
    );

    const applyRound = (round: (typeof schedule)[number]) =>
      Promise.all(round.map(({ guest, mode, slowAckMs }) => s.setMode(guest, mode, { dropRate: 0.5, slowAckMs })));
    await applyRound(schedule[0]!);
    const chaos = (async () => {
      for (const round of schedule.slice(1)) {
        await sleep(100);
        await applyRound(round);
      }
    })();
    const bookedAt = Date.now();
    for (const b of bookings) await s.bookContact(b.reservationId, b.from.guest, b.from.channel);
    const changes = await Promise.all(
      bookings.map(async (b) => {
        await sleep(Math.max(0, bookedAt + b.changeAfterMs - Date.now()));
        return s.changeContact(b.reservationId, b.to.guest, b.to.channel);
      }),
    );
    await chaos;

    // A change is refused only when the ack came first.
    for (const change of changes) {
      expect([200, 409]).toContain(change.status);
      if (change.status === 200) expect(change.body.changed).toBe(true);
      else expect(change.body.error).toBe('already_delivered');
    }
    const changed = bookings.map((_, i) => changes[i]!.status === 200);

    await Promise.all(guests.map((guest) => s.setMode(guest, 'online')));
    await s.waitFor(
      async () => (await Promise.all(bookings.map((b) => isDelivered(s, b.reservationId)))).every(Boolean),
      20_000,
      `all 30 delivered (seed ${seed})`,
    );

    const devices = await s.devices();
    const byGuest = new Map(devices.map((d) => [d.guest, d]));
    for (const device of devices) {
      const ids = device.inbox.map((item) => item.messageId);
      expect(new Set(ids).size, `${device.guest} (seed ${seed})`).toBe(ids.length);
      expect(device.displayed, `${device.guest} (seed ${seed})`).toBe(ids.length);
    }

    let shownOnTwo = 0;
    let withIgnoredAcks = 0;
    const { bookings: stored } = await s.snapshot();
    for (const [i, b] of bookings.entries()) {
      const delivery = await s.delivery(b.reservationId);
      const current = changed[i] ? b.to : b.from;
      expect(stored.find((x) => x.reservationId === b.reservationId)).toMatchObject(current);
      const shownOn = (guest: string) =>
        (byGuest.get(guest)?.inbox ?? []).filter((item) => item.messageId === delivery.messageId).length;
      expect(shownOn(current.guest), `${b.reservationId} on its current contact (seed ${seed})`).toBe(1);
      if (!changed[i]) expect(shownOn(b.to.guest), `${b.reservationId} was never changed`).toBe(0);
      if (changed[i] && shownOn(b.from.guest) === 1) shownOnTwo += 1;
      if ((delivery.ignoredAcks ?? 0) > 0) withIgnoredAcks += 1;
    }
    console.log(`shown on two contacts: ${shownOnTwo} of ${changed.filter(Boolean).length} changed`);

    const result = await booksAddUp(s);
    expect(result.counts.delivered).toBe(30);
    expect(result.counts.onOldContact ?? 0).toBe(shownOnTwo);
    // An ignored ack comes from a device that stored the message, so it is one of those copies.
    expect(shownOnTwo).toBeGreaterThanOrEqual(withIgnoredAcks);
  }, 45_000);
});

/** Small seeded PRNG, good enough to pick test modes. The same as in delivery.test.ts. */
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
