import { describe, expect, it } from 'vitest';
import { runDemo } from '../../scripts/demo';

// The demo uses real timings (seconds, not milliseconds), so it needs more than the default timeout.
describe('npm run demo', () => {
  it('reaches every expected state and ends with DEMO OK', async () => {
    const lines: string[] = [];
    const ok = await runDemo((line) => lines.push(line));
    const output = lines.join('\n');
    expect(ok, output).toBe(true);
    expect(lines.at(-1)).toBe('DEMO OK');
  }, 60_000);
});
