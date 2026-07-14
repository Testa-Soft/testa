import type { Page, Request, Frame } from "playwright";
import type { CrawlerLogger } from "../types.js";

/**
 * Payment Service Provider host suffixes. These are payment **platforms**, not
 * sites — matching them is infrastructure-level, not per-domain (the explicit
 * design rule). A request to one of these hosts as a payment *surface* (iframe
 * / payment API) means a real payment form has loaded on the page.
 *
 * Kept to hosts that host the actual card-entry surface or the payment API, so
 * the discriminator below (`isPaymentResourceType`) can separate them from the
 * analytics/fraud beacons the same vendors sprinkle on every page.
 */
export const PSP_HOST_SUFFIXES: readonly string[] = [
  // Stripe (incl. Shopify Payments / many platforms under the hood)
  "js.stripe.com",
  "checkout.stripe.com",
  "api.stripe.com",
  // Shopify card vault iframe
  "shopifycs.com",
  // PayPal / Venmo
  "paypal.com",
  "paypalobjects.com",
  // Braintree (PayPal-owned)
  "braintreegateway.com",
  "braintree-api.com",
  // Adyen
  "adyen.com",
  // Klarna
  "klarna.com",
  "klarnacdn.net",
  // Mollie
  "mollie.com",
  // Checkout.com
  "checkout.com",
  // Razorpay
  "razorpay.com",
  // Square
  "squareup.com",
  // Primer (orchestrator — perfectbody.me)
  "primer.io",
  // Wallets
  "pay.google.com",
  "payments.amazon.com",
];

/**
 * Resource types that represent a payment *surface* (the card form iframe or a
 * payment API call) rather than a passive SDK/beacon load. Excludes `script`,
 * `image`, `font`, `stylesheet`, `ping`, etc., which is what keeps a landing
 * page's `js.stripe.com/v3` fraud-telemetry load from false-positiving.
 */
const PAYMENT_RESOURCE_TYPES: ReadonlySet<string> = new Set([
  "sub_frame",
  "document",
  "xhr",
  "fetch",
]);

/** Extract a lowercased hostname from a URL string, or null if unparseable. */
function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Pure: does this host belong to a known PSP? Suffix match on the registrable
 * host (so `checkout.shopifycs.com` and `shopifycs.com` both hit). Exported for
 * unit testing (invariant #9).
 */
export function isPspHost(host: string): boolean {
  const h = host.toLowerCase();
  return PSP_HOST_SUFFIXES.some(
    (suffix) => h === suffix || h.endsWith(`.${suffix}`),
  );
}

/**
 * Pure: does this (url, resourceType) pair count as PSP **payment-surface**
 * evidence? Returns the matched host on a hit, else null. Exported for testing.
 */
export function pspEvidenceFor(
  url: string,
  resourceType: string,
): string | null {
  if (!PAYMENT_RESOURCE_TYPES.has(resourceType)) return null;
  const host = hostnameOf(url);
  if (!host) return null;
  return isPspHost(host) ? host : null;
}

export interface PspSensor {
  /** True when a PSP payment surface has loaded on the CURRENT page state. */
  hasEvidence(): boolean;
  /** Hosts observed on the current page state (for terminal reasoning). */
  hosts(): readonly string[];
  /** Detach all listeners. Call when the crawl ends. */
  detach(): void;
}

/**
 * Attach a passive PSP network listener to the page. Always-on; accumulates
 * payment-surface evidence per page state (reset on main-frame navigation), so
 * "is terminal" is decoupled from page classification AND from which tier
 * reached the page.
 *
 * Never throws — listener bodies are total functions over their inputs.
 */
export function attachPspSensor(page: Page, logger?: CrawlerLogger): PspSensor {
  const hostsSeen = new Set<string>();

  const record = (url: string, resourceType: string): void => {
    const host = pspEvidenceFor(url, resourceType);
    if (host && !hostsSeen.has(host)) {
      hostsSeen.add(host);
      logger?.info(`    psp: payment surface detected — ${host} (${resourceType})`);
    }
  };

  const onRequest = (req: Request): void => {
    record(req.url(), req.resourceType());
  };

  // A PSP iframe that navigates (e.g. Stripe Elements inner frame) may not fire
  // a fresh top-level request we observe; catch it via frame navigation too.
  const onFrameNavigated = (frame: Frame): void => {
    if (frame === page.mainFrame()) {
      // Main-frame navigation = new page state → reset per-page evidence.
      hostsSeen.clear();
      return;
    }
    const host = hostnameOf(frame.url());
    if (host && isPspHost(host) && !hostsSeen.has(host)) {
      hostsSeen.add(host);
      logger?.info(`    psp: payment iframe navigated — ${host}`);
    }
  };

  page.on("request", onRequest);
  page.on("framenavigated", onFrameNavigated);

  return {
    hasEvidence: () => hostsSeen.size > 0,
    hosts: () => [...hostsSeen],
    detach: () => {
      page.off("request", onRequest);
      page.off("framenavigated", onFrameNavigated);
    },
  };
}
