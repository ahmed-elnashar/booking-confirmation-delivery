import { describe, expect, it } from 'vitest';
import { createEventBuffer, teeLogStream, toEvent } from '../../src/ops/events';
import { redactUrl } from '../../src/server';

const base = { time: '2026-12-20T10:00:00.000Z', level: 'info' };

describe('event buffer', () => {
  it('keeps the last 200 of 201 pushes, oldest first, with rising ids', () => {
    const events = createEventBuffer();
    for (let i = 1; i <= 201; i++) events.push({ ...base, msg: `line ${i}` });
    const list = events.list();
    expect(list).toHaveLength(200);
    expect(list[0]).toMatchObject({ id: 2, msg: 'line 2' });
    expect(list.at(-1)).toMatchObject({ id: 201, msg: 'line 201' });
  });

  it('tells a listener about new events until it unsubscribes', () => {
    const events = createEventBuffer({ limit: 5 });
    const seen: string[] = [];
    const unsubscribe = events.subscribe((e) => seen.push(e.msg));
    events.push({ ...base, msg: 'a' });
    unsubscribe();
    events.push({ ...base, msg: 'b' });
    expect(seen).toEqual(['a']);
  });
});

describe('toEvent', () => {
  it('keeps only the whitelisted fields and drops a code, a guest, an ack token and the rest', () => {
    const event = toEvent(
      {
        level: 30,
        time: Date.parse(base.time),
        msg: 'confirmation delivered',
        reservationId: 'R1',
        messageId: 'm1',
        attempts: 2,
        confirmationCode: 'zq7x9',
        guest: 'ana@example.com',
        ackToken: 'secret-ack',
        pid: 123,
        hostname: 'box',
      },
      redactUrl,
    );
    expect(event).toEqual({
      ...base,
      msg: 'confirmation delivered',
      reservationId: 'R1',
      messageId: 'm1',
      attempts: 2,
    });
    const text = JSON.stringify(event);
    for (const secret of ['zq7x9', 'ana@example.com', 'secret-ack', 'hostname']) expect(text).not.toContain(secret);
  });

  it('redacts a code in the url exactly like the request log does', () => {
    const event = toEvent(
      { level: 30, time: 0, msg: 'incoming request', req: { method: 'GET', url: '/a2b34' } },
      redactUrl,
    );
    expect(event.url).toBe(redactUrl('/a2b34'));
    expect(event.url).toBe('/[code]');
    expect(event.method).toBe('GET');
  });

  it('takes the status code of a request log from res', () => {
    expect(toEvent({ level: 40, msg: 'request completed', res: { statusCode: 404 } }, redactUrl)).toMatchObject({
      level: 'warn',
      statusCode: 404,
    });
  });
});

describe('teeLogStream', () => {
  it('writes every line on unchanged and feeds the buffer only with JSON lines', () => {
    const events = createEventBuffer();
    const written: string[] = [];
    const stream = teeLogStream(events, redactUrl, (line) => written.push(line));
    const json = `${JSON.stringify({ level: 30, time: 0, msg: 'hello', confirmationCode: 'zq7x9' })}\n`;
    stream.write(json);
    stream.write('not json\n');
    expect(written).toEqual([json, 'not json\n']);
    expect(events.list().map((e) => e.msg)).toEqual(['hello']);
    expect(JSON.stringify(events.list())).not.toContain('zq7x9');
  });

  it('leaves read-only polling calls out of the live log, with their completed line, but not out of stdout', () => {
    const events = createEventBuffer();
    const written: string[] = [];
    const stream = teeLogStream(events, redactUrl, (line) => written.push(line));
    const line = (record: object) => `${JSON.stringify({ level: 30, time: 0, ...record })}\n`;
    stream.write(line({ reqId: 'req-1', req: { method: 'GET', url: '/metrics' }, msg: 'incoming request' }));
    stream.write(
      line({ reqId: 'req-2', req: { method: 'GET', url: '/ops/deliveries?all=true' }, msg: 'incoming request' }),
    );
    stream.write(
      line({ reqId: 'req-3', req: { method: 'POST', url: '/ops/deliveries/m1/resend' }, msg: 'incoming request' }),
    );
    stream.write(line({ reqId: 'req-4', req: { method: 'GET', url: '/[code]' }, msg: 'incoming request' }));
    stream.write(line({ reqId: 'req-1', res: { statusCode: 200 }, msg: 'request completed' }));
    stream.write(line({ reqId: 'req-3', res: { statusCode: 202 }, msg: 'request completed' }));
    stream.write(line({ reservationId: 'R1', msg: 'send failed, retry scheduled' }));

    expect(written).toHaveLength(7);
    expect(events.list().map((e) => [e.msg, e.url ?? e.statusCode ?? e.reservationId])).toEqual([
      ['incoming request', '/ops/deliveries/m1/resend'],
      ['incoming request', '/[code]'],
      ['request completed', 202],
      ['send failed, retry scheduled', 'R1'],
    ]);
  });
});
