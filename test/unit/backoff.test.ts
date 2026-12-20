import { describe, expect, it } from 'vitest';
import { backoffDelay } from '../../src/delivery/backoff';

const zero = () => 0;
const almostOne = () => 0.999;

describe('backoffDelay', () => {
  it('is 0 when random gives 0, whatever the attempt', () => {
    for (const attempts of [1, 2, 5, 20]) expect(backoffDelay(attempts, 500, 30_000, zero)).toBe(0);
  });

  it('stays just under base * 2^(attempts - 1) when random gives 0.999', () => {
    expect(backoffDelay(1, 500, 30_000, almostOne)).toBe(499);
    expect(backoffDelay(2, 500, 30_000, almostOne)).toBe(999);
    expect(backoffDelay(3, 500, 30_000, almostOne)).toBe(1998);
    expect(backoffDelay(4, 500, 30_000, almostOne)).toBe(3996);
  });

  it('never goes above the cap', () => {
    expect(backoffDelay(7, 500, 30_000, almostOne)).toBe(29_970);
    expect(backoffDelay(30, 500, 30_000, almostOne)).toBe(29_970);
  });

  it('is a whole number in [0, ceiling) for real random values', () => {
    for (let attempts = 1; attempts <= 40; attempts++) {
      const delay = backoffDelay(attempts, 500, 30_000);
      expect(Number.isInteger(delay)).toBe(true);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThan(Math.min(30_000, 500 * 2 ** (attempts - 1)));
    }
  });

  it('does not overflow for huge attempt counts, even with a base of 0', () => {
    for (const attempts of [1_100, 1e6, Number.MAX_SAFE_INTEGER]) {
      expect(backoffDelay(attempts, 500, 30_000, almostOne)).toBe(29_970);
      expect(backoffDelay(attempts, 0, 30_000, almostOne)).toBe(0);
    }
  });
});
