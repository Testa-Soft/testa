/**
 * Only same-site requests are serialised (the clear-cookies/fetch/clear-cookies
 * window must be atomic for them). Third-party requests go straight through,
 * so a page with many third-party assets is not slowed down by the queue.
 */
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type FixtureSite,
  type Handler,
  crawlPages,
  removeRun,
  requireChromium,
  startFixtureSite,
} from './fixture-site.js';

const runId = `b2-third-${process.pid}-${Date.now()}`;
const IMAGES = 100;
const DELAY_MS = 100;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
let site: FixtureSite;
let canLaunch = false;
const imgTimes: number[] = [];

beforeAll(async () => {
  const slowImage: Handler = (_req, res) => {
    imgTimes.push(Date.now());
    setTimeout(() => {
      res.setHeader('content-type', 'image/png');
      res.end(PNG);
    }, DELAY_MS);
  };
  site = await startFixtureSite((req, res, s) => {
    const imgs = Array.from(
      { length: IMAGES },
      (_, i) => `<img width="1" height="1" src="${s.offOrigin}/img/${i}.png">`,
    ).join('');
    res.setHeader('content-type', 'text/html');
    res.end(`<html><head><title>T</title></head><body><h1>T</h1><p>text</p>${imgs}</body></html>`);
  }, slowImage);
  canLaunch = await requireChromium();
});

afterAll(async () => {
  await site.close();
  await removeRun(runId);
});

describe('third-party requests are not serialised', () => {
  it('100 third-party images at 100 ms load in parallel', async (ctx) => {
    if (!canLaunch) ctx.skip();
    // The off-site origin is loopback too; Chromium's local-network-access
    // check would block a browser-direct request from one loopback origin to
    // another (never an issue for real third-party hosts).
    const launchBrowser = () =>
      chromium.launch({
        headless: true,
        args: ['--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessPermissionPrompt'],
      });
    const snap = await crawlPages(
      site.origin,
      ['/page'],
      runId,
      undefined,
      undefined,
      launchBrowser,
    );
    expect(snap.pages).toHaveLength(1);
    expect(imgTimes.length).toBeGreaterThanOrEqual(IMAGES);
    const span = Math.max(...imgTimes) - Math.min(...imgTimes);
    // Serial would be >= IMAGES * DELAY_MS = 10 s between first and last request.
    expect(span).toBeLessThan(5_000);
  }, 120_000);
});
