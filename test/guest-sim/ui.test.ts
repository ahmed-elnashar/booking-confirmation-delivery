import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGuestSim } from '../../guest-sim/app';

const config = { port: 4000, serverBaseUrl: 'http://server.test', webhookSecret: 'secret' };
const apps: ReturnType<typeof buildGuestSim>[] = [];
const makeApp = (fetchImpl?: typeof fetch) => {
  const app = buildGuestSim({ config, logger: false, fetchImpl });
  apps.push(app);
  return app;
};
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('guest simulator page', () => {
  it('serves the page', async () => {
    const response = await makeApp().inject({ method: 'GET', url: '/' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(response.body).toContain('Guest device simulator');
  });

  it('tells the page where the server is', async () => {
    const response = await makeApp().inject({ method: 'GET', url: '/ui-config' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ serverBaseUrl: 'http://server.test' });

    const dockerApp = buildGuestSim({ config: { ...config, serverPublicUrl: 'http://localhost:3000' }, logger: false });
    expect((await dockerApp.inject({ method: 'GET', url: '/ui-config' })).json()).toEqual({
      serverBaseUrl: 'http://localhost:3000',
    });
    await dockerApp.close();
  });

  it.each([
    [202, { status: 'accepted' }],
    [409, { error: 'reservation_exists' }],
  ])('forwards a booking and passes back %i', async (status, payload) => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(payload), { status });
    }) as unknown as typeof fetch;
    const response = await makeApp(fetchImpl).inject({
      method: 'POST',
      url: '/demo/bookings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ reservationId: 'R1', guest: 'ana@example.com' }),
    });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toEqual(payload);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://server.test/bookings');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ reservationId: 'R1', guest: 'ana@example.com' });
  });

  it('answers 502 when the server cannot be reached', async () => {
    const fetchImpl = (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;
    const response = await makeApp(fetchImpl).inject({
      method: 'POST',
      url: '/demo/bookings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ reservationId: 'R1', guest: 'ana@example.com' }),
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: 'server_unreachable' });
  });

  it('never writes data into the page with innerHTML', async () => {
    const source = await readFile(new URL('../../guest-sim/public/index.html', import.meta.url), 'utf8');
    expect(source).not.toContain('innerHTML');
  });
});
