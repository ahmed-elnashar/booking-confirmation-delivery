// Env readers shared by the server and the guest simulator, so both treat a value the same way.

export type Env = NodeJS.ProcessEnv;

// An empty value counts as unset, so `PORT=` does not silently become port 0.
export function readString(env: Env, name: string, fallback: string): string {
  const raw = env[name]?.trim();
  return raw ? raw : fallback;
}

export function readNumber(
  env: Env,
  name: string,
  fallback: number,
  options: { integer?: boolean; min?: number } = {},
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  const min = options.min ?? 0;
  if (!Number.isFinite(value) || value < min || (options.integer && !Number.isInteger(value))) {
    const kind = options.integer ? 'an integer' : 'a number';
    throw new Error(`${name} must be ${kind} >= ${min}, got "${raw}"`);
  }
  return value;
}
