import { describe, expect, it } from 'vitest';
import { sendConfirmation } from '../../src/delivery/channel';
import { makeAckToken, verifyBody } from '../../src/shared/signing';
import { makeDelivery, testConfig } from './delivery-fixtures';

const NOW = Date.parse('2026-12-20T17:00:00.000Z');
const config = testConfig({ webhookSecret: 'hook-secret', ackSecret: 'ack-secret', sendTimeoutMs: 50 });

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(answer: (call: Call) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('sendConfirmation', () => {
  it('POSTs the protocol body, signed over the exact string sent, to the URL-encoded guest inbox', async () => {
    const delivery = makeDelivery({ guest: 'ana+1@example.com', attempts: 3, state: 'IN_FLIGHT' });
    const { calls, fetchImpl } = fakeFetch(() => new Response(null, { status: 200 }));

    await sendConfirmation(delivery, { config, fetchImpl, now: () => NOW });

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe('http://guest.test/devices/ana%2B1%40example.com/inbox');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');

    const rawBody = init.body as string;
    expect(verifyBody('hook-secret', rawBody, headers['x-signature'])).toBe(true);
    expect(JSON.parse(rawBody)).toEqual({
      messageId: 'msg-1',
      confirmationCode: 'zq7x9',
      reservationId: 'R1',
      attempt: 3,
      sentAt: '2026-12-20T17:00:00.000Z',
      ackToken: makeAckToken('ack-secret', 'msg-1', 3),
    });
    expect(Object.keys(JSON.parse(rawBody))).toEqual([
      'messageId',
      'confirmationCode',
      'reservationId',
      'attempt',
      'sentAt',
      'ackToken',
    ]);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('a trailing slash on GUEST_BASE_URL does not give a double slash', async () => {
    const { calls, fetchImpl } = fakeFetch(() => new Response(null, { status: 200 }));
    await sendConfirmation(makeDelivery({ attempts: 1 }), {
      config: { ...config, guestBaseUrl: 'http://guest.test/' },
      fetchImpl,
      now: () => NOW,
    });
    expect(calls[0]!.url).toBe('http://guest.test/devices/ana%40example.com/inbox');
  });

  it('200 is accepted, and the response body is read to the end', async () => {
    const response = new Response('{"received":true}', { status: 200 });
    const { fetchImpl } = fakeFetch(() => response);
    let clock = NOW;
    const result = await sendConfirmation(makeDelivery({ attempts: 1 }), {
      config,
      fetchImpl,
      now: () => (clock += 7),
    });
    expect(result).toEqual({
      attempt: 1,
      sentAt: new Date(NOW + 7).toISOString(),
      outcome: 'accepted',
      httpStatus: 200,
      latencyMs: 7,
      error: null,
    });
    expect(response.bodyUsed).toBe(true);
  });

  it('503 is rejected with the status, and the body is read too', async () => {
    const response = new Response('{"error":"device_unreachable"}', { status: 503 });
    const { fetchImpl } = fakeFetch(() => response);
    const result = await sendConfirmation(makeDelivery({ attempts: 2 }), { config, fetchImpl, now: () => NOW });
    expect(result).toMatchObject({ attempt: 2, outcome: 'rejected', httpStatus: 503, error: null });
    expect(response.bodyUsed).toBe(true);
  });

  it('a thrown error is a network_error with a short message, never a throw', async () => {
    const { fetchImpl } = fakeFetch(() => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) });
    });
    const result = await sendConfirmation(makeDelivery({ attempts: 1 }), { config, fetchImpl, now: () => NOW });
    expect(result).toMatchObject({ outcome: 'network_error', httpStatus: null, error: 'fetch failed: ECONNREFUSED' });
  });

  it('a device that never answers is aborted after sendTimeoutMs and counts as a network_error', async () => {
    // Like real fetch: hangs until the signal fires, then rejects with the signal's reason.
    const { calls, fetchImpl } = fakeFetch(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
        }),
    );
    const started = Date.now();
    const result = await sendConfirmation(makeDelivery({ attempts: 1 }), { config, fetchImpl, now: Date.now });
    const elapsed = Date.now() - started;

    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ outcome: 'network_error', httpStatus: null, error: 'timeout after 50 ms' });
    expect(elapsed).toBeGreaterThanOrEqual(45);
    expect(elapsed).toBeLessThan(1_000);
  });

  it('a long error message is cut to 200 characters', async () => {
    const { fetchImpl } = fakeFetch(() => {
      throw new Error('x'.repeat(500));
    });
    const result = await sendConfirmation(makeDelivery({ attempts: 1 }), { config, fetchImpl, now: () => NOW });
    expect(result.error).toHaveLength(200);
  });

  it('a delivery with a channel sends "channel"; without one the body has no channel key', async () => {
    const { calls, fetchImpl } = fakeFetch(() => new Response(null, { status: 200 }));
    await sendConfirmation(makeDelivery({ attempts: 1, channel: 'sms' }), { config, fetchImpl, now: () => NOW });
    await sendConfirmation(makeDelivery({ attempts: 1 }), { config, fetchImpl, now: () => NOW });
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ channel: 'sms' });
    expect(Object.hasOwn(JSON.parse(calls[1]!.init.body as string), 'channel')).toBe(false);
  });

  it('every message carries a token with its own send number, on the first send and on a retry', async () => {
    const { calls, fetchImpl } = fakeFetch(() => new Response(null, { status: 200 }));
    await sendConfirmation(makeDelivery({ attempts: 1 }), { config, fetchImpl, now: () => NOW });
    await sendConfirmation(makeDelivery({ attempts: 2 }), { config, fetchImpl, now: () => NOW });
    expect(JSON.parse(calls[0]!.init.body as string).ackToken).toBe(makeAckToken('ack-secret', 'msg-1', 1));
    expect(JSON.parse(calls[1]!.init.body as string).ackToken).toBe(makeAckToken('ack-secret', 'msg-1', 2));
  });
});
