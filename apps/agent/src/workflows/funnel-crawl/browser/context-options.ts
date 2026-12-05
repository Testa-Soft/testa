import { type BrowserContextOptions, devices } from 'playwright';

/**
 * Width at/under which a crawl is treated as MOBILE and gets true device
 * emulation. Phones sit at 360–430 CSS px; tablets start ~768; desktop ≥1024.
 * 500 cleanly separates phones from everything else.
 */
export const MOBILE_MAX_WIDTH = 500;

/** Device preset used for mobile emulation. Modern, widely-representative. */
const MOBILE_DEVICE = 'iPhone 13';

/**
 * Build the Playwright `newContext` options for a crawl.
 *
 * The key fix (2026-08): a narrow viewport alone is NOT a mobile crawl — it's
 * a 390px window with a *desktop* user-agent, no touch, DPR 1. Real sites
 * UA-sniff and can serve desktop code at mobile width, producing broken hybrid
 * layouts (blank/lazy bands, over-segmented sections). When the requested
 * width is mobile-sized we now emulate a real device (mobile UA + touch +
 * device-pixel-ratio + isMobile) so the crawl sees the true mobile UI. The
 * requested width/height still win over the preset's default viewport.
 */
export function buildBrowserContextOptions(opts: {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}): BrowserContextOptions {
  const viewport = { width: opts.viewportWidth, height: opts.viewportHeight };
  if (opts.viewportWidth <= MOBILE_MAX_WIDTH) {
    return {
      ...devices[MOBILE_DEVICE],
      viewport, // requested dims win over the preset's fixed viewport
      ignoreHTTPSErrors: true,
    };
  }
  return { viewport, ignoreHTTPSErrors: true };
}

/** True when the given width would be crawled as an emulated mobile device. */
export function isMobileWidth(viewportWidth: number): boolean {
  return viewportWidth <= MOBILE_MAX_WIDTH;
}
