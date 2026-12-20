export interface GuestSimConfig {
  port: number;
  serverBaseUrl: string;
  webhookSecret: string;
}

export function loadGuestSimConfig(env = process.env): GuestSimConfig {
  return {
    port: Number(env.GUEST_PORT ?? 4000),
    serverBaseUrl: env.SERVER_BASE_URL ?? 'http://localhost:3000',
    webhookSecret: env.WEBHOOK_SECRET ?? 'dev-webhook-secret',
  };
}
