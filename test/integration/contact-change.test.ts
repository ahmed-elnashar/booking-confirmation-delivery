import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStore } from '../../src/store/memory-store';
import type { Booking, Contact, Delivery } from '../../src/types';
import { STORY_FIRST_BACKOFF, STORY_START, storyHarness, type SentMessage, type StoryHarness } from './helpers';

// The whole contact change through the real routes: POST /bookings, PUT .../contact, the real
// dispatcher with a fake device, POST /acks and the read routes. See docs/PROTOCOL.md.

const EMAIL = 'maria@example.org';
const PHONE = '+447700900123';
const PHONE_TYPED = '+44 7700 900123';
const OTHER_EMAIL = 'bob@example.org';

const toSms = { guest: PHONE_TYPED, channel: 'sms' };
const toEmail = { guest: EMAIL, channel: 'email' };

const harnesses: StoryHarness[] = [];
function setup(options: Parameters<typeof storyHarness>[0] = {}) {
  const h = storyHarness(options);
  harnesses.push(h);
  return h;
}
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.close()));
  vi.restoreAllMocks();
});

const accepted = () => new Response(null, { status: 200 });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** A booking by email whose first send reached the device and waits for its ack. */
async function bookedAndSent(h: StoryHarness, reservationId = 'R1') {
  expect((await h.book(reservationId, EMAIL, 'email')).statusCode).toBe(202);
  await h.tickAndSettle();
  const delivery = (await h.real(reservationId)).delivery!;
  return { messageId: delivery.messageId, code: delivery.confirmationCode };
}

/** The forms of a contact that must never be in an answer or a log line. */
function expectNoContact(text: string, contacts: string[]) {
  const lower = text.toLowerCase();
  for (const contact of contacts) {
    for (const form of [contact, contact.replace(/^\+/, ''), encodeURIComponent(contact)]) {
      expect(lower).not.toContain(form.toLowerCase());
    }
  }
}

const changed = (reservationId: string, isChanged: boolean, status = 'pending_delivery') => ({
  reservationId,
  status,
  changed: isChanged,
  links: { delivery: `/bookings/${reservationId}/delivery` },
});

