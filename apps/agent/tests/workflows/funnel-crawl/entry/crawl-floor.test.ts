/**
 * `crawl()` enforces the minimum-distinct-visitors floor itself: a caller
 * passing a smaller (or non-finite) `minDistinctVisitors` cannot open pages
 * seen by fewer than MIN_DISTINCT_VISITORS_FLOOR visitors.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { crawl } from '../../../../src/workflows/funnel-crawl/entry/crawl.js';
import { MIN_DISTINCT_VISITORS_FLOOR } from '../../../../src/workflows/funnel-crawl/entry/url-eligibility.js';
import { type FixtureSite, removeRun, requireChromium, startFixtureSite } from './fixture-site.js';

const runId = `b2-floor-${process.pid}-${Date.now()}`;
const logger = { info: () => {}, warning: () => {}, error: () => {} };
let site: FixtureSite;
let canLaunch = false;

beforeAll(async () => {
  site = await startFixtureSite((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<html><head><title>f</title></head><body><h1>f</h1><p>text</p></body></html>');
  });
  canLaunch = await requireChromium();
});

afterAll(async () => {
  await site.close();
  await removeRun(runId);
});

function run(visitors: number, minDistinctVisitors: number, id: string) {
  const url = `${site.origin}/floor-${id}`;
  return crawl(
    {
      url: site.origin,
      mode: 'pages',
      pages: [url],
      devices: ['desktop'],
      subject: { kind: 'project', id: 'p' },
    },
    {
      logger,
      runId: `${runId}-${id}`,
      pageEligibility: { distinctVisitors: { [url]: visitors }, minDistinctVisitors },
    },
  );
}

describe('minimum visitor floor inside crawl()', () => {
  it('the floor is 20', () => {
    expect(MIN_DISTINCT_VISITORS_FLOOR).toBe(20);
  });

  it.each([
    ['below the floor with a caller minimum of 1', 5, 1],
    ['below the floor with a caller minimum of 0', 19, 0],
    ['a NaN caller minimum', 5, Number.NaN],
  ])(
    'refuses %s',
    async (_name, visitors, min, ctx) => {
      if (!canLaunch) ctx.skip();
      const snap = await run(visitors, min, `r${visitors}`);
      expect(snap.pages).toEqual([]);
      expect(snap.refused.map((r) => r.reasons)).toEqual([['too_few_visitors']]);
      await removeRun(`${runId}-r${visitors}`);
    },
    120_000,
  );

  it('opens a page at exactly the floor, and a stricter caller minimum still wins', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const ok = await run(MIN_DISTINCT_VISITORS_FLOOR, 1, 'ok');
    expect(ok.pages).toHaveLength(1);
    const strict = await run(30, 50, 'strict');
    expect(strict.pages).toEqual([]);
    expect(strict.refused[0]?.reasons).toEqual(['too_few_visitors']);
    await removeRun(`${runId}-ok`);
    await removeRun(`${runId}-strict`);
  }, 120_000);
});
