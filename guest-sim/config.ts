import { readNumber, readString, type Env } from '../src/shared/env';

export interface GuestSimConfig {
  port: number;
  serverBaseUrl: string;
  /** Where a browser reaches the server. Only differs from serverBaseUrl inside Docker. */
  serverPublicUrl?: string;
  webhookSecret: string;
}

// Same readers as the server: with one shared env file, a blank or padded WEBHOOK_SECRET must give
// both processes the same key, or every message would be rejected.
export function loadGuestSimConfig(env: Env = process.env): GuestSimConfig {
  return {
    port: readNumber(env, 'GUEST_PORT', 4000, { integer: true }),
    serverBaseUrl: readString(env, 'SERVER_BASE_URL', 'http://localhost:3000'),
    serverPublicUrl: readString(env, 'SERVER_PUBLIC_URL', '') || undefined,
    webhookSecret: readString(env, 'WEBHOOK_SECRET', 'dev-webhook-secret'),
  };
}
