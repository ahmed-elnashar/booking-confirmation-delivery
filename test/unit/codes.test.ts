import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CODE_ALPHABET, CODE_PATTERN, generateCode } from '../../src/codes';

describe('generateCode', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('code format: returns 5 characters of a-z and 0-9', () => {
    for (let i = 0; i < 500; i++) {
      const code = generateCode();
      expect(code).toHaveLength(5);
      expect(code).toMatch(CODE_PATTERN);
    }
  });

  it('uses crypto.randomInt by default, over the whole alphabet', () => {
    const spy = vi.spyOn(crypto, 'randomInt');
    generateCode();
    expect(spy).toHaveBeenCalledTimes(5);
    for (const call of spy.mock.calls) expect(call[0]).toBe(CODE_ALPHABET.length);
  });

  it('maps the random numbers onto the alphabet', () => {
    const values = [0, 25, 26, 35, 1];
    let i = 0;
    expect(generateCode(() => values[i++] ?? 0)).toBe('az09b');
  });

  it('can produce every character of the alphabet', () => {
    expect(CODE_ALPHABET).toHaveLength(36);
    const seen = new Set(Array.from({ length: 400 }, () => generateCode()).join(''));
    expect(seen.size).toBe(36);
  });
});
