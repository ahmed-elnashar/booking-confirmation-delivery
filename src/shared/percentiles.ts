// Used by both `/metrics` and the chaos script, so the two report the same numbers.

/**
 * Nearest-rank percentile: the value at rank ceil(p / 100 * n) of the list. It is always a real
 * value from the list, never an average of two. The caller sorts the list (ascending) and makes
 * sure it is not empty.
 */
export function nearestRank(sorted: number[], p: number): number {
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1]!;
}
