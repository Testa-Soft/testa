/** The post-deploy `testa check-browser` self-test. */
import { chromium } from 'playwright';
import { beforeAll, describe, expect, it } from 'vitest';
import { runBrowserSelfTest } from '../../../../src/workflows/funnel-crawl/entry/browser-self-test.js';
import { requireChromium } from './fixture-site.js';

let canLaunch = false;
beforeAll(async () => {
  canLaunch = await requireChromium();
});

describe('runBrowserSelfTest', () => {
  it('passes with the production launcher', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const result = await runBrowserSelfTest();
    expect(result.detail).toContain('cookies refused');
    expect(result.ok).toBe(true);
  }, 60_000);

  it('fails when the launch fails', async () => {
    const result = await runBrowserSelfTest(() => Promise.reject(new Error('no chromium')));
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('no chromium');
  });

  it('fails when the browser would accept cookies (a plain launch)', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const result = await runBrowserSelfTest(() => chromium.launch({ headless: true }));
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('accepts cookies');
  }, 60_000);
});