describe('PUT /bookings/:reservationId/contact', () => {
  it('I1 PUT changes the contact: 200, changed true, and the next claim carries the new contact', async () => {
    const h = setup({ answer: accepted });
    const { messageId, code } = await bookedAndSent(h);
    h.advance(1_000);

    const res = await h.changeContact('R1', toSms);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual(changed('R1', true));
    const { booking, delivery } = await h.real('R1');
    expect(booking).toMatchObject({ guest: PHONE, channel: 'sms', confirmationCode: code });
    expect(delivery).toMatchObject({
      guest: PHONE,
      channel: 'sms',
      messageId,
      state: 'PENDING',
      attempts: 1,
      nextAttemptAt: h.now(),
      sendsToOldContacts: 1,
    });

    await h.tickAndSettle();
    expect(h.sent.map((m) => [m.guest, m.channel, m.messageId, m.attempt])).toEqual([
      [EMAIL, 'email', messageId, 1],
      [PHONE, 'sms', messageId, 2],
    ]);
  });

  it('I2 no answer of the PUT holds the code or a full contact (200, 409, 404, 400)', async () => {
    const h = setup({ answer: accepted });
    const { code } = await bookedAndSent(h, 'R1');
    const second = await bookedAndSent(h, 'R2');
    await h.ack(second.messageId, h.tokenOf(second.messageId, 1));

    const answers = [
      await h.changeContact('R1', toSms),
      await h.changeContact('R2', { guest: OTHER_EMAIL, channel: 'email' }),
      await h.changeContact('NOPE', { guest: OTHER_EMAIL, channel: 'email' }),
      await h.changeContact('R1', { guest: '0100 123 4567', channel: 'sms' }),
      await h.changeContact('R1', { guest: 'Bob@Example', channel: 'email' }),
      await h.changeContact('R1', { guest: OTHER_EMAIL, channel: 'fax' }),
    ];

    expect(answers.map((a) => a.statusCode)).toEqual([200, 409, 404, 400, 400, 400]);
    for (const answer of answers) {
      expect(answer.body).not.toContain(code);
      expect(answer.body).not.toContain(second.code);
      expect(answer.body).not.toContain('confirmationCode');
      expectNoContact(answer.body, [EMAIL, PHONE, PHONE_TYPED, OTHER_EMAIL, '0100 123 4567', 'Bob@Example']);
    }
  });

  it('I3 the same contact in another spelling: 200, changed false, nothing written', async () => {
    const cases: [string, Contact, unknown][] = [
      ['sms', { guest: PHONE_TYPED, channel: 'sms' }, { guest: '+44 (7700) 900-123', channel: 'sms' }],
      ['email', { guest: 'Maria@Example.org', channel: 'email' }, { guest: '  MARIA@example.ORG ', channel: 'email' }],
      // A booking made without a channel is compared by its address only.
      ['no channel', { guest: 'Maria@Example.org' }, { guest: EMAIL, channel: 'email' }],
    ];
    for (const [, contact, body] of cases) {
      const h = setup();
      await h.book('R1', contact.guest, contact.channel);
      await h.tickAndSettle();
      const before = await h.real('R1');
      // A write would set nextAttemptAt to this later time.
      h.advance(5_000);

      const res = await h.changeContact('R1', body);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toStrictEqual(changed('R1', false));
      expect(await h.real('R1')).toStrictEqual(before);
    }
  });

  it('I3b the PUT decides inside the store write, not on a read before it', async () => {
    /** Its read methods answer with a stale copy when one is set. Only changeContact sees the truth. */
    class StaleStore extends MemoryStore {
      staleBooking: Booking | null = null;
      staleDelivery: Delivery | null = null;
      override async getByReservation(reservationId: string) {
        return this.staleBooking ?? super.getByReservation(reservationId);
      }
      override async getByCode(code: string) {
        return this.staleBooking ?? super.getByCode(code);
      }
      override async getDelivery(messageId: string) {
        return this.staleDelivery ?? super.getDelivery(messageId);
      }
      override async getDeliveryByReservation(reservationId: string) {
        return this.staleDelivery ?? super.getDeliveryByReservation(reservationId);
      }
      override async listDeliveries() {
        return this.staleDelivery ? [this.staleDelivery] : super.listDeliveries();
      }
    }
    const READS = [
      'getByReservation',
      'getByCode',
      'getDelivery',
      'getDeliveryByReservation',
      'listDeliveries',
    ] as const;

    async function staleSetup(lie: (real: { booking: Booking; delivery: Delivery }) => Partial<Delivery>) {
      const store = new StaleStore();
      const h = setup({ store, answer: accepted });
      await bookedAndSent(h);
      const real = (await h.real('R1')) as { booking: Booking; delivery: Delivery };
      const patch = lie(real);
      store.staleBooking = { ...real.booking, ...(patch as Partial<Booking>) };
      store.staleDelivery = { ...real.delivery, ...patch };
      const spies = READS.map((name) => vi.spyOn(store, name));
      return { h, store, spies };
    }
    const expectNoReads = (spies: { mock: { calls: unknown[] } }[]) => {
      for (const spy of spies) expect(spy.mock.calls).toEqual([]);
    };

    // (a) The reads say the booking already has B. The real contact is A.
    {
      const { h, spies } = await staleSetup(() => ({ guest: PHONE, channel: 'sms' }));
      const res = await h.changeContact('R1', toSms);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toStrictEqual(changed('R1', true));
      expectNoReads(spies);
      const real = await h.real('R1');
      expect(real.booking).toMatchObject({ guest: PHONE, channel: 'sms' });
      expect(real.delivery).toMatchObject({ guest: PHONE, channel: 'sms', sendsToOldContacts: 1 });
    }

    // (b) The reads say A. The real contact is already B.
    {
      const { h, store, spies } = await staleSetup(({ booking }) => ({ guest: booking.guest, channel: 'email' }));
      await MemoryStore.prototype.changeContact.call(store, 'R1', h.now(), () => ({ guest: PHONE, channel: 'sms' }));
      const before = await h.real('R1');
      h.advance(5_000);
      const res = await h.changeContact('R1', toSms);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toStrictEqual(changed('R1', false));
      expectNoReads(spies);
      expect(await h.real('R1')).toStrictEqual(before);
    }

    // (c) The reads say PENDING. The real delivery is DELIVERED.
    {
      const { h, store, spies } = await staleSetup(() => ({}));
      await MemoryStore.prototype.updateDelivery.call(
        store,
        (await h.real('R1')).delivery!.messageId,
        {
          states: ['IN_FLIGHT'],
        },
        () => ({ state: 'DELIVERED', deliveredAt: new Date(h.now()).toISOString(), leaseUntil: null }),
      );
      store.staleDelivery = { ...store.staleDelivery!, state: 'PENDING', deliveredAt: null, leaseUntil: null };
      const before = await h.real('R1');

      const other = await h.changeContact('R1', toSms);
      expect(other.statusCode).toBe(409);
      expect(other.json()).toStrictEqual({ error: 'already_delivered', message: expect.any(String) });
      // The same contact is answered from the real state too: delivered, not pending.
      const same = await h.changeContact('R1', toEmail);
      expect(same.statusCode).toBe(200);
      expect(same.json()).toStrictEqual(changed('R1', false, 'delivered'));
      expectNoReads(spies);
      expect(await h.real('R1')).toStrictEqual(before);
    }
  });

  it('I4 after the ack: 409 for another contact, 200 with changed false for the same one', async () => {
    const h = setup({ answer: accepted });
    const { messageId } = await bookedAndSent(h);
    expect((await h.ack(messageId, h.tokenOf(messageId, 1))).statusCode).toBe(204);
    const before = await h.real('R1');

    const other = await h.changeContact('R1', toSms);
    expect(other.statusCode).toBe(409);
    expect(other.json()).toStrictEqual({ error: 'already_delivered', message: expect.any(String) });

    const same = await h.changeContact('R1', { guest: 'MARIA@example.org', channel: 'email' });
    expect(same.statusCode).toBe(200);
    expect(same.json()).toStrictEqual(changed('R1', false, 'delivered'));
    expect(await h.real('R1')).toStrictEqual(before);
  });

  it('I5 unknown reservation 404; bad body, no channel, bad number, bad email, unknown channel 400', async () => {
    const h = setup();
    await h.book('R1', EMAIL, 'email');
    const changeContact = vi.spyOn(h.store, 'changeContact');

    for (const reservationId of ['NOPE', 'has space', 'x'.repeat(65), 'a.b']) {
      const res = await h.changeContact(reservationId, toSms);
      expect(res.statusCode, reservationId).toBe(404);
      expect(res.json()).toStrictEqual({ error: 'not_found', message: 'Unknown reservation' });
    }
    // Only the well formed id reached the store.
    expect(changeContact.mock.calls.map((c) => c[0])).toEqual(['NOPE']);
    changeContact.mockClear();

    const bad: [string, unknown][] = [
      ['an array', [1]],
      ['no body', undefined],
      ['no guest', { channel: 'sms' }],
      ['an empty guest', { guest: '  ', channel: 'email' }],
      ['no channel', { guest: EMAIL }],
      ['a national number', { guest: '0100 123 4567', channel: 'sms' }],
      ['letters in a number', { guest: '+44 7700 CALL ME', channel: 'sms' }],
      ['a bad email', { guest: 'maria@example', channel: 'email' }],
      ['an unknown channel', { guest: EMAIL, channel: 'fax' }],
      ['a channel that is not a string', { guest: EMAIL, channel: 1 }],
    ];
    for (const [name, body] of bad) {
      const res = await h.changeContact('R1', body);
      expect(res.statusCode, name).toBe(400);
      expect(res.json(), name).toStrictEqual({ error: 'invalid_request', message: expect.any(String) });
    }
    expect(changeContact).not.toHaveBeenCalled();
    expect((await h.real('R1')).booking).toMatchObject({ guest: EMAIL, channel: 'email' });
  });

  it('413 and 415 come from the server as for every route', async () => {
    const h = setup();
    await h.book('R1', EMAIL, 'email');
    const tooLarge = await h.app.inject({
      method: 'PUT',
      url: '/bookings/R1/contact',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ guest: 'a'.repeat(2 * 1024 * 1024), channel: 'email' }),
    });
    expect(tooLarge.statusCode).toBe(413);
    expect(tooLarge.json()).toStrictEqual({ error: 'payload_too_large', message: expect.any(String) });
    const wrongType = await h.app.inject({
      method: 'PUT',
      url: '/bookings/R1/contact',
      headers: { 'content-type': 'application/xml' },
      payload: '<a/>',
    });
    expect(wrongType.statusCode).toBe(415);
    expect(wrongType.json()).toStrictEqual({ error: 'unsupported_media_type', message: expect.any(String) });
    expect((await h.real('R1')).booking).toMatchObject({ guest: EMAIL });
  });
});

