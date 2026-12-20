// Secrets fail closed, for the server and the guest simulator alike. The repo is public, so a
// default secret in the code protects nothing: anyone could sign a message or forge an ack with it.
// A process starts only with real values, or with DEV_SECRETS=1 for a local demo.

import { randomBytes } from 'node:crypto';
import { readString, type Env } from './env';

/** Known values, used only with DEV_SECRETS=1. Refused without it. */
export const DEMO_SECRETS = {
  WEBHOOK_SECRET: 'dev-webhook-secret',
  ACK_SECRET: 'dev-ack-secret',
  OPS_TOKEN: 'dev-ops-token',
} as const;

export type SecretName = keyof typeof DEMO_SECRETS;

const DEMO_VALUES = new Set<string>(Object.values(DEMO_SECRETS));

export function devSecretsOn(env: Env): boolean {
  return readString(env, 'DEV_SECRETS', '') === '1';
}

/** The names among `names` that are not set, so DEV_SECRETS=1 fills them with the demo value. */
export function demoSecretsUsed(env: Env, names: readonly SecretName[]): SecretName[] {
  if (!devSecretsOn(env)) return [];
  return names.filter((name) => readString(env, name, '') === '');
}

/**
 * Reads the secrets or throws one error that names every missing or refused variable. The message
 * never holds a value.
 */
export function readSecrets<N extends SecretName>(env: Env, names: readonly N[]): Record<N, string> {
  const dev = devSecretsOn(env);
  const values = {} as Record<N, string>;
  const missing: N[] = [];
  const refused: N[] = [];
  for (const name of names) {
    const value = readString(env, name, '');
    if (value === '' && dev) values[name] = DEMO_SECRETS[name];
    else if (value === '') missing.push(name);
    else if (DEMO_VALUES.has(value) && !dev) refused.push(name);
    else values[name] = value;
  }
  if (missing.length > 0 || refused.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`Missing secrets: ${missing.join(', ')}.`);
    if (refused.length > 0) parts.push(`Known demo values are refused for: ${refused.join(', ')}.`);
    parts.push('Set them, or set DEV_SECRETS=1 to run a local demo with known secrets.');
    throw new Error(parts.join(' '));
  }
  return values;
}

/**
 * Fresh random secrets for one run of the demo, the chaos run or the e2e stack, as an env object
 * for loadConfig. The server and the simulator they start share them; nothing else knows them.
 */
export function randomSecretsEnv(): Record<SecretName, string> {
  const random = () => randomBytes(32).toString('hex');
  return { WEBHOOK_SECRET: random(), ACK_SECRET: random(), OPS_TOKEN: random() };
}
