/**
 * A pages-mode crawl must never take the process down: requests still in
 * flight when a context closes (a polling page, an image that never answers)
 * must not surface as an unhandled rejection. Runs the crawl in a child
 * process without any unhandledRejection handler, as in production.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canLaunchChromium } from './fixture-site.js';

const probe = path.resolve(__dirname, 'fixtures/crash-probe.ts');

describe('pages mode survives requests still in flight at close', () => {
  it('polling fetch() and a hung image do not crash the process', async (ctx) => {
    if (!(await canLaunchChromium())) ctx.skip();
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
    const parsed = JSON.parse(line) as { done?: boolean; results?: Record<string, number> };
    expect(parsed.done).toBe(true);
    expect(parsed.results?.['/poll']).toBe(1);
  }, 180_000);
});
