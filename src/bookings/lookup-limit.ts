/**
 * Counts failed `GET /:code` lookups per key (the caller's IP) in a fixed window that starts at the
 * key's first miss. See PROTOCOL, GET /:code, "Limit on failed lookups".
 */
export interface LookupLimiter {
  /** Whole seconds until the key's window ends if the key is over the limit, else 0. */
  blockedFor(key: string): number;
  recordMiss(key: string): void;
  /** How many keys are stored now. For tests and metrics. */
  size(): number;
}

export interface LookupLimiterOptions {
  /** Misses allowed per window. 0 (or less) turns the limiter off. */
  limit: number;
  windowMs: number;
  now: () => number;
  /** Most keys kept at once, so a scan from many addresses cannot grow memory without end. */
  maxKeys?: number;
}

export const DEFAULT_MAX_KEYS = 10_000;

interface Window {
  startedAt: number;
  misses: number;
}

export function createLookupLimiter({
  limit,
  windowMs,
  now,
  maxKeys = DEFAULT_MAX_KEYS,
}: LookupLimiterOptions): LookupLimiter {
  // A Map keeps insertion order, and a key is (re)inserted only when its window starts. So the first
  // entries are always the oldest windows, and both expiry and eviction can work from the front.
  const windows = new Map<string, Window>();
  const off = limit <= 0;

  function isOver(window: Window, at: number): boolean {
    return at - window.startedAt >= windowMs;
  }

  function dropOverWindows(at: number) {
    for (const [key, window] of windows) {
      // Sorted by start, so the first live window means the rest are live too. That keeps this cheap
      // enough to run on every miss.
      if (!isOver(window, at)) break;
      windows.delete(key);
    }
  }

  function makeRoom() {
    while (windows.size >= maxKeys) {
      const oldest = windows.keys().next();
      if (oldest.done) break;
      windows.delete(oldest.value);
    }
  }

  return {
    blockedFor(key) {
      const window = windows.get(key);
      if (!window) return 0;
      const at = now();
      if (isOver(window, at)) {
        windows.delete(key);
        return 0;
      }
      if (window.misses < limit) return 0;
      // Rounded up, so a client that waits this long is never still blocked.
      return Math.max(1, Math.ceil((window.startedAt + windowMs - at) / 1000));
    },

    recordMiss(key) {
      if (off) return;
      const at = now();
      dropOverWindows(at);
      const window = windows.get(key);
      if (window && !isOver(window, at)) {
        window.misses += 1;
        return;
      }
      // Delete first so a restarted window moves to the end of the order.
      windows.delete(key);
      makeRoom();
      windows.set(key, { startedAt: at, misses: 1 });
    },

    size() {
      return windows.size;
    },
  };
}
