/// <reference lib="dom" />
import type { Page } from "playwright";

/**
 * Stage 1 of `settlePage`: a tolerant "the page has stopped loading" wait.
 *
 * Playwright's built-in `networkidle` requires **zero** in-flight requests for
 * 500ms. Real marketing/booking sites keep a long-poll, analytics socket, or
 * heartbeat permanently open, so `networkidle` never fires and the crawler
 * iterates on a still-loading page (flights.ratepunk.com — the spinner case).
 *
 * Instead we:
 *   1. count in-flight requests ourselves (listeners attached/detached per
 *      call — no shared mutable state), and
 *   2. require the count to drop to ≤ `idleTolerance` AND the page to report
 *      "not busy" (no `aria-busy`, no visible spinner) for a stable window,
 *   3. all under a hard `capMs` ceiling so SSE/websockets/a stuck loader can
 *      never block the crawl.
 *
 * This distinguishes "loading" from "stuck" *before* the loop's stuck/iteration
 * counters run.
 */
export interface NetworkSettleOptions {
  /** Max in-flight requests still allowed at "idle". Default 2. */
  readonly idleTolerance?: number;
  /** How long the idle condition must hold continuously (ms). Default 500. */
  readonly idleMs?: number;
  /** Hard ceiling — return "capped" once exceeded. Default 8000. */
  readonly capMs?: number;
  /** Poll interval while waiting (ms). Default 100. */
  readonly pollMs?: number;
}

export type NetworkSettleResult = "idle" | "capped";

/**
 * Pure predicate mirroring the in-`evaluate` busy check, so it can be
 * unit-tested in jsdom (invariant #9). A page is "busy" when it advertises
 * a loading state via ARIA or shows a visible spinner/progress element.
 */
export interface BusyProbe {
  readonly bodyAriaBusy: boolean;
  readonly hasVisibleSpinner: boolean;
  readonly hasProgressbar: boolean;
}

export function isPageBusyData(probe: BusyProbe): boolean {
  return probe.bodyAriaBusy || probe.hasVisibleSpinner || probe.hasProgressbar;
}

/**
 * Read the busy probe from the live page. Never throws — a transient
 * navigation that nulls `document.body` degrades to "not busy".
 */
async function readBusyProbe(page: Page): Promise<boolean> {
  const probe = await page
    .evaluate(() => {
      const body = document.body;
      const bodyAriaBusy =
        !!body && body.getAttribute("aria-busy") === "true";

      const visible = (el: Element): boolean => {
        const style = window.getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.opacity === "0"
        ) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      // A *visible* spinner/loader element. Class-name based detection is
      // language-agnostic and framework-agnostic.
      const spinnerEls = document.querySelectorAll(
        '[class*="spinner"],[class*="loader"],[class*="loading"]',
      );
      let hasVisibleSpinner = false;
      for (const el of spinnerEls) {
        if (visible(el)) {
          hasVisibleSpinner = true;
          break;
        }
      }

      let hasProgressbar = false;
      const bars = document.querySelectorAll(
        '[role="progressbar"],[aria-busy="true"]',
      );
      for (const el of bars) {
        if (visible(el)) {
          hasProgressbar = true;
          break;
        }
      }

      return { bodyAriaBusy, hasVisibleSpinner, hasProgressbar };
    })
    .catch(() => null);

  if (!probe) return false; // navigation in progress / detached — treat as not busy
  return isPageBusyData(probe);
}

export async function waitForNetworkSettle(
  page: Page,
  opts: NetworkSettleOptions = {},
): Promise<NetworkSettleResult> {
  const idleTolerance = opts.idleTolerance ?? 2;
  const idleMs = opts.idleMs ?? 500;
  const capMs = opts.capMs ?? 8000;
  const pollMs = opts.pollMs ?? 100;

  let inflight = 0;
  const onRequest = (): void => {
    inflight += 1;
  };
  const onSettled = (): void => {
    inflight = Math.max(0, inflight - 1);
  };

  page.on("request", onRequest);
  page.on("requestfinished", onSettled);
  page.on("requestfailed", onSettled);

  const start = Date.now();
  let idleSince: number | null = null;
  try {
    while (Date.now() - start < capMs) {
      const busy = await readBusyProbe(page);
      const networkQuiet = inflight <= idleTolerance;

      if (networkQuiet && !busy) {
        if (idleSince === null) idleSince = Date.now();
        if (Date.now() - idleSince >= idleMs) return "idle";
      } else {
        idleSince = null;
      }

      await page.waitForTimeout(pollMs).catch(() => {});
    }
    return "capped";
  } finally {
    page.off("request", onRequest);
    page.off("requestfinished", onSettled);
    page.off("requestfailed", onSettled);
  }
}
