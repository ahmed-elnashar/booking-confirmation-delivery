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
export function makeAckToken(secret: string, messageId: string, attempt?: number): string {
  if (attempt === undefined) return hmacHex(secret, `ack:${messageId}`);
  return `${attempt}.${hmacHex(secret, `ack:${messageId}:${attempt}`)}`;
}

export function ackTokenAttempt(secret: string, messageId: string, token: string | undefined): number | null {
  if (!token) return null;
  const oldToken = makeAckToken(secret, messageId);
  if (safeEqual(oldToken, token)) return 0;
  const match = /^(0|[1-9]\d*)\.([0-9a-f]{64})$/.exec(token);
  if (!match) return null;
  const attempt = Number(match[1]);
  if (!Number.isSafeInteger(attempt) || attempt < 1) return null;
  return safeEqual(makeAckToken(secret, messageId, attempt), token) ? attempt : null;
}

export function verifyAckToken(secret: string, messageId: string, token: string | undefined): boolean {
  return ackTokenAttempt(secret, messageId, token) !== null;
}
