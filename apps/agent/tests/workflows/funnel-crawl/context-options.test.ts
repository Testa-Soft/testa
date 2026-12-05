import { describe, expect, it } from 'vitest';
import {
  MOBILE_MAX_WIDTH,
  buildBrowserContextOptions,
  isMobileWidth,
} from '../../../src/workflows/funnel-crawl/browser/context-options.js';

describe('buildBrowserContextOptions', () => {
  it('emulates a real mobile device for mobile-width crawls', () => {
    const o = buildBrowserContextOptions({ viewportWidth: 390, viewportHeight: 844 });
    expect(o.isMobile).toBe(true);
    expect(o.hasTouch).toBe(true);
    expect(String(o.userAgent)).toMatch(/mobile|iphone/i);
    // requested dims win over the preset's fixed viewport
    expect(o.viewport).toEqual({ width: 390, height: 844 });
    expect(o.ignoreHTTPSErrors).toBe(true);
  });

  it('uses a plain desktop context (no UA/touch spoof) for wide crawls', () => {
    const o = buildBrowserContextOptions({ viewportWidth: 1440, viewportHeight: 1080 });
    expect(o.isMobile).toBeUndefined();
    expect(o.hasTouch).toBeUndefined();
    expect(o.userAgent).toBeUndefined();
    expect(o.viewport).toEqual({ width: 1440, height: 1080 });
    expect(o.ignoreHTTPSErrors).toBe(true);
  });

  it('treats the threshold as the mobile boundary', () => {
    expect(isMobileWidth(MOBILE_MAX_WIDTH)).toBe(true);
    expect(isMobileWidth(MOBILE_MAX_WIDTH + 1)).toBe(false);
    expect(
      buildBrowserContextOptions({ viewportWidth: 768, viewportHeight: 1024 }).isMobile,
    ).toBeUndefined();
  });
});
