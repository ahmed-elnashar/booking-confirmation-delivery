import type { Channel, Contact } from './types';

export type ParseContactResult = { ok: true; contact: Contact } | { ok: false; message: string };

const MAX_LENGTH = 254;
const PHONE = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The messages show the wanted form and never the input: they may be logged or shown.
const bad = (message: string): ParseContactResult => ({ ok: false, message });

/** Cleans and checks an address for its channel. No channel: the rule from before change 1. */
export function parseContact(guest: string, channel?: Channel): ParseContactResult {
  if (channel === 'sms') {
    const phone = guest.replace(/[\s\-.()]/g, '');
    if (!PHONE.test(phone)) return bad('guest must be a phone number in international form, like +201001234567');
    return { ok: true, contact: { guest: phone, channel } };
  }
  const trimmed = guest.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_LENGTH) {
    return bad(`guest must be 1 to ${MAX_LENGTH} characters`);
  }
  if (channel === 'email') {
    const email = trimmed.toLowerCase();
    if (!EMAIL.test(email)) return bad('guest must be an email address, like ana@example.com');
    return { ok: true, contact: { guest: email, channel } };
  }
  return { ok: true, contact: { guest: trimmed } };
}

export function sameContact(a: Contact, b: Contact): boolean {
  if (a.channel && b.channel) return a.channel === b.channel && a.guest === b.guest;
  // A contact from before change 1 is compared as it always was: ignoring case.
  return a.guest.toLowerCase() === b.guest.toLowerCase();
}

export function maskContact(contact: Contact): string {
  const { guest } = contact;
  if (contact.channel === 'sms') return `+***${guest.slice(-2)}`;
  // Split on the last @: the domain never contains one, a quoted local part might.
  const at = guest.lastIndexOf('@');
  const local = at === -1 ? guest : guest.slice(0, at);
  const domain = at === -1 ? '' : guest.slice(at);
  // Array.from splits by code point, so an emoji or accented first letter is not cut in half.
  const first = Array.from(local)[0] ?? '';
  return `${first}***${domain}`;
}
