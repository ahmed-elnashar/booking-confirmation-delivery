import { describe, expect, it } from 'vitest';
import { maskGuest } from '../../src/bookings/routes';
import { redactUrl } from '../../src/server';

describe('maskGuest', () => {
  it.each([
    ['ana@example.com', 'a***@example.com'],
    ['+351912345678', '+***'],
    ['x', 'x***'],
    ['"a@b"@example.com', '"***@example.com'],
    ['@example.com', '***@example.com'],
    ['émile@example.com', 'é***@example.com'],
    ['😀bob', '😀***'],
  ])('masks %s as %s', (guest, masked) => {
    expect(maskGuest(guest)).toBe(masked);
  });
});

describe('redactUrl', () => {
  it('hides a single path segment that looks like a code, in any case', () => {
    expect(redactUrl('/a2b34')).toBe('/[code]');
    expect(redactUrl('/A2B34?x=1')).toBe('/[code]');
  });

  it('also hides a code with a trailing slash or percent-encoding', () => {
    expect(redactUrl('/a2b34/')).toBe('/[code]');
    expect(redactUrl('/%61%32b34')).toBe('/[code]');
    expect(redactUrl('/%61%32b34/?x=1')).toBe('/[code]');
  });

  it('also hides a code sent as an absolute url', () => {
    expect(redactUrl('http://host/a2b34')).toBe('/[code]');
    expect(redactUrl('HTTPS://host:3000/A2B34?x=1')).toBe('/[code]');
    expect(redactUrl('http://host/bookings')).toBe('http://host/bookings');
  });

  it('keeps a url with broken percent-encoding as it is', () => {
    expect(redactUrl('/%zz')).toBe('/%zz');
  });

  it('keeps every other url', () => {
    expect(redactUrl('/bookings')).toBe('/bookings');
    expect(redactUrl('/bookings/R1/delivery')).toBe('/bookings/R1/delivery');
    expect(redactUrl('/abcdef')).toBe('/abcdef');
    expect(redactUrl('/')).toBe('/');
  });
});
