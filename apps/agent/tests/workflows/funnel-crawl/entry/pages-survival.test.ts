/**
 * A pages-mode crawl must never take the process down: requests still in
 * flight when a context closes (a polling page, an image that never answers)
 * must not surface as an unhandled rejection. Runs the crawl in a child
 * process without any unhandledRejection handler, as in production.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { requireChromium } from './fixture-site.js';

/** Takes about 6 s with the 1.5 s fetch timeout; without a working timeout it takes about 47 s and fails. */
const HANG_BOUND_MS = 20_000;
const probe = path.resolve(__dirname, 'fixtures/crash-probe.ts');

describe('pages mode survives requests still in flight at close', () => {
  it('polling fetch() and a hung image do not crash the process', async (ctx) => {
    if (!(await requireChromium())) ctx.skip();
    const run = spawnSync('npx', ['tsx', probe], {
      cwd: path.resolve(__dirname, '../../../..'),
      encoding: 'utf8',
      timeout: 170_000,
      env: { ...process.env, PROBE_FETCH_TIMEOUT_MS: '1500' },
    });
    const out = `${run.stdout}\n${run.stderr}`;
    expect(out).not.toMatch(/TargetClosedError|unhandled/i);
    expect(run.status).toBe(0);
    const line = run.stdout.trim().split('\n').pop() ?? '';
    const parsed = JSON.parse(line) as {
      done?: boolean;
      results?: Record<string, number>;
      outcomes?: Record<
        string,
        { pages: number; failed: number; refused: number; skipped: number; ms: number }
      >;
    };
    expect(parsed.done).toBe(true);
    expect(parsed.results?.['/poll']).toBe(1);
    // The hung image must not hold the crawl: /hang finishes within a bound
    // and reports exactly one outcome (captured, failed, refused or skipped).
    const hang = parsed.outcomes?.['/hang'];
    expect(hang, 'probe reported an outcome for /hang').toBeDefined();
    expect(hang?.ms).toBeLessThan(HANG_BOUND_MS);
    expect(
      (hang?.pages ?? 0) + (hang?.failed ?? 0) + (hang?.refused ?? 0) + (hang?.skipped ?? 0),
    ).toBe(1);
  }, 180_000);
});
