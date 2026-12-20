// `npm run reconcile -- [file]`: checks that a store file adds up. Exit 0 when it does, 1 when it
// has problems, 2 when the file cannot be read at all.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcile, type ReconcileCounts, type ReconcileResult, type ReconcileSnapshot } from '../src/reconcile';
import { readString, type Env } from '../src/shared/env';

/** The file could not be read or is not a store file. The message never quotes the file's content. */
export class StoreFileError extends Error {}

/** Reads and checks the shape of a version 1 store file. */
export async function readStoreFile(file: string): Promise<ReconcileSnapshot> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new StoreFileError(code === 'ENOENT' ? `${file} does not exist` : `cannot read ${file} (${code ?? 'error'})`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // Not the parser's message: it quotes part of the file, and the file holds confirmation codes.
    throw new StoreFileError(`${file} is not valid JSON`);
  }
  const snapshot = data as { version?: unknown; bookings?: unknown; deliveries?: unknown } | null;
  if (snapshot?.version !== 1 || !Array.isArray(snapshot.bookings) || !Array.isArray(snapshot.deliveries)) {
    throw new StoreFileError(`${file} is not a version 1 store file`);
  }
  return { bookings: snapshot.bookings, deliveries: snapshot.deliveries } as ReconcileSnapshot;
}

export function formatCounts(counts: ReconcileCounts): string {
  return Object.entries(counts)
    .map(([name, value]) => `${name} ${value}`)
    .join(', ');
}

/** The counts on one line, then one line per problem. */
export function formatResult(result: ReconcileResult): string[] {
  return [formatCounts(result.counts), ...result.problems.map((p) => `PROBLEM ${p.kind} ${p.id}: ${p.detail}`)];
}

/** Returns the exit code. `print` is swappable so a test can collect the lines. */
export async function runReconcile(
  args: string[],
  env: Env = process.env,
  print: (line: string) => void = console.log,
): Promise<number> {
  const file = args[0] ?? readString(env, 'DATA_FILE', './data/store.json');
  let snapshot: ReconcileSnapshot;
  try {
    snapshot = await readStoreFile(file);
  } catch (err) {
    if (!(err instanceof StoreFileError)) throw err;
    print(`RECONCILE ERROR: ${err.message}`);
    return 2;
  }
  const result = reconcile(snapshot);
  print(`store file ${file}`);
  for (const line of formatResult(result)) print(line);
  print(result.ok ? 'RECONCILE OK' : `RECONCILE FAILED: ${result.problems.length} problems`);
  return result.ok ? 0 : 1;
}

// Only run when started as a script, so a test can import the helpers without starting it.
const startedAsScript =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (startedAsScript) {
  process.exitCode = await runReconcile(process.argv.slice(2));
}