describe('acks after a contact change', () => {
  it('I6 an ack with a token from before the change: 204, not delivered, and the timeline shows ignoredAcks 1 with no contact in it', async () => {
    const h = setup({ answer: accepted });
    const { messageId } = await bookedAndSent(h);
    await h.changeContact('R1', toSms);

    const res = await h.ack(messageId, h.tokenOf(messageId, 1));

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    const timeline = await h.timeline('R1');
    expect(timeline.json()).toMatchObject({
      status: 'PENDING',
      sendsToOldContacts: 1,
      ignoredAcks: 1,
      deliveredAt: null,
    });
    expectNoContact(timeline.body, [EMAIL, PHONE]);
  });

  it('I7 an ack for a send to the new contact delivers', async () => {
    const h = setup({ answer: accepted });
    const { messageId } = await bookedAndSent(h);
    await h.changeContact('R1', toSms);
    await h.tickAndSettle();
    const toNew = h.sent.at(-1)!;
    expect(toNew).toMatchObject({ guest: PHONE, attempt: 2 });

    // The device sends back the token it got, as it got it.
    expect((await h.ack(messageId, toNew.ackToken)).statusCode).toBe(204);

    expect((await h.timeline('R1')).json()).toMatchObject({ status: 'DELIVERED', attempts: 2 });
  });

  it('I8 A -> B -> A: the token from the first time at A is old, the token of the send after the change back delivers', async () => {
    const h = setup({ answer: accepted });
    const { messageId } = await bookedAndSent(h); // send 1 to A
    await h.changeContact('R1', toSms);
    await h.tickAndSettle(); // send 2 to B
    expect((await h.changeContact('R1', toEmail)).json()).toMatchObject({ changed: true });
    await h.tickAndSettle(); // send 3 to A
    expect(h.sent.map((m) => [m.guest, m.attempt])).toEqual([
      [EMAIL, 1],
      [PHONE, 2],
      [EMAIL, 3],
    ]);

    // A is the contact again, but send 1 was made before the last change: it does not count.
    expect((await h.ack(messageId, h.sent[0]!.ackToken)).statusCode).toBe(204);
    expect((await h.timeline('R1')).json()).toMatchObject({
      status: 'IN_FLIGHT',
      sendsToOldContacts: 2,
      ignoredAcks: 1,
    });

    expect((await h.ack(messageId, h.sent[2]!.ackToken)).statusCode).toBe(204);
    expect((await h.timeline('R1')).json()).toMatchObject({ status: 'DELIVERED', ignoredAcks: 1 });
  });

  it('I9 an ack and a change at the same moment, 100 rounds: always exactly one of the two results', async () => {
    let ackWins = 0;
    let changeWins = 0;
    for (let round = 0; round < 100; round++) {
      const h = setup({ store: new MemoryStore({ latencyMs: 2 }), answer: accepted });
      const { messageId } = await bookedAndSent(h);
      // The ack route makes two store calls and the change one, so the change wins when both start
      // at once. In every other round the change starts a few ms later, so the ack wins some too.
      const change = () => h.changeContact('R1', toSms);
      const [ackRes, changeRes] = await Promise.all([
        h.ack(messageId, h.tokenOf(messageId, 1)),
        round % 2 === 0 ? change() : sleep(round % 4).then(change),
      ]);

      expect(ackRes!.statusCode).toBe(204);
      const { delivery } = await h.real('R1');
      if (delivery!.state === 'DELIVERED') {
        ackWins += 1;
        expect(changeRes!.statusCode).toBe(409);
        expect(delivery).toMatchObject({ guest: EMAIL, channel: 'email' });
        expect(delivery!.ignoredAcks).toBeUndefined();
      } else {
        changeWins += 1;
        expect(changeRes!.statusCode).toBe(200);
        expect(changeRes!.json()).toMatchObject({ changed: true });
        expect(delivery).toMatchObject({ state: 'PENDING', guest: PHONE, ignoredAcks: 1 });
      }
      await h.close();
    }
    expect(ackWins + changeWins).toBe(100);
    // Not a rule, a check that the test really raced: both results showed up.
    expect(ackWins).toBeGreaterThan(0);
    expect(changeWins).toBeGreaterThan(0);
  });

  it('I10 a change before the first send: a valid ack still delivers', async () => {
    const h = setup({ answer: accepted });
    await h.book('R1', EMAIL, 'email');
    expect((await h.changeContact('R1', toSms)).json()).toMatchObject({ changed: true });
    expect((await h.real('R1')).delivery).not.toHaveProperty('sendsToOldContacts');

    await h.tickAndSettle();
    const first = h.sent[0]!;
    expect(first).toMatchObject({ guest: PHONE, channel: 'sms', attempt: 1 });
    expect((await h.ack(first.messageId, first.ackToken)).statusCode).toBe(204);
    expect((await h.timeline('R1')).json()).toMatchObject({ status: 'DELIVERED' });
  });
});

