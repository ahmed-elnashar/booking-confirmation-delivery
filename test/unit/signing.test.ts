import { describe, expect, it } from 'vitest';
import { makeAckToken, signBody, verifyAckToken, verifyBody } from '../../src/shared/signing';
import { ackTokenAttempt } from '../../src/shared/signing';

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

  it('a numbered ack token is valid only for its message, its number and its secret', () => {
    const token = makeAckToken('ack-secret', 'm1', 3);
    expect(verifyAckToken('ack-secret', 'm1', token)).toBe(true);
    expect(verifyAckToken('ack-secret', 'm2', token)).toBe(false);
    expect(verifyAckToken('other', 'm1', token)).toBe(false);
    expect(ackTokenAttempt('ack-secret', 'm1', token)).toBe(3);
  });

  it('ackTokenAttempt gives 0 for a token in the old format; a token with a changed number is refused', () => {
    const old = makeAckToken('ack-secret', 'm1');
    expect(ackTokenAttempt('ack-secret', 'm1', old)).toBe(0);
    const numbered = makeAckToken('ack-secret', 'm1', 3);
    expect(ackTokenAttempt('ack-secret', 'm1', `4.${numbered.slice(2)}`)).toBeNull();
  });

  it.each([
    '03.' + 'a'.repeat(64),
    '3.' + 'a'.repeat(64),
    '3.',
    '.abc',
    '+3.' + 'a'.repeat(64),
    '3 .' + 'a'.repeat(64),
    '9'.repeat(400) + '.' + 'a'.repeat(64),
  ])('refuses malformed numbered token %s', (token) => expect(ackTokenAttempt('ack-secret', 'm1', token)).toBeNull());
});
