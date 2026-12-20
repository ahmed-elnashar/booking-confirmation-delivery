import crypto from 'node:crypto';

export const CODE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const CODE_LENGTH = 5;
export const CODE_PATTERN = /^[a-z0-9]{5}$/;

/**
 * A random confirmation code. The default RNG is crypto.randomInt because the code is what proves a
 * guest owns a booking, so it must not be guessable from earlier codes (Math.random is).
 * The caller handles collisions: the store refuses a code that is already taken.
 */
export function generateCode(randomInt: (max: number) => number = crypto.randomInt): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return code;
}
