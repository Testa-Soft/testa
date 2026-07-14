/// <reference lib="dom" />
import type { Page } from "playwright";
import type { CrawlerLogger } from "../types.js";
import { preparePageForCrawling } from "../crawler/actions.js";
import { dismissPopups } from "./page-utils.js";
import {
  waitForNetworkSettle,
  type NetworkSettleResult,
  type NetworkSettleOptions,
} from "./network-settle.js";
import {
  resolveOverlays,
  type OverlayResolution,
} from "./overlay-monitor.js";

/**
 * The one generic post-navigation / post-action primitive. Runs the three
 * settle stages in order:
 *
 *   1. tolerant network-idle wait (loaders / spinners)        — Stage 1
 *   2. neuter target=_blank / window.open                     — (existing prep)
 *   3. resolve the centre overlay: dismiss consent/promo,     — Stage 2
 *      return any conversion overlay to the caller
 *
 * Terminal sensing (Stage 3) is a passive listener (`attachPspSensor`), not a
 * call here — see psp-sensor.ts.
 *
 * Never throws — each stage is independently wrapped.
 */
export interface SettlePageOptions {
  readonly logger?: CrawlerLogger;
  /** Network-settle tuning (idleTolerance, capMs, …). */
  readonly network?: NetworkSettleOptions;
  /** When false, overlays are probed/reported but never dismissed. Default true. */
  readonly dismissNoise?: boolean;
  /**
   * Wait for at least one visible interactive element after the network
   * settles (catches SPA swaps where the DOM is briefly empty). Default true.
   */
  readonly waitForContent?: boolean;
}

export interface SettleResult {
  readonly network: NetworkSettleResult;
  readonly overlay: OverlayResolution;
}

export async function settlePage(
  page: Page,
  opts: SettlePageOptions = {},
): Promise<SettleResult> {
  const dismissNoise = opts.dismissNoise ?? true;
  const waitForContent = opts.waitForContent ?? true;

  // ── Stage 1: tolerant network settle ──
  const network = await waitForNetworkSettle(page, opts.network);

  if (waitForContent) {
    await page
      .waitForSelector(
        'button:visible, a:visible, input:visible, [role="button"]:visible',
        { timeout: 2000 },
      )
      .catch(() => {});
  }

  // ── Stage 2a: neuter new-tab / popup navigation (existing prep) ──
  await preparePageForCrawling(page);

  // ── Stage 2b: cookie/consent sweep ──
  // The battle-tested multilingual cookie-SDK sweep runs unconditionally (as it
  // did pre-refactor). It is deliberately scoped to cookie/consent text + SDK
  // containers, so it never touches conversion modals — including off-centre
  // bottom cookie bars the centre hit-test below would miss.
  if (dismissNoise) {
    await dismissPopups(page);
  }

  // ── Stage 2c: resolve the centre blocking overlay (promo) ──
  // Conversion overlays (cart drawer, checkout modal, PSP iframe) are left
  // intact and returned to the caller; only non-conversion promo modals are
  // dismissed here.
  const overlay = await resolveOverlays(page, opts.logger, dismissNoise);

  return { network, overlay };
}
