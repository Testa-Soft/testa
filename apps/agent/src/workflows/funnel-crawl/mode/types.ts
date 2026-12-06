/**
 * Site-mode types. A site mode is a one-shot per-crawl decision that
 * shapes exploration policy in later phases (branch scoring, branch budget,
 * LLM prompt). In Phase 1 the mode is detected and logged but does not
 * change crawl behavior.
 *
 * "funnel"    — perfectbody.me/v2 style: deep-walk a single quiz/onboarding
 *               path. Today's crawler is tuned for this.
 * "ecommerce" — noreo.lt / senukai.lt: storefront, breadth-first over
 *               product/collection/cart/account templates.
 * "landing"   — tryholo.ai / soclegis.lt: long single-page or small
 *               brochure site, breadth across content + opportunistic
 *               terminal hunt. Safe default for unknown sites.
 */
export type Mode = 'funnel' | 'ecommerce' | 'landing';

/**
 * Confidence in the mode decision. Used by callers that may want to
 * downgrade to a safer default on low-confidence detections.
 */
export type ModeConfidence = 'high' | 'medium' | 'low';

/**
 * Result of running mode detection on the first crawled page.
 */
export interface ModeDetection {
  readonly mode: Mode;
  readonly confidence: ModeConfidence;
  /** Human-readable signals that drove the decision. */
  readonly signals: readonly string[];
}

/**
 * Pre-extracted DOM signals fed into the pure `classifyMode` function.
 * Splitting extraction from classification keeps the decision logic
 * jsdom-testable without spinning up a real browser.
 */
export interface ModeSignals {
  readonly url: string;
  readonly title: string;
  readonly headings: readonly string[];
  readonly buttonTexts: readonly string[];
  readonly linkTexts: readonly string[];
  /** True if any of the canonical Shopify markers were found. */
  readonly hasShopifyMarker: boolean;
  /** True if non-Shopify ecommerce markers were found (og:type=product, multi-price, add-to-cart). */
  readonly hasGenericEcommerceMarker: boolean;
}
