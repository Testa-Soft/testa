/// <reference lib="dom" />
import type { Page } from "playwright";
import type { CrawlerLogger } from "../types.js";

/**
 * Stage 2 of `settlePage`: detect and resolve the topmost blocking overlay.
 *
 * Overlays can appear at ANY time — on load, or via delayed 5/10/15s newsletter
 * modals, discount popups, and exit-intent triggers. We hit-test the centre of
 * the viewport to find the topmost overlay actually covering the page, then
 * classify it by its **contents** (infrastructure-level, language-agnostic):
 *
 *   - `conversion` — contains a PSP iframe or a purchase/checkout control.
 *     This IS the funnel: never dismissed, returned to the crawl loop.
 *   - `consent`    — cookie/consent/privacy text. Dismissed (noise).
 *   - `promo`      — any other blocking overlay (newsletter, discount,
 *     exit-intent). Dismissed to unblock the conversion path.
 *   - `null`       — viewport centre is page content; no blocking overlay.
 *
 * A background `addLocatorHandler` monitor (registerOverlayMonitor) auto-runs
 * this resolution whenever a dialog becomes visible, so a modal that pops mid-
 * action can't permanently block a click.
 */

export type OverlayClass = "conversion" | "consent" | "promo";

/**
 * Raw signals extracted from the centre overlay in-browser. Booleans only, so
 * the classifier below is a pure function unit-tested in jsdom (invariant #9).
 */
export interface OverlayProbe {
  readonly text: string;
  readonly hasPaymentIframe: boolean;
  readonly hasPurchaseControl: boolean;
  readonly hasConsentText: boolean;
}

/**
 * Pure classifier. Purchase signal wins (it's the funnel), then consent, else
 * the residual blocking overlay is promo. Exported for testing.
 */
export function classifyOverlayData(probe: OverlayProbe): OverlayClass {
  if (probe.hasPaymentIframe || probe.hasPurchaseControl) return "conversion";
  if (probe.hasConsentText) return "consent";
  return "promo";
}

export interface OverlayResolution {
  /** Classification of the centre overlay, or null when none is blocking. */
  readonly classification: OverlayClass | null;
  /** True when a consent/promo overlay was dismissed this call. */
  readonly dismissed: boolean;
  /** Overlay text (truncated) — populated for conversion/logging. */
  readonly text: string;
}

const EMPTY_RESOLUTION: OverlayResolution = {
  classification: null,
  dismissed: false,
  text: "",
};

/**
 * Probe + (optionally) dismiss a blocking overlay, all in one `page.evaluate`
 * so the candidate scan, classification, and dismissal see a consistent DOM.
 *
 * Conversion-awareness is the load-bearing part: a Shopify/Woo **cart drawer**
 * (which opens after add-to-cart and carries the localized checkout control)
 * must NEVER be dismissed, even though its button text is non-English. So
 * conversion is detected STRUCTURALLY across ALL visible overlay candidates —
 * `/cart`/`/checkout` hrefs, `name=checkout|add` controls, cart/checkout form
 * actions, card-number inputs, or a PSP iframe — not by button text. A side
 * drawer doesn't sit at viewport centre, so we scan candidates, not just the
 * centre hit-test. If any candidate is a conversion surface, nothing is
 * dismissed.
 *
 * The classification logic is mirrored from `classifyOverlayData` (the pure
 * version is the tested spec — invariant #9).
 *
 * Never throws — a transient navigation that nulls the DOM degrades to "no
 * overlay".
 */