describe('the dispatcher and the devices after a change', () => {
  it('I11 the old contact\'s "I am online" call changes nothing after the change', async () => {
    const h = setup();
    await h.book('R1', EMAIL, 'email');
    await h.tickAndSettle(); // send 1 to A fails
    await h.changeContact('R1', toSms);
    await h.tickAndSettle(); // send 2 to B fails and backs off
    const waiting = (await h.real('R1')).delivery!;
    expect(waiting).toMatchObject({ state: 'PENDING', attempts: 2, nextAttemptAt: h.now() + STORY_FIRST_BACKOFF });

    expect((await h.online(EMAIL)).statusCode).toBe(204);
    expect((await h.real('R1')).delivery).toStrictEqual(waiting);

    // The new contact's call does what it always did.
    expect((await h.online(PHONE)).statusCode).toBe(204);
    expect((await h.real('R1')).delivery).toMatchObject({ nextAttemptAt: h.now() });
  });

  it('I11 also while a send to the new contact is open: the old contact does not mark it', async () => {
    const h = setup({ answer: (m) => new Response(null, { status: m.guest === PHONE ? 200 : 503 }) });
    await h.book('R1', EMAIL, 'email');
    await h.tickAndSettle();
    await h.changeContact('R1', toSms);
    await h.tickAndSettle(); // send 2 to B is open
    const open = (await h.real('R1')).delivery!;
    expect(open).toMatchObject({ state: 'IN_FLIGHT', attempts: 2 });

    expect((await h.online(EMAIL)).statusCode).toBe(204);
    expect((await h.real('R1')).delivery).toStrictEqual(open);
  });

  it('U12 a failed send to the old contact that ends after the change adds history and reschedules nothing', async () => {
    const response = deferred<Response>();
    const h = setup({ answer: () => response.promise });
    await h.book('R1', EMAIL, 'email');
    await h.dispatcher.tick(); // send 1 to A, still open
    h.advance(100);
    await h.changeContact('R1', toSms);
    const changedAt = h.now();

    response.resolve(new Response(null, { status: 503 }));
    await h.dispatcher.stop();

    const d = (await h.real('R1')).delivery!;
    expect(d).toMatchObject({ state: 'PENDING', attempts: 1, nextAttemptAt: changedAt, guest: PHONE, stuck: false });
    expect(d.history).toEqual([expect.objectContaining({ attempt: 1, outcome: 'rejected', httpStatus: 503 })]);
  });

  it("U13 a sweep that saw the old send's lease end does nothing after the change", async () => {
    let raced = false;
    /** The change lands right after the sweep listed the deliveries, before its compare-and-set. */
    class RacyStore extends MemoryStore {
      override async listDeliveries() {
        const listed = await super.listDeliveries();
        if (!raced && listed.some((d) => d.state === 'IN_FLIGHT')) {
          raced = true;
          expect((await h.changeContact('R1', toSms)).json()).toMatchObject({ changed: true });
        }
        return listed;
      }
    }
    const h = setup({ store: new RacyStore(), answer: accepted });
    await h.book('R1', EMAIL, 'email');
    await h.tickAndSettle(); // send 1 to A, accepted, no ack
    h.advance(3_000); // its lease ends
    const logged: string[] = [];
    vi.spyOn(h.app.log, 'info').mockImplementation(((_obj: object, msg: string) => logged.push(msg)) as never);

    await h.tickAndSettle();

    expect(raced).toBe(true);
    expect(logged).not.toContain('ack timeout, retry scheduled');
    // The claim of the same tick sent it to the new contact at once, with no backoff from the sweep.
    expect(h.sent.map((m) => [m.guest, m.attempt])).toEqual([
      [EMAIL, 1],
      [PHONE, 2],
    ]);
  });

  it('U15 a delivery changed while its send was open is sent to the new contact on the next tick, same messageId', async () => {
    const h = setup({ answer: accepted });
    const { messageId, code } = await bookedAndSent(h);
    expect((await h.real('R1')).delivery).toMatchObject({ state: 'IN_FLIGHT', leaseUntil: STORY_START + 3_000 });

    await h.changeContact('R1', toSms);
    await h.tickAndSettle();

    const [toOld, toNew] = h.sent as [SentMessage, SentMessage];
    expect(toNew).toMatchObject({ guest: PHONE, channel: 'sms', messageId, attempt: 2, confirmationCode: code });
    expect(toOld).toMatchObject({ guest: EMAIL, channel: 'email', messageId, attempt: 1, confirmationCode: code });
    expect(toNew.ackToken).toBe(h.tokenOf(messageId, 2));
    expect((await h.real('R1')).delivery).toMatchObject({ state: 'IN_FLIGHT', attempts: 2 });
  });
});

