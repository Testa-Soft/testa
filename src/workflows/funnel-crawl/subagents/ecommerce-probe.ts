/// <reference lib="dom" />
import type { Page } from "playwright";
import type { CrawlerLogger } from "../types.js";

/**
 * Structural, language-agnostic e-commerce signals read once per page.
 *
 * These are the signals the subagent dispatcher uses to decide WHETHER the
 * current page is a commerce *action* surface (product / cart / checkout) —
 * NOT to decide which site this is. Everything here is infrastructure-level:
 * cart-form actions, `name="add"` controls, product structured-data, platform
 * globals. No per-domain text, no localized button vocabulary (see the
 * settle-page design doc — the localized `ecommerce-vocab.ts` was deliberately
 * NOT re-introduced).
 *
 * Pure data shape — `extractEcommerceProbe` fills it from the live DOM;
 * `ecommerce-detect.ts` scores it. The split keeps scoring jsdom-free and
 * unit-testable (invariant #9).
 */
export interface EcommerceProbe {
  /** Count of add-to-cart controls (cart-add form, `name="add"`, add-to-cart class/data attr). */
  readonly addToCartControls: number;
  /** Any `<form>` whose action targets a cart endpoint (`/cart`, `/cart/add`). */
  readonly cartFormAction: boolean;
  /** Count of anchors pointing at a cart / checkout endpoint. */
  readonly cartOrCheckoutLinks: number;
  /** Count of product variant pickers (`select[name=id]`, variant radios). */
  readonly variantSelectors: number;
  /** `<meta property="og:type" content="product">` present. */
  readonly ogTypeProduct: boolean;
  /** JSON-LD block declaring `"@type": "Product"`. */
  readonly productJsonLd: boolean;
  /** Detected commerce platform from structural globals/resources, or null. */
  readonly platform: "shopify" | "woocommerce" | null;
}

export const EMPTY_ECOMMERCE_PROBE: EcommerceProbe = {
  addToCartControls: 0,
  cartFormAction: false,
  cartOrCheckoutLinks: 0,
  variantSelectors: 0,
  ogTypeProduct: false,
  productJsonLd: false,
  platform: null,
};

/**
 * Read the e-commerce probe from the live page. Never throws — on any
 * page-evaluate failure it logs and returns the empty probe (invariant #5/#6:
 * silent failures degrade to "no signal" and warn, they never crash the crawl).
 */
export async function extractEcommerceProbe(
  page: Page,
  logger?: CrawlerLogger,
): Promise<EcommerceProbe> {
  try {
    return await page.evaluate(() => {
      const win = window as unknown as Record<string, unknown>;
      const lower = (s: string | null | undefined): string => (s ?? "").toLowerCase();

      // ── Add-to-cart controls (structural, not text) ──
      // Shopify/Woo/custom all expose one of: a cart-add form action, a
      // control named "add", or an add-to-cart class/data hook.
      const addToCartEls = new Set<Element>();
      document
        .querySelectorAll(
          'form[action*="/cart/add"], form[action*="/cart"] [type="submit"], [name="add"], button[name="add"], [data-add-to-cart], [data-action="add-to-cart"]',
        )
        .forEach((el) => addToCartEls.add(el));
      // Class / id hook (add-to-cart, add_to_cart, addtocart, AddToCart)
      document.querySelectorAll("button, a, input").forEach((el) => {
        const hook = lower(el.className?.toString()) + " " + lower(el.id);
        if (/add[-_ ]?to[-_ ]?cart|addtocart/.test(hook)) addToCartEls.add(el);
      });
      const addToCartControls = addToCartEls.size;

      // ── Cart form action ──
      let cartFormAction = false;
      document.querySelectorAll("form").forEach((f) => {
        const action = lower(f.getAttribute("action"));
        if (/\/cart(\/|$|\?|\/add)/.test(action)) cartFormAction = true;
      });

      // ── Cart / checkout links ──
      let cartOrCheckoutLinks = 0;
      document.querySelectorAll("a[href]").forEach((a) => {
        const href = lower(a.getAttribute("href"));
        let path = href;
        try {
          path = new URL(a.getAttribute("href") ?? "", document.baseURI).pathname.toLowerCase();
        } catch {
          /* relative parse fallback uses raw href */
        }
        if (/\/(cart|checkouts?|basket)(\/|$|\?)/.test(path)) cartOrCheckoutLinks++;
      });

      // ── Variant pickers ──
      const variantSelectors = document.querySelectorAll(
        'select[name="id"], select[name="id[]"], select[name*="variant"], [data-variant-selector], fieldset[name*="variant"]',
      ).length;

      // ── Product structured data ──
      const ogType = document
        .querySelector('meta[property="og:type"]')
        ?.getAttribute("content");
      const ogTypeProduct = /product/i.test(ogType ?? "");

      let productJsonLd = false;
      document
        .querySelectorAll('script[type="application/ld+json"]')
        .forEach((s) => {
          const txt = s.textContent ?? "";
          if (/"@type"\s*:\s*"Product"/i.test(txt)) productJsonLd = true;
        });

      // ── Platform ──
      let platform: "shopify" | "woocommerce" | null = null;
      const htmlHead = document.documentElement.outerHTML.slice(0, 4000).toLowerCase();
      const bodyClass = lower(document.body?.className?.toString());
      if (
        "Shopify" in win ||
        document.querySelector('[src*="cdn.shopify.com"], link[href*="cdn.shopify.com"]') ||
        /cdn\.shopify\.com|shopify-section|\/cdn\/shop\//.test(htmlHead)
      ) {
        platform = "shopify";
      } else if (
        "woocommerce_params" in win ||
        /\bwoocommerce\b|\bwc-/.test(bodyClass) ||
        document.querySelector('[class*="woocommerce"]')
      ) {
        platform = "woocommerce";
      }

      return {
        addToCartControls,
        cartFormAction,
        cartOrCheckoutLinks,
        variantSelectors,
        ogTypeProduct,
        productJsonLd,
        platform,
      };
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger?.warning(`extractEcommerceProbe failed — treating as no signal: ${msg}`);
    return EMPTY_ECOMMERCE_PROBE;
  }
}
