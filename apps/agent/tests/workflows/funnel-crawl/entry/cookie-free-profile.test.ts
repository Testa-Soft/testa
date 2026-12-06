/**
 * Temp profile hygiene of the cookie-free launcher: removed when the browser
 * closes, stale ones swept at the next launch, no idle default page.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  PROFILE_DIR_PREFIX,
  launchCookieFreeBrowser,
  sweepStaleProfiles,
} from '../../../../src/workflows/funnel-crawl/entry/cookie-free-browser.js';
import { requireChromium } from './fixture-site.js';

const HOUR = 60 * 60 * 1000;
const root = mkdtempSync(path.join(tmpdir(), 'profile-test-root-'));
let canLaunch = false;

const profiles = () => readdirSync(root).filter((n) => n.startsWith(PROFILE_DIR_PREFIX));

function dirAged(name: string, ageMs: number): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  const when = new Date(Date.now() - ageMs);
  utimesSync(dir, when, when);
  return dir;
}

beforeAll(async () => {
  canLaunch = await requireChromium();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('sweepStaleProfiles', () => {
  it('removes crawl profiles older than the limit, keeps fresh ones and other dirs', () => {
    const stale = dirAged(`${PROFILE_DIR_PREFIX}stale`, 2 * HOUR);
    const fresh = dirAged(`${PROFILE_DIR_PREFIX}fresh`, 5 * 60 * 1000);
    const other = dirAged('somebody-elses-old-dir', 5 * HOUR);
    const removed = sweepStaleProfiles(root, HOUR);
    expect(removed).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
    rmSync(fresh, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  });

  it('does not throw when the root does not exist', () => {
    expect(sweepStaleProfiles(path.join(root, 'missing'), HOUR)).toBe(0);
  });
});

describe('launchCookieFreeBrowser profile lifecycle', () => {
  it('sweeps stale profiles at launch, removes its own on close, leaves no idle page', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const stale = dirAged(`${PROFILE_DIR_PREFIX}old-run`, 3 * HOUR);
    const browser = await launchCookieFreeBrowser([], { profileRoot: root });
    expect(existsSync(stale)).toBe(false);
    expect(profiles()).toHaveLength(1);
    const defaults = browser.contexts().flatMap((c) => c.pages());
    expect(defaults).toHaveLength(0);
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto('about:blank');
    await context.close();
    await browser.close();
    // 'disconnected' can land a tick after close() resolves on a loaded machine.
    await vi.waitFor(() => expect(profiles()).toEqual([]), { timeout: 5_000 });
  }, 120_000);
});
