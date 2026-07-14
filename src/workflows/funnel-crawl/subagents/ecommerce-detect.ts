import type { EcommerceProbe } from "./ecommerce-probe.js";

/**
 * Commerce-action scoring. The cardinal rule (so we never hijack a quiz/landing
 * funnel that merely happens to be hosted on a Shopify/Woo theme):
 *
 *   **Confidence is driven by commerce-ACTION signals, never by platform.**
 *
 * A Shopify-themed quiz page has `window.Shopify` and `cdn.shopify.com` on every
 * page — that is a platform signal, not an action signal, and contributes ZERO
 * confidence. Only a real add-to-cart control / product identity / cart-checkout
 * URL raises confidence. Platform presence merely *routes* a matched commerce
 * page to the right specialist prompt (see registry.ts).
 */

const CART_CHECKOUT_URL_RE = /\/(cart|checkouts?|basket)(\/|$|\?)/i;
const PRODUCT_URL_RE = /\/(products?|collections?|shop|store)(\/|$|\?)/i;

export interface ActionScore {
  readonly confidence: number;
  readonly signals: readonly string[];
}

function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/**
 * Score how strongly the current page is a commerce *action* surface
 * (product / cart / checkout). Returns the max single-signal weight as the
 * confidence and the descriptions of every signal present. Pure.
 */
export function scoreCommerceAction(probe: EcommerceProbe, url: string): ActionScore {
  const signals: string[] = [];
  let confidence = 0;
  const bump = (weight: number, signal: string): void => {
    signals.push(signal);
    if (weight > confidence) confidence = weight;
  };

  if (probe.addToCartControls > 0) {
    bump(0.9, `${probe.addToCartControls} add-to-cart control(s)`);
  }
  if (probe.cartFormAction) {
    bump(0.85, "cart-add form action");
  }
  if (probe.ogTypeProduct) {
    bump(0.8, "og:type=product");
  }
  if (probe.productJsonLd) {
    bump(0.8, "Product JSON-LD");
  }
  if (probe.variantSelectors > 0) {
    bump(0.55, `${probe.variantSelectors} variant picker(s)`);
  }

  const path = pathnameOf(url);
  if (CART_CHECKOUT_URL_RE.test(path)) {
    bump(0.75, "cart/checkout URL");
  } else if (PRODUCT_URL_RE.test(path)) {
    bump(0.5, "product/collection URL");
  }

  if (probe.cartOrCheckoutLinks > 0) {
    bump(0.5, `${probe.cartOrCheckoutLinks} cart/checkout link(s)`);
  }

  // Platform is informational only — appended for logging, adds NO confidence.
  if (probe.platform) {
    signals.push(`platform:${probe.platform}`);
  }

  return { confidence, signals };
}
