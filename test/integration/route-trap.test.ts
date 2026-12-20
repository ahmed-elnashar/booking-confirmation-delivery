import { describe, expect, it, vi } from 'vitest';
import { CODE_PATTERN } from '../../src/codes';
import { makeApp } from './helpers';

// Record every route of every Fastify app, wherever it is registered (root or plugin), by adding an
// onRoute hook the moment the app is created. vi.hoisted makes the list available to the mock.
const recorded = vi.hoisted(() => [] as { method: string | string[]; url: string }[]);

vi.mock('fastify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fastify')>();
  const wrapped = ((options?: object) => {
    const app = actual.default(options);
    app.addHook('onRoute', (route) => {
      recorded.push({ method: route.method, url: route.url });
    });
    return app;
  }) as unknown as typeof actual.default;
  return { ...actual, default: wrapped, fastify: wrapped };
});

/** Static single-segment paths that `GET /:code` would shadow: a real code could never reach them. */
function pathsThatLookLikeCodes(urls: string[]): string[] {
  return urls.filter((url) => {
    const segment = url.slice(1);
    const isStaticSingleSegment = url.startsWith('/') && segment !== '' && !/[/:*]/.test(segment);
    return isStaticSingleSegment && CODE_PATTERN.test(segment.toLowerCase());
  });
}

describe('route trap', () => {
  it('the checker itself flags a path like /stats and ignores the rest', () => {
    expect(pathsThatLookLikeCodes(['/stats', '/STATS', '/health', '/:code', '/bookings', '/a/b12', '/'])).toEqual([
      '/stats',
      '/STATS',
    ]);
  });

  it('no static single-segment route of the app looks like a confirmation code', async () => {
    const { app } = makeApp();
    await app.ready();
    const urls = recorded.map((r) => r.url);
    // Make sure the hook really saw the app's routes, or this test would pass on an empty list.
    expect(urls).toEqual(expect.arrayContaining(['/bookings', '/:code', '/bookings/:reservationId/delivery']));
    expect(pathsThatLookLikeCodes(urls)).toEqual([]);
    await app.close();
  });
});
