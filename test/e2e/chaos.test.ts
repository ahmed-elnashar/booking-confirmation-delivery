import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runChaos } from '../../scripts/chaos';
import { readStoreFile, runReconcile } from '../../scripts/reconcile';

// Real servers, real sockets, real file writes, real time: small numbers keep it under a minute.

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('npm run chaos', () => {
  it('delivers everything once, reconciles, and never prints a confirmation code', async () => {
    // Our own folder, so the store file is still there afterwards to read the codes from.
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'bcd-chaos-test-'));
    dirs.push(dataDir);
    const lines: string[] = [];

    const report = await runChaos({ bookings: 30, guests: 4, seconds: 3, seed: 7, baseline: 10, dataDir }, (line) =>
      lines.push(line),
    );

    const output = lines.join('\n');
    expect(report.ok, output).toBe(true);
    expect(lines.at(-1)).toBe('CHAOS OK');
    expect(report.baseline?.deliveryRatePercent).toBe(100);
    expect(report.chaos?.deliveryRatePercent).toBe(100);
    expect(report.baseline?.bookings).toBe(10);
    expect(report.chaos?.bookings).toBe(30);
    expect(report.reconcile?.ok).toBe(true);
    expect(report.reconcile?.counts.delivered).toBe(40);

    const file = path.join(dataDir, 'store.json');
    const snapshot = await readStoreFile(file);
    const codes = snapshot.bookings.map((b) => b.confirmationCode);
    expect(codes).toHaveLength(40);
    for (const code of codes) expect(output).not.toContain(code);

    // The same file passes the standalone check too.
    const reconcileLines: string[] = [];
    expect(await runReconcile([file], {}, (line) => reconcileLines.push(line))).toBe(0);
    expect(reconcileLines.at(-1)).toBe('RECONCILE OK');
  }, 90_000);
});
