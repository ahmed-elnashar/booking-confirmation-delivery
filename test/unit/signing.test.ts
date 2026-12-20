import { describe, expect, it } from 'vitest';
import { makeAckToken, signBody, verifyAckToken, verifyBody } from '../../src/shared/signing';

describe('signing', () => {
  it('accepts a body signed with the same secret', () => {
    const body = JSON.stringify({ messageId: 'm1' });
    expect(verifyBody('secret', body, signBody('secret', body))).toBe(true);
  });

  it('rejects a changed body, a wrong secret and a missing signature', () => {
    const body = JSON.stringify({ messageId: 'm1' });
    const signature = signBody('secret', body);
    expect(verifyBody('secret', body + ' ', signature)).toBe(false);
    expect(verifyBody('other', body, signature)).toBe(false);
    expect(verifyBody('secret', body, undefined)).toBe(false);
    expect(verifyBody('secret', body, 'sha256=short')).toBe(false);
  });

  it('makes an ack token that only fits its own message', () => {
    const token = makeAckToken('ack-secret', 'm1');
    expect(verifyAckToken('ack-secret', 'm1', token)).toBe(true);
    expect(verifyAckToken('ack-secret', 'm2', token)).toBe(false);
    expect(verifyAckToken('other', 'm1', token)).toBe(false);
    expect(verifyAckToken('ack-secret', 'm1', undefined)).toBe(false);
  });
});
