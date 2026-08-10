/**
 * Opportunistic promo-overlay capture.
 *
 * Phase 2 addition: when a promo popup (Klaviyo, Privy, OptiMonk,
 * scratch-card, newsletter, etc.) appears, the CRO audit benefits from
 * seeing it as a UX surface — not silently dismissing it. This module
 * detects such overlays and captures them as a page state BEFORE the
 * crawler dismisses them on the next `dismissPopups()` call.
 *
 * What is captured:
 *   - Overlays with non-cookie, non-payment text content.
 *   - One screenshot per unique overlay signature per crawl session.
 *
 * What is NOT captured:
 *   - Cookie / consent / privacy banners (filtered out — handled by
 *     `dismissPopups` as before).
 *   - Payment iframes / payment modals (the existing terminal-detection
 *     logic in heuristic-crawl-loop handles these).
 */
import type { Page } from "playwright";
import type { CrawlSession } from "./crawl-session.js";
import type { ScreenshotStore } from "../storage/screenshot-store.js";
import type { CrawlerLogger } from "../types.js";
import { capturePage } from "./capture-page.js";
import { detectOverlay, type OverlayInfo } from "./detect-overlay.js";

/**
 * Per-crawl bookkeeping. Mutated; lives for the whole crawl.
 *
 * `lastCheckUrl` lets callers skip the (~100-300ms) `detectOverlay`
 * call when nothing has changed since the previous check. Without this,
 * heavy-DOM ecommerce sites like senukai paid the cost on every loop
 * iteration without ever finding a popup — 30-60s wasted per crawl.
 */
export interface PopupCaptureContext {
  readonly capturedSignatures: Set<string>;
  lastCheckUrl: string;
}

export function createPopupCaptureContext(): PopupCaptureContext {
  return { capturedSignatures: new Set(), lastCheckUrl: "" };
}

/** Text patterns that mark an overlay as cookie/privacy — skip capture. */
const COOKIE_OVERLAY_RE =
  /\b(cookie|cookies|consent|gdpr|privacy|slapuk|sutink|priimti|datenschutz|confidentialit|privacidad)\b/i;

/**
 * Text patterns that mark an overlay as a checkout/payment surface — skip
 * capture here because the regular capture pipeline marks these as
 * terminal (see heuristic-crawl-loop's payment-iframe handling).
 */
const PAYMENT_OVERLAY_RE = /\b(cvv|cvc|card\s*number|billing|expiration)\b/i;

/**
 * Strip noise from overlay text to build a stable signature for dedup.
 * Two visits of the same Klaviyo popup should produce the same signature
 * even when small dynamic content (e.g. a countdown timer) differs.
 *
 * Exported for testability; internal to the popup-capture module otherwise.
 */
export function signatureOf(overlay: OverlayInfo): string {
  const text = overlay.text.toLowerCase().replace(/\s+/g, " ").trim();
  // Drop trailing digits / decimals — common in countdown timers.
  const stripped = text.replace(/\d+[\d:.\s]*/g, "");
  return `${overlay.type}::${stripped.slice(0, 120)}`;
}

export interface CapturePromoOverlayOptions {
  readonly page: Page;
  readonly store: ScreenshotStore;
  readonly session: CrawlSession;
  readonly logger: CrawlerLogger;
  readonly config: {
    readonly viewportWidth: number;
    readonly viewportHeight: number;
  };
  readonly ctx: PopupCaptureContext;
}

/**
 * Detect any current overlay and, if it's a promo/lead-capture popup,
 * screenshot it once. Returns true if a new overlay was captured this
 * call. Never throws.
 *
 * Pass `force=true` to bypass the URL-change gate (use at startup or
 * when the caller knows the DOM just changed). Otherwise the function
 * skips work when the URL hasn't changed since the last check — a
 * cheap shortcut that makes heavy-DOM ecommerce sites (senukai) crawl
 * at baseline speed.
 */
export async function maybeCapturePromoOverlay(
  opts: CapturePromoOverlayOptions & { readonly force?: boolean },
): Promise<boolean> {
  const { page, store, session, logger, config, ctx, force } = opts;

  const url = page.url();
  if (!force && ctx.lastCheckUrl === url) return false;
  ctx.lastCheckUrl = url;

  let overlay: OverlayInfo | null = null;
  try {
    overlay = await detectOverlay(page);
  } catch {
    return false;
  }
  if (!overlay) return false;

  // Skip surfaces that other parts of the pipeline already handle.
  if (overlay.type === "payment_iframe") return false;
  // Plain iframes (Vimeo / YouTube / embedded content) are NOT popups —
  // they're page content. detectOverlay returns "iframe" for any large
  // visible iframe; capturing those as promo overlays would burn page
  // slots on every embedded video. Only capture dialog/modal types
  // which are real popup surfaces.
  if (overlay.type === "iframe") return false;
  if (COOKIE_OVERLAY_RE.test(overlay.text)) return false;
  if (PAYMENT_OVERLAY_RE.test(overlay.text)) return false;
  // Empty/near-empty overlays usually mean detectOverlay matched a
  // structural element (e.g. an invisible drawer) — not a real popup.
  if (overlay.text.trim().length < 12) return false;

  const sig = signatureOf(overlay);
  if (ctx.capturedSignatures.has(sig)) return false;
  ctx.capturedSignatures.add(sig);

  if (session.hasReachedPageCap()) return false;

  try {
    const result = await capturePage({
      page,
      store,
      session,
      logger,
      config,
      pageType: "promo_overlay",
      isTerminal: false,
      reasoning: `Promo overlay (${overlay.type}): ${overlay.text.slice(0, 100)}`,
    });
    if (result.captured) {
      logger.info(
        `Captured promo overlay (${overlay.type}): "${overlay.text.slice(0, 60)}..."`,
      );
      return true;
    }
    return false;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warning(`Promo overlay capture failed: ${msg}`);
    return false;
  }
}
