import type { LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createEventBuffer, type EventBuffer } from '../../src/ops/events';
import { STORY_FIRST_BACKOFF, storyHarness, type StoryHarness } from './helpers';

// The first tests that read the real log: buildServer with logger true, every line collected. The
// code and a full guest contact must not be in any of them, nor in the console's live log.

const CODE = 'zqx01';
const PHONE_TYPED = '+44 7700 900123';
const PHONE = '+447700900123';
const EMAIL_TYPED = 'Maria.Silva@Example.org';
const EMAIL = 'maria.silva@example.org';

/** Every form a secret could take in a line: as typed, cleaned, without the plus, url-encoded. */
const FORBIDDEN = [
  CODE,
  PHONE_TYPED,
  PHONE,
  PHONE.slice(1),
  // The number without its country code, in case only a part leaks.
  '7700900123',
  EMAIL_TYPED,
  EMAIL,
  ...[PHONE_TYPED, PHONE, EMAIL_TYPED, EMAIL].map(encodeURIComponent),
];

function expectNoSecret(text: string, where: string) {
  // Lowercased on both sides: an email in any case, and %2b as well as %2B.
  const lower = text.toLowerCase();
  for (const form of FORBIDDEN)
    expect(lower, `${where} holds ${form.length} characters of a secret`).not.toContain(form.toLowerCase());
}

const harnesses: StoryHarness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.close()));
});

/**
 * A booking by SMS, a change to email, an old ack, "online" calls of both contacts, a resend, a
 * failed and an accepted send to the new contact, the new ack and a lookup. Returns every answer.
 */
async function runStory(options: { logWrite?: (line: string) => void; events?: EventBuffer }) {
  let emailSends = 0;
  const h = storyHarness({
    ...options,
    // The phone takes the message and loses the ack. The email device is down for one send.
    answer: (m) => new Response(null, { status: m.guest === EMAIL && ++emailSends === 1 ? 503 : 200 }),
    deviceView: () =>
      new Response(
        JSON.stringify({
          mode: 'online',
          received: 1,
          displayed: 1,
          inbox: [{ messageId: 'x', confirmationCode: CODE, receivedCount: 1 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  harnesses.push(h);
  const answers: LightMyRequestResponse[] = [];
  const keep = async (pending: Promise<LightMyRequestResponse>, status: number) => {
    const res = await pending;
    expect(res.statusCode, res.body).toBe(status);
    answers.push(res);
    return res;
  };

  await keep(h.book('R1', PHONE_TYPED, 'sms'), 202);
  await h.tickAndSettle(); // send 1 to the phone
  const { messageId } = (await h.real('R1')).delivery!;
  expect((await keep(h.changeContact('R1', { guest: EMAIL_TYPED, channel: 'email' }), 200)).json()).toMatchObject({
    changed: true,
  });
  await keep(h.ack(messageId, h.sent[0]!.ackToken), 204); // the old ack
  await keep(h.online(PHONE), 204);
  await keep(h.online(EMAIL), 204);
  await keep(h.ops('POST', `/ops/deliveries/${messageId}/resend`), 202);
  await keep(h.ops('GET', '/ops/deliveries'), 200);
  await keep(h.ops('GET', `/ops/deliveries/${messageId}`), 200);
  await h.tickAndSettle(); // send 2 to the email fails
  h.advance(STORY_FIRST_BACKOFF);
  await h.tickAndSettle(); // send 3 to the email is accepted
  expect(h.sent.map((m) => m.guest)).toEqual([PHONE, EMAIL, EMAIL]);
  await keep(h.ack(messageId, h.sent[2]!.ackToken), 204); // the new ack
  await keep(h.lookup(CODE), 200);
  await keep(h.lookup(CODE.toUpperCase()), 200);
  await keep(h.timeline('R1'), 200);
  await keep(h.ops('GET', '/ops/deliveries?all=true'), 200);
  await keep(h.ops('GET', `/ops/deliveries/${messageId}`), 200);
  expect((await h.timeline('R1')).json()).toMatchObject({ status: 'DELIVERED', ignoredAcks: 1 });
  return { h, answers, messageId };
}

describe('the real log of a contact change', () => {
  it('L1 with the real logger: a booking by SMS, a change to email, an old ack, a new ack, a lookup, an "online" call and a resend leave no code, no phone number and no email in any log line', async () => {
    const lines: string[] = [];
    const { messageId } = await runStory({ logWrite: (line) => lines.push(line) });

    expect(lines.length).toBeGreaterThan(20);
    for (const line of lines) expectNoSecret(line, 'a log line');

    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const byMsg = (msg: string) => parsed.filter((p) => p.msg === msg);
    expect(byMsg('contact changed')).toEqual([
      expect.objectContaining({ reservationId: 'R1', messageId, attempts: 1 }),
    ]);
    expect(byMsg('ack from an old contact ignored')).toEqual([
      expect.objectContaining({ reservationId: 'R1', messageId, attempt: 1, sendsToOldContacts: 1 }),
    ]);
    // The other steps of the story did log, so the check above looked at real lines.
    for (const msg of ['manual resend', 'send failed, retry scheduled', 'confirmation delivered']) {
      expect(byMsg(msg), msg).toHaveLength(1);
    }
    expect(parsed.filter((p) => p.msg === 'incoming request').length).toBeGreaterThan(10);
  });

  it('L2 the console stream and every ops answer for that story hold no code and no full contact', async () => {
    const events = createEventBuffer();
    const { h, answers } = await runStory({ logWrite: () => {}, events });

    // The answers of the routes that may show a booking. GET /:code is the one place for the code.
    for (const res of answers) {
      const url = res.raw.req.url ?? '';
      if (url.toLowerCase() === `/${CODE}`) {
        expect(res.json().confirmationCode).toBe(CODE);
        expectNoSecret(res.body.replace(CODE, ''), `the answer of ${url}`);
        continue;
      }
      expectNoSecret(res.body, `the answer of ${url}`);
    }
    const opsAnswers = answers.filter((res) => (res.raw.req.url ?? '').startsWith('/ops/deliveries'));
    expect(opsAnswers.map((res) => res.raw.req.url)).toEqual([
      expect.stringMatching(/\/resend$/),
      '/ops/deliveries',
      expect.stringMatching(/^\/ops\/deliveries\/[^/]+$/),
      '/ops/deliveries?all=true',
      expect.stringMatching(/^\/ops\/deliveries\/[^/]+$/),
    ]);

    const stream = h.ops('GET', '/ops/events');
    // Let the handler send the buffered events, then end the stream by closing the app.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await h.app.close();
    const res = await stream;
    expect(res.statusCode).toBe(200);
    const sent = res.body.split('\n\n').filter((chunk) => chunk.startsWith('data: '));
    expect(sent.length).toBe(events.list().length);
    expect(res.body).toContain('"msg":"contact changed"');
    expect(res.body).toContain('"msg":"ack from an old contact ignored"');
    expectNoSecret(res.body, 'the console stream');
  });
});
