import type { Page } from 'playwright';
import type { PageSnapshot } from '../types.js';
import type { Mode, ModeDetection, ModeSignals } from './types.js';

// ─── URL pattern signals ───

/**
 * Path patterns that strongly suggest a funnel/quiz/onboarding flow.
 * Anchored to a `/` boundary to avoid false positives like `/services/`
 * accidentally containing `serv`.
 */
const FUNNEL_URL_RE =
  /\/(quiz|onboarding|funnel|start|begin|take-the-quiz|v\d+|signup|onboard|get-started)(\/|$|\?)/i;

/**
 * Path patterns common to ecommerce platforms (Shopify, WooCommerce,
 * Magento, Lithuanian shops, etc.). One hit is enough to count as an
 * ecommerce hint; combined with snapshot signals it can promote to "high"
 * confidence.
 *
 * Short forms (`/p/`, `/c/`) are common on Lithuanian retailers
 * (senukai.lt, varle.lt) and German marketplaces (otto.de). They are
 * tight enough that false positives on non-ecommerce sites are rare
 * (a single `/c/` segment in some marketing-page path could match, but
 * such cases also lack the product-link density check below).
 */
const ECOMMERCE_URL_RE =
  /\/(products?|collections?|category|categories|shop|store|cart|checkout|account|krepselis|produktas|produktai|sortiments|katalog|p|c)(\/|$|\?)/i;

/**
 * Density of product-style links on the home page that flips an unknown
 * site to ecommerce. Custom-platform stores (senukai.lt, anodas.lt)
 * don't expose Shopify markers, og:type=product, or storefront-style
 * URL segments at the root — but their home page is wall-to-wall product
 * cards linking to `/p/...` or `/product/...`. Counting these links
 * gives a reliable ecommerce signal even when nothing else hits.
 */
const ECOMMERCE_LINK_PATTERN_RE = /\/(p|c|product|products|kategorija|prekes)\//i;
const ECOMMERCE_LINK_DENSITY_THRESHOLD = 5;

// ─── Text signals ───

/** Funnel-entry CTA vocabulary on the landing page. */
const FUNNEL_CTA_RE =
  /\b(start\s*(the\s*)?(quiz|test|assessment)|take\s*the\s*quiz|get\s*started|begin|find\s*out|get\s*my\s*plan|see\s*(my\s*)?(results?|plan))\b/i;

/** Heading vocabulary suggesting quiz/funnel context. */
const FUNNEL_HEADING_RE = /\b(quiz|assessment|survey|onboarding|personalized\s*plan)\b/i;

/**
 * CTA vocabulary STRONGLY indicating an ecommerce site. Intentionally
 * narrower than the general buy-vocab — generic "buy now" / "shop now"
 * are common on SaaS landings (tryholo.ai had a "Buy now" → wrongly
 * classified as ecommerce), so we restrict to vocabulary that is
 * almost exclusively used by real product stores.
 */
const ECOMMERCE_CTA_RE =
  /\b(add\s*to\s*cart|add\s*to\s*bag|view\s*cart|my\s*cart)\b|in\s*den\s*warenkorb|į\s*krep[sš]elį|pridėti\s*į\s*krep[sš]elį/i;

/**
 * Browser-side probe: cheap synchronous DOM queries that capture facts
 * not present in the standard page snapshot — meta tags, window globals,
 * script src patterns, and ecommerce-specific markers.
 */
export async function extractModeSignals(
  page: Page,
  startUrl: string,
  snapshot: PageSnapshot,
): Promise<ModeSignals> {
  const probe = await page
    .evaluate(() => {
      const metaGenerator =
        document.querySelector('meta[name="generator"]')?.getAttribute('content')?.toLowerCase() ??
        '';
      const ogType =
        document
          .querySelector('meta[property="og:type"]')
          ?.getAttribute('content')
          ?.toLowerCase() ?? '';

      const hasShopifyGenerator = metaGenerator.includes('shopify');
      const w = window as unknown as { Shopify?: unknown };
      const hasShopifyWindow = typeof w.Shopify !== 'undefined';
      const scripts = Array.from(document.querySelectorAll('script[src]')).map(
        (s) => (s as HTMLScriptElement).src,
      );
      const hasShopifyCdn = scripts.some((s) => s.includes('cdn.shopify.com'));

      const hasShopifyMarker = hasShopifyGenerator || hasShopifyWindow || hasShopifyCdn;

      const ogTypeProduct = ogType === 'product';
      const priceElCount = document.querySelectorAll(
        '[class*="price" i], [data-price], [itemprop="price"]',
      ).length;
      const addToCart =
        document.querySelector(
          'button[name="add"], [class*="add-to-cart" i], [class*="addtocart" i], [data-action*="cart" i]',
        ) !== null;

      // Tighter rules for "looks like ecommerce" — any of:
      //  - og:type=product (canonical for product detail pages)
      //  - 3+ price elements AND an add-to-cart button (classic shop UX)
      //  - 8+ price elements alone (catalog / category index has many
      //    product cards; senukai-style home pages have 20+)
      const hasGenericEcommerceMarker =
        ogTypeProduct || (priceElCount >= 3 && addToCart) || priceElCount >= 8;

      return { hasShopifyMarker, hasGenericEcommerceMarker };
    })
    .catch(() => ({ hasShopifyMarker: false, hasGenericEcommerceMarker: false }));

  const buttonTexts = snapshot.elements
    .filter((el) => el.tag === 'button' || el.tag === 'a')
    .map((el) => el.text)
    .filter((t) => t.length > 0);
  const linkTexts = snapshot.links.map((l) => l.text).filter((t) => t.length > 0);

  // Product-link density: count how many same-origin links look like
  // product or category URLs. A storefront home page typically has 20+;
  // a brochure / marketing page has 0-2.
  const productLinkCount = snapshot.links.filter((l) =>
    ECOMMERCE_LINK_PATTERN_RE.test(l.href),
  ).length;

  return {
    url: startUrl,
    title: snapshot.title,
    headings: snapshot.headings,
    buttonTexts,
    linkTexts,
    hasShopifyMarker: probe.hasShopifyMarker,
    hasGenericEcommerceMarker:
      probe.hasGenericEcommerceMarker || productLinkCount >= ECOMMERCE_LINK_DENSITY_THRESHOLD,
  };
}