describe('POST /bookings and the read routes', () => {
  it('I12 POST with channel sms: stored cleaned, the lookup shows the masked number and the channel', async () => {
    const h = setup();
    const res = await h.book('R1', PHONE_TYPED, 'sms');
    expect(res.statusCode).toBe(202);
    expect(res.json()).toStrictEqual({
      reservationId: 'R1',
      status: 'pending_delivery',
      links: { delivery: '/bookings/R1/delivery' },
    });

    const { booking, delivery } = await h.real('R1');
    expect(booking).toStrictEqual({
      reservationId: 'R1',
      guest: PHONE,
      channel: 'sms',
      confirmationCode: 'zqx01',
      createdAt: new Date(STORY_START).toISOString(),
    });
    expect(delivery).toMatchObject({ guest: PHONE, channel: 'sms' });

    const lookup = await h.lookup('zqx01');
    expect(lookup.json()).toStrictEqual({
      confirmationCode: 'zqx01',
      reservationId: 'R1',
      guest: '+***23',
      channel: 'sms',
      createdAt: new Date(STORY_START).toISOString(),
      delivery: { status: 'PENDING', attempts: 0, deliveredAt: null },
    });
    expectNoContact(lookup.body, [PHONE, PHONE_TYPED]);
  });

  it('POST with channel email: stored lowercased, refused when not valid for the channel', async () => {
    const h = setup();
    expect((await h.book('R1', ' Maria@Example.org ', 'email')).statusCode).toBe(202);
    expect((await h.real('R1')).booking).toMatchObject({ guest: EMAIL, channel: 'email' });
    expect((await h.lookup('zqx01')).json()).toMatchObject({ guest: 'm***@example.org', channel: 'email' });

    const refused: [string, string][] = [
      ['0100 123 4567', 'sms'],
      ['maria@example', 'email'],
      [EMAIL, 'fax'],
    ];
    for (const [guest, channel] of refused) {
      const res = await h.app.inject({
        method: 'POST',
        url: '/bookings',
        payload: { reservationId: 'R2', guest, channel },
      });
      expect(res.statusCode, `${channel} ${guest}`).toBe(400);
      expect(res.json()).toStrictEqual({ error: 'invalid_request', message: expect.any(String) });
      expectNoContact(res.body, [guest]);
    }
    expect((await h.real('R2')).booking).toBeNull();
  });

  it('I13 a repeat POST: the same contact is 200, another is 409, also after a change', async () => {
    const h = setup();
    expect((await h.book('R1', PHONE_TYPED, 'sms')).statusCode).toBe(202);
    expect((await h.book('R1', '+44-7700-900-123', 'sms')).statusCode).toBe(200);

    const conflict = await h.book('R1', '+447700900999', 'sms');
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toStrictEqual({
      error: 'reservation_conflict',
      message: 'This reservation already has a booking for another guest',
    });
    // Same address on another channel is another contact.
    expect((await h.book('R1', EMAIL, 'email')).statusCode).toBe(409);

    await h.changeContact('R1', toEmail);
    // Compared with the contact the booking has now, not the one it was made with.
    expect((await h.book('R1', PHONE_TYPED, 'sms')).statusCode).toBe(409);
    expect((await h.book('R1', 'MARIA@example.org', 'email')).statusCode).toBe(200);
    // A repeat never changes a contact.
    expect((await h.real('R1')).booking).toMatchObject({ guest: EMAIL, channel: 'email' });
  });

  it('I14 the old body gives the same booking and lookup as before change 1', async () => {
    const h = setup();
    const res = await h.book('R1', ' Maria@Example.org ');
    expect(res.statusCode).toBe(202);
    expect(res.json()).toStrictEqual({
      reservationId: 'R1',
      status: 'pending_delivery',
      links: { delivery: '/bookings/R1/delivery' },
    });

    const { booking, delivery } = await h.real('R1');
    expect(booking).toStrictEqual({
      reservationId: 'R1',
      guest: 'Maria@Example.org',
      confirmationCode: 'zqx01',
      createdAt: new Date(STORY_START).toISOString(),
    });
    expect(Object.keys(delivery!).sort()).toEqual([
      'attempts',
      'confirmationCode',
      'createdAt',
      'deliveredAt',
      'guest',
      'history',
      'leaseUntil',
      'messageId',
      'nextAttemptAt',
      'reservationId',
      'state',
      'stuck',
    ]);
    expect((await h.lookup('zqx01')).json()).toStrictEqual({
      confirmationCode: 'zqx01',
      reservationId: 'R1',
      guest: 'M***@Example.org',
      createdAt: new Date(STORY_START).toISOString(),
      delivery: { status: 'PENDING', attempts: 0, deliveredAt: null },
    });
    // Any text is still a guest without a channel, and a repeat ignores case.
    expect((await h.book('R2', '0100 123 4567')).statusCode).toBe(202);
    expect((await h.book('R1', 'maria@example.org')).statusCode).toBe(200);
    expect((await h.book('R1', 'bob@example.org')).statusCode).toBe(409);

    await h.tickAndSettle();
    expect(h.sent[0]).not.toHaveProperty('channel');
  });

  it('I15 the timeline has no ignoredAcks and no sendsToOldContacts key until one is above 0', async () => {
    const h = setup({ answer: accepted });
    const keys = async () => Object.keys((await h.timeline('R1')).json()).sort();
    const BASE = [
      'attempts',
      'createdAt',
      'deliveredAt',
      'history',
      'messageId',
      'nextAttemptAt',
      'reservationId',
      'status',
      'stuck',
    ];
    await h.book('R1', EMAIL, 'email');
    expect(await keys()).toEqual(BASE);
    // A change before any send leaves the count at 0.
    await h.changeContact('R1', { guest: OTHER_EMAIL, channel: 'email' });
    expect(await keys()).toEqual(BASE);

    await h.tickAndSettle();
    await h.changeContact('R1', toSms);
    expect(await keys()).toEqual([...BASE, 'sendsToOldContacts'].sort());

    const { messageId } = (await h.real('R1')).delivery!;
    await h.ack(messageId, h.tokenOf(messageId, 1));
    expect(await keys()).toEqual([...BASE, 'ignoredAcks', 'sendsToOldContacts'].sort());
  });

  it('the ops list and detail show the masked new contact, its channel and the two counts, never the full contact', async () => {
    const view = { mode: 'online', received: 1, displayed: 1, inbox: [] };
    const h = setup({
      answer: accepted,
      deviceView: () =>
        new Response(JSON.stringify(view), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const { messageId, code } = await bookedAndSent(h);
    await h.changeContact('R1', toSms);
    await h.ack(messageId, h.tokenOf(messageId, 1));

    const list = await h.ops('GET', '/ops/deliveries');
    const all = await h.ops('GET', '/ops/deliveries?all=true');
    const detail = await h.ops('GET', `/ops/deliveries/${messageId}`);

    for (const res of [list, all]) {
      expect(res.statusCode).toBe(200);
      const [item] = res.json().deliveries as Record<string, unknown>[];
      expect(item).toMatchObject({ messageId, guest: '+***23', channel: 'sms' });
      expect(Object.keys(item!).sort()).toEqual([
        'ageSeconds',
        'attempts',
        'channel',
        'createdAt',
        'guest',
        'lastAttempt',
        'messageId',
        'nextAttemptAt',
        'reservationId',
        'state',
        'stuck',
      ]);
    }
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      messageId,
      guest: '+***23',
      channel: 'sms',
      sendsToOldContacts: 1,
      ignoredAcks: 1,
      device: { mode: 'online', received: 0, displayed: 0 },
    });
    // The detail asks the device of the contact the booking has now.
    expect(h.deviceCalls).toEqual([PHONE]);
    for (const res of [list, all, detail]) {
      expect(res.body).not.toContain(code);
      expectNoContact(res.body, [EMAIL, PHONE]);
    }
  });
});
