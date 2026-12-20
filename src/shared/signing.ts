import { createHmac, timingSafeEqual } from 'node:crypto';

// Used by both sides: the server signs, the simulated device checks.

function hmacHex(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  // timingSafeEqual throws on different lengths, so check the length first.
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Value of the X-Signature header for a raw request body. */
export function signBody(secret: string, rawBody: string): string {
  return `sha256=${hmacHex(secret, rawBody)}`;
}

export function verifyBody(secret: string, rawBody: string, signature: string | undefined): boolean {
  if (!signature) return false;
  return safeEqual(signBody(secret, rawBody), signature);
}

/**
 * The ack token for a message. Only the server knows the secret, and the token only travels inside
 * the message itself, so only a device that received the message can ack it.
 */
export function makeAckToken(secret: string, messageId: string): string {
  return hmacHex(secret, `ack:${messageId}`);
}

export function verifyAckToken(secret: string, messageId: string, token: string | undefined): boolean {
  if (!token) return false;
  return safeEqual(makeAckToken(secret, messageId), token);
}