export async function resolveOverlays(
  page: Page,
  logger?: CrawlerLogger,
  dismissNoise = true,
): Promise<OverlayResolution> {
  const result = await page
    .evaluate((doDismiss: boolean) => {
      const COOKIE_RE =
        /cookie|consent|privacy|gdpr|slapuk|sutink|priim|b[uū]tin|neb[uū]tin|essential|akzeptier|accepter|aceptar|accetta|necessary|preferences|reject\s*all|accept\s*all|manage\s*cookies/i;
      // English purchase text is a BONUS signal only; the decisive signals are
      // structural/href-based (language-agnostic).
      const PURCHASE_TEXT_RE =
        /\b(checkout|check\s*out|pay\b|pay\s*now|place\s*order|complete\s*(order|purchase)|add\s*to\s*(cart|bag|basket))\b/i;
      const PURCHASE_STRUCT_SEL =
        'a[href*="/checkout"],a[href*="/cart"],a[href*="/checkouts"],button[name="checkout"],[name="checkout"],button[name="add"],[name="add"],form[action*="/cart"],form[action*="/checkout"],input[autocomplete="cc-number"],input[name*="card" i],input[name*="cardnumber" i]';
      const PSP_IFRAME_RE =
        /stripe|adyen|paypal|braintree|klarna|mollie|checkout\.com|razorpay|squareup|primer|shopifycs|pay\.google|payments\.amazon/i;

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const cx = Math.floor(vw / 2);
      const cy = Math.floor(vh / 2);

      const isVisible = (el: Element): boolean => {
        const s = window.getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      // A "candidate" overlay: floating, and either an explicit dialog/modal or
      // large enough to be a blocking surface (modal or side drawer). A sticky
      // header/footer bar is too short to qualify, so its cart link can't make
      // every page look like a conversion overlay.
      const isCandidate = (el: Element): boolean => {
        if (!isVisible(el)) return false;
        const s = window.getComputedStyle(el);
        const floating =
          s.position === "fixed" || s.position === "absolute" || s.position === "sticky";
        if (!floating) return false;
        const z = parseInt(s.zIndex || "0", 10) || 0;
        const r = el.getBoundingClientRect();
        const isDialog =
          el.getAttribute("role") === "dialog" ||
          el.getAttribute("aria-modal") === "true" ||
          el.tagName === "DIALOG";
        const bigCover = r.height >= vh * 0.4 && r.width >= vw * 0.3;
        return isDialog || (z >= 10 && bigCover);
      };

      const hasConversion = (o: Element): boolean =>
        PURCHASE_TEXT_RE.test((o as HTMLElement).innerText || "") ||
        !!o.querySelector(PURCHASE_STRUCT_SEL) ||
        Array.from(o.querySelectorAll("iframe")).some((f) =>
          PSP_IFRAME_RE.test((f as HTMLIFrameElement).src || ""),
        );

      const candidates = Array.from(
        document.querySelectorAll(
          'div,section,aside,dialog,[role="dialog"],[aria-modal="true"]',
        ),
      ).filter(isCandidate);

      // Conversion wins globally: if ANY visible overlay candidate carries a
      // purchase/checkout/PSP surface, dismiss nothing (it's the funnel).
      const conversionEl = candidates.find(hasConversion);
      if (conversionEl) {
        return {
          classification: "conversion" as string | null,
          dismissed: false,
          text: ((conversionEl as HTMLElement).innerText || "").slice(0, 300),
        };
      }

      // Otherwise find the overlay actually blocking the viewport centre.
      const findCentreBlocking = (): Element | null => {
        const start = document.elementFromPoint(cx, cy);
        let node: Element | null = start;
        while (node && node !== document.body && node !== document.documentElement) {
          if (candidates.indexOf(node) !== -1) return node;
          node = node.parentElement;
        }
        // Fallback: nearest floating, centre-covering ancestor (a bare backdrop).
        node = start;
        while (node && node !== document.body && node !== document.documentElement) {
          const s = window.getComputedStyle(node);
          const r = node.getBoundingClientRect();
          const floating = s.position === "fixed" || s.position === "absolute";
          const z = parseInt(s.zIndex || "0", 10) || 0;
          if (floating && z >= 10 && r.width >= vw * 0.5 && r.height >= vh * 0.4) {
            return node;
          }
          node = node.parentElement;
        }
        return null;
      };

      const overlay = findCentreBlocking();
      if (!overlay) {
        return { classification: null as string | null, dismissed: false, text: "" };
      }

      const text = ((overlay as HTMLElement).innerText || "").slice(0, 300);
      // Non-conversion blocking overlay: consent (cookie text) or residual promo.
      const classification = COOKIE_RE.test(text) ? "consent" : "promo";

      let dismissed = false;
      if (doDismiss) {
        const closeBtn = overlay.querySelector(
          '[aria-label*="close" i],[aria-label*="dismiss" i],[class*="close" i] button,button[class*="close" i],[data-dismiss]',
        ) as HTMLElement | null;
        if (closeBtn) closeBtn.click();
        if (document.body.contains(overlay) && isVisible(overlay)) {
          (overlay as HTMLElement).remove();
        }
        // Restore page scrolling (modals commonly lock body/html overflow).
        for (const el of [document.body, document.documentElement]) {
          if (el && el.style.overflow === "hidden") el.style.overflow = "";
        }
        dismissed = true;
      }

      return { classification, dismissed, text };
    }, dismissNoise)
    .catch(() => null);

  if (!result) return EMPTY_RESOLUTION;

  const classification = result.classification as OverlayClass | null;
  if (classification && logger) {
    if (classification === "conversion") {
      logger.info(`    overlay: conversion overlay present — leaving for capture`);
    } else if (result.dismissed) {
      logger.info(`    overlay: dismissed ${classification} overlay`);
    }
  }

  return {
    classification,
    dismissed: result.dismissed,
    text: result.text,
  };
}

/**
 * Register a background overlay monitor using Playwright's `addLocatorHandler`.
 * Whenever a dialog/modal becomes visible (including delayed newsletter/exit-
 * intent popups), Playwright runs the handler before its next action — we
 * resolve the overlay (auto-dismiss consent/promo, leave conversion). Registered
 * once per crawl. `noWaitAfter` lets the handler legitimately leave a
 * conversion overlay on screen.
 *
 * Never throws — registration failure degrades to "no background monitor"; the
 * explicit `settlePage` resolve still runs after every navigation/action.
 */
export async function registerOverlayMonitor(
  page: Page,
  logger?: CrawlerLogger,
): Promise<void> {
  try {
    await page.addLocatorHandler(
      page
        .locator('dialog[open], [role="dialog"], [aria-modal="true"]')
        .first(),
      async () => {
        await resolveOverlays(page, logger, true);
      },
      { noWaitAfter: true },
    );
  } catch (err) {
    logger?.warning(
      `overlay monitor registration failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
