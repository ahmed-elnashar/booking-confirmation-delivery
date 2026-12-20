import { describe, expect, it } from 'vitest';
import { createLookupLimiter, DEFAULT_MAX_KEYS } from '../../src/bookings/lookup-limit';

/** A clock the test moves by hand. */
function fakeClock(start = Date.parse('2026-12-20T10:00:00.000Z')) {
  let at = start;
  return {
    now: () => at,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

function limiter(options: { limit?: number; windowMs?: number; maxKeys?: number } = {}) {
  const clock = fakeClock();
  const lim = createLookupLimiter({
    limit: options.limit ?? 3,
    windowMs: options.windowMs ?? 60_000,
    now: clock.now,
    maxKeys: options.maxKeys,
  });
  return { lim, clock };
}

describe('createLookupLimiter', () => {
  it('blocks nothing while the key is under the limit', () => {
    const { lim } = limiter({ limit: 3 });
    expect(lim.blockedFor('1.1.1.1')).toBe(0);
    lim.recordMiss('1.1.1.1');
    lim.recordMiss('1.1.1.1');
    expect(lim.blockedFor('1.1.1.1')).toBe(0);
  });

  it('blocks the key once it has limit misses, with the seconds left rounded up', () => {
    const { lim, clock } = limiter({ limit: 3, windowMs: 60_000 });
    lim.recordMiss('1.1.1.1');
    clock.advance(10_000);
    lim.recordMiss('1.1.1.1');
    lim.recordMiss('1.1.1.1');
    // The window started at the first miss, so 50 s are left.
    expect(lim.blockedFor('1.1.1.1')).toBe(50);
    clock.advance(400);
    expect(lim.blockedFor('1.1.1.1')).toBe(50);
    clock.advance(49_599);
    // 1 ms left still gives a whole second.
    expect(lim.blockedFor('1.1.1.1')).toBe(1);
  });

  it('frees and forgets the key when its window is over', () => {
    const { lim, clock } = limiter({ limit: 2, windowMs: 1_000 });
    lim.recordMiss('1.1.1.1');
    lim.recordMiss('1.1.1.1');
    expect(lim.blockedFor('1.1.1.1')).toBe(1);
    clock.advance(1_000);
    expect(lim.blockedFor('1.1.1.1')).toBe(0);
    expect(lim.size()).toBe(0);
    // A new miss starts a new window with a fresh count.
    lim.recordMiss('1.1.1.1');
    expect(lim.blockedFor('1.1.1.1')).toBe(0);
    expect(lim.size()).toBe(1);
  });

  it('drops keys with an over window on the next miss, even if they are never asked about again', () => {
    const { lim, clock } = limiter({ limit: 2, windowMs: 1_000 });
    lim.recordMiss('1.1.1.1');
    lim.recordMiss('2.2.2.2');
    clock.advance(1_000);
    lim.recordMiss('3.3.3.3');
    expect(lim.size()).toBe(1);
  });

  it('keeps keys apart', () => {
    const { lim } = limiter({ limit: 2 });
    lim.recordMiss('1.1.1.1');
    lim.recordMiss('1.1.1.1');
    lim.recordMiss('2.2.2.2');
    expect(lim.blockedFor('1.1.1.1')).toBeGreaterThan(0);
    expect(lim.blockedFor('2.2.2.2')).toBe(0);
    expect(lim.blockedFor('3.3.3.3')).toBe(0);
  });

  it('with limit 0 never blocks and stores nothing', () => {
    const { lim } = limiter({ limit: 0 });
    for (let i = 0; i < 100; i++) lim.recordMiss('1.1.1.1');
    expect(lim.blockedFor('1.1.1.1')).toBe(0);
    expect(lim.size()).toBe(0);
  });

  it('never holds more than maxKeys keys, and drops over windows before live ones', () => {
    const { lim, clock } = limiter({ limit: 2, windowMs: 1_000, maxKeys: 5 });
    // Two keys whose windows will be over, then three live ones.
    lim.recordMiss('old-1');
    lim.recordMiss('old-2');
    clock.advance(600);
    lim.recordMiss('live-1');
    lim.recordMiss('live-1');
    lim.recordMiss('live-2');
    lim.recordMiss('live-3');
    expect(lim.size()).toBe(5);

    clock.advance(400);
    // old-1 and old-2 are over now. Two new keys take their places, live-1 stays blocked.
    lim.recordMiss('new-1');
    lim.recordMiss('new-2');
    expect(lim.size()).toBe(5);
    expect(lim.blockedFor('live-1')).toBe(1);

    // Full of live keys: the oldest one (live-1) goes.
    lim.recordMiss('new-3');
    expect(lim.size()).toBe(5);
    expect(lim.blockedFor('live-1')).toBe(0);
  });

  it('stays at maxKeys under a scan from many addresses', () => {
    const { lim, clock } = limiter({ limit: 2, windowMs: 60_000, maxKeys: 100 });
    for (let i = 0; i < 1_000; i++) {
      lim.recordMiss(`10.0.${Math.floor(i / 256)}.${i % 256}`);
      clock.advance(1);
    }
    expect(lim.size()).toBe(100);
  });

  it('caps at 10,000 keys by default', () => {
    const { lim } = limiter();
    for (let i = 0; i < DEFAULT_MAX_KEYS + 50; i++) lim.recordMiss(`key-${i}`);
    expect(lim.size()).toBe(DEFAULT_MAX_KEYS);
  });
});
