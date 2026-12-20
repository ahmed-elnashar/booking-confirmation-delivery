import { describe, expect, it } from 'vitest';
import { nearestRank } from '../../src/shared/percentiles';

describe('nearestRank', () => {
  it('returns the only value of a one-value list for any p', () => {
    expect(nearestRank([7], 50)).toBe(7);
    expect(nearestRank([7], 95)).toBe(7);
    expect(nearestRank([7], 0)).toBe(7);
  });

  it('gives 50 and 95 for p50 and p95 of 1..100', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(nearestRank(values, 50)).toBe(50);
    expect(nearestRank(values, 95)).toBe(95);
    expect(nearestRank(values, 100)).toBe(100);
  });

  it('rounds the rank up, so the value is always one from the list', () => {
    // n = 3: p50 is rank ceil(1.5) = 2, p95 is rank ceil(2.85) = 3.
    expect(nearestRank([10, 20, 30], 50)).toBe(20);
    expect(nearestRank([10, 20, 30], 95)).toBe(30);
  });

  it('does not sort for the caller', () => {
    // Pins the contract: on unsorted input the answer is just the value at that rank.
    expect(nearestRank([30, 10, 20], 50)).toBe(10);
  });
});
