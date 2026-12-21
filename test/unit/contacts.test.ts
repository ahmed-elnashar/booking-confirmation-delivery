import { describe, expect, it } from 'vitest';
import { maskGuest, sameGuest } from '../../src/bookings/routes';
import { maskContact, parseContact, sameContact } from '../../src/contacts';

describe('parseContact', () => {
  it('an sms number loses spaces, dashes, dots and brackets and keeps the +', () => {
    for (const input of ['+20 100 123 4567', '+20-100-123-4567', '+20.100.123.4567', '+20 (100) 123 4567']) {
      expect(parseContact(input, 'sms')).toEqual({ ok: true, contact: { guest: '+201001234567', channel: 'sms' } });
    }
  });

  it('an sms number without +, with letters, too short or too long is refused', () => {
    const refused = ['201001234567', '+2010012abc', '+12345', '+1234567890123456', '+0201001234567', '0100 123 4567'];
    for (const input of refused) {
      expect(parseContact(input, 'sms').ok, input).toBe(false);
    }
    expect(parseContact('+1234567', 'sms').ok).toBe(true);
    expect(parseContact('+123456789012345', 'sms').ok).toBe(true);
  });

  it('an email is trimmed and lowercased; no @, two @ or a space is refused', () => {
    expect(parseContact('  Ana@Example.COM ', 'email')).toEqual({
      ok: true,
      contact: { guest: 'ana@example.com', channel: 'email' },
    });
    for (const input of ['ana.example.com', 'a@b@example.com', 'a na@example.com', 'ana@example', '']) {
      expect(parseContact(input, 'email').ok, input).toBe(false);
    }
    expect(parseContact(`${'a'.repeat(250)}@b.co`, 'email').ok).toBe(false);
  });

  it('no channel keeps the rule from before change 1', () => {
    const result = parseContact('  Ana Silva ');
    expect(result).toEqual({ ok: true, contact: { guest: 'Ana Silva' } });
    expect(result.ok && 'channel' in result.contact).toBe(false);
    expect(parseContact('x').ok).toBe(true);
    expect(parseContact('a'.repeat(254)).ok).toBe(true);
    expect(parseContact('a'.repeat(255)).ok).toBe(false);
    expect(parseContact('   ').ok).toBe(false);
  });

  it("a refused contact's message never contains the input", () => {
    const cases: [string, 'sms' | 'email' | undefined][] = [
      ['secret-person-123', 'sms'],
      ['secret person@x', 'email'],
      ['s'.repeat(300), undefined],
    ];
    for (const [input, channel] of cases) {
      const result = parseContact(input, channel);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).not.toContain(input);
    }
  });
});

describe('sameContact', () => {
  it('same channel and same cleaned address is the same, anything else is not', () => {
    const sms = { guest: '+201001234567', channel: 'sms' as const };
    expect(sameContact(sms, { ...sms })).toBe(true);
    expect(sameContact(sms, { guest: '+201001234568', channel: 'sms' })).toBe(false);
    expect(sameContact({ guest: 'a@b.co', channel: 'email' }, { guest: 'a@b.co', channel: 'email' })).toBe(true);
    expect(sameContact({ guest: 'a@b.co', channel: 'email' }, { guest: 'a@b.co', channel: 'sms' })).toBe(false);
  });

  it('a contact without a channel compares as before, ignoring case', () => {
    const pairs: [string, string][] = [
      ['Ana@x.com', 'ana@x.com'],
      ['ana silva', 'Ana Silva'],
      ['a', 'b'],
    ];
    for (const [a, b] of pairs) {
      expect(sameContact({ guest: a }, { guest: b })).toBe(sameGuest(a, b));
    }
    expect(sameContact({ guest: 'Ana@x.com' }, { guest: 'ana@x.com', channel: 'email' })).toBe(true);
  });
});

describe('maskContact', () => {
  it('sms keeps the + and the last 2 digits; email and no channel mask as before', () => {
    expect(maskContact({ guest: '+201001234567', channel: 'sms' })).toBe('+***67');
    const guests = [
      'ana@example.com',
      '+351912345678',
      'x',
      '"a@b"@example.com',
      '@example.com',
      'émile@example.com',
      '😀bob',
    ];
    for (const guest of guests) {
      expect(maskContact({ guest })).toBe(maskGuest(guest));
      expect(maskContact({ guest, channel: 'email' })).toBe(maskGuest(guest));
    }
  });
});