/**
 * Pure classifier — given pre-extracted signals, decide the site mode.
 *
 * Priority rules (a tie always resolves toward the more specific mode):
 *   1. Shopify marker          → ecommerce (high)
 *   2. Funnel URL pattern      → funnel (high)
 *   3. Funnel CTA + light nav  → funnel (medium)
 *   4. Generic ecommerce       → ecommerce (medium)
 *   5. Ecommerce URL hint only → ecommerce (low)
 *   6. otherwise               → landing (default)
 *
 * `landing` is the safe fallback for unknown sites: it implies breadth +
 * opportunistic terminal hunt and never insists on a deep funnel walk.
 */
export function classifyMode(signals: ModeSignals): ModeDetection {
  const reasons: string[] = [];

  // Rule 1: Shopify marker is the strongest single signal.
  if (signals.hasShopifyMarker) {
    reasons.push('shopify marker present');
    return { mode: 'ecommerce', confidence: 'high', signals: reasons };
  }

  // Rule 2: explicit funnel URL pattern.
  const url = safeUrl(signals.url);
  const path = url?.pathname ?? signals.url;
  if (FUNNEL_URL_RE.test(path)) {
    reasons.push(`funnel URL pattern: ${path}`);
    return { mode: 'funnel', confidence: 'high', signals: reasons };
  }

  // Rule 3: funnel CTA dominance — a button with funnel-entry text AND
  // not too many other competing nav links (suggests a single-purpose
  // landing page for a quiz/funnel).
  const funnelCtas = signals.buttonTexts.filter((t) => FUNNEL_CTA_RE.test(t));
  const headingsHaveFunnel = signals.headings.some((h) => FUNNEL_HEADING_RE.test(h));
  const navLinkCount = signals.linkTexts.length;
  if (funnelCtas.length > 0 && (headingsHaveFunnel || navLinkCount < 6)) {
    reasons.push(
      `funnel CTA "${funnelCtas[0]}"${headingsHaveFunnel ? ' + quiz heading' : ''}${navLinkCount < 6 ? ` + light nav (${navLinkCount} links)` : ''}`,
    );
    return { mode: 'funnel', confidence: 'medium', signals: reasons };
  }

  // Rule 4: generic ecommerce markers — og:type=product OR multiple
  // price elements + an add-to-cart button.
  if (signals.hasGenericEcommerceMarker) {
    reasons.push('generic ecommerce markers (og:type=product or price+add-to-cart)');
    return { mode: 'ecommerce', confidence: 'medium', signals: reasons };
  }

  // Rule 5: ecommerce URL hint OR ecommerce CTA vocabulary.
  const ecomUrlHit = ECOMMERCE_URL_RE.test(path);
  const ecomCtaHit = signals.buttonTexts.some((t) => ECOMMERCE_CTA_RE.test(t));
  if (ecomUrlHit || ecomCtaHit) {
    if (ecomUrlHit) reasons.push(`ecommerce URL hint: ${path}`);
    if (ecomCtaHit) reasons.push('ecommerce CTA text');
    return { mode: 'ecommerce', confidence: 'low', signals: reasons };
  }

  // Rule 6: default — landing.
  reasons.push('no strong signals — default');
  return { mode: 'landing', confidence: 'low', signals: reasons };
}

/**
 * Convenience wrapper that does the browser probe + classification in one
 * call. Returns the decision plus signals for logging. Never throws — on
 * any probe failure, falls through with empty signals and lands in the
 * `landing` default.
 */
export async function detectMode(
  page: Page,
  startUrl: string,
  snapshot: PageSnapshot,
): Promise<ModeDetection> {
  try {
    const signals = await extractModeSignals(page, startUrl, snapshot);
    return classifyMode(signals);
  } catch {
    return {
      mode: 'landing',
      confidence: 'low',
      signals: ['detection failed — landing default'],
    };
  }
}

/**
 * Respect the kill-switch env var. When set, callers should skip the
 * detector and use the legacy (funnel) behavior. Centralized here so
 * the env name is defined in one place.
 */
export function isLegacyModeForced(): boolean {
  return process.env['CRAWLER_LEGACY_MODE'] === 'true';
}

/**
 * Resolve an explicit mode override from the workflow input. Returns
 * undefined when the input is unset or "auto" (i.e., run the detector).
 */
export function resolveExplicitMode(input: string | undefined): Mode | undefined {
  if (!input || input === 'auto') return undefined;
  if (input === 'funnel' || input === 'ecommerce' || input === 'landing') {
    return input;
  }
  return undefined;
}

function safeUrl(input: string): URL | null {
  try {
    return new URL(input);
  } catch {
    return null;
  }
}
