/**
 * Full jitter backoff (PROTOCOL section 3): a random wait between 0 and
 * min(capMs, baseMs * 2^(attempts - 1)). `attempts` is the number of sends already made.
 */
export function backoffDelay(
  attempts: number,
  baseMs: number,
  capMs: number,
  random: () => number = Math.random,
): number {
  // 2^52 is far above any real cap. Without the clamp a huge `attempts` gives 2^n = Infinity, and
  // with baseMs = 0 that becomes 0 * Infinity = NaN.
  const exponent = Math.min(Math.max(attempts - 1, 0), 52);
  const ceiling = Math.min(capMs, baseMs * 2 ** exponent);
  return Math.floor(random() * ceiling);
}
