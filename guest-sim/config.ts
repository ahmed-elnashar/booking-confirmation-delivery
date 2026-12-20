import { readNumber, readString, type Env } from '../src/shared/env';
import { readSecrets } from '../src/shared/secrets';

export interface GuestSimConfig {
  port: number;
  serverBaseUrl: string;
  /** Where a browser reaches the server. Only differs from serverBaseUrl inside Docker. */
  serverPublicUrl?: string;
  webhookSecret: string;
}

/** The simulator will not start without it. Same rule as the server, see src/shared/secrets.ts. */
export const GUEST_SIM_SECRETS = ['WEBHOOK_SECRET'] as const;

// Same readers as the server: with one shared env file, a blank or padded WEBHOOK_SECRET must give
// both processes the same key, or every message would be rejected.
export function loadGuestSimConfig(env: Env = process.env): GuestSimConfig {
  const secrets = readSecrets(env, GUEST_SIM_SECRETS);
  return {
    port: readNumber(env, 'GUEST_PORT', 4000, { integer: true }),
    serverBaseUrl: readString(env, 'SERVER_BASE_URL', 'http://localhost:3000'),
    serverPublicUrl: readString(env, 'SERVER_PUBLIC_URL', '') || undefined,
    webhookSecret: secrets.WEBHOOK_SECRET,
  };
}
