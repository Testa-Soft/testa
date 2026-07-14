import { describe, it, expect } from "vitest";
import { scoreCommerceAction } from "../../../../src/workflows/funnel-crawl/subagents/ecommerce-detect.js";
import {
  EMPTY_ECOMMERCE_PROBE,
  type EcommerceProbe,
} from "../../../../src/workflows/funnel-crawl/subagents/ecommerce-probe.js";

function probe(overrides: Partial<EcommerceProbe> = {}): EcommerceProbe {
  return { ...EMPTY_ECOMMERCE_PROBE, ...overrides };
}

describe("scoreCommerceAction", () => {
  it("scores an add-to-cart control as a strong commerce action", () => {
    const r = scoreCommerceAction(probe({ addToCartControls: 1 }), "https://shop.example/products/widget");
    expect(r.confidence).toBeGreaterThanOrEqual(0.9);
    expect(r.signals.some((s) => s.includes("add-to-cart"))).toBe(true);
  });

  it("scores a cart-add form action strongly", () => {
    const r = scoreCommerceAction(probe({ cartFormAction: true }), "https://shop.example/x");
    expect(r.confidence).toBeGreaterThanOrEqual(0.85);
  });

  it("scores og:type=product strongly", () => {
    const r = scoreCommerceAction(probe({ ogTypeProduct: true }), "https://shop.example/x");
    expect(r.confidence).toBeGreaterThanOrEqual(0.8);
  });

  it("treats a cart/checkout URL as a strong-ish signal", () => {
    const r = scoreCommerceAction(probe(), "https://shop.example/checkouts/cn/abc123/lt-lt");
    expect(r.confidence).toBeGreaterThanOrEqual(0.75);
  });

  it("treats a bare product/collection URL as a weak signal (stuck-only)", () => {
    const r = scoreCommerceAction(probe(), "https://shop.example/collections/all");
    expect(r.confidence).toBeCloseTo(0.5, 5);
    expect(r.confidence).toBeLessThan(0.8); // below proactive threshold
  });

  it("CRITICAL: platform presence alone is NOT a commerce action (no quiz hijack)", () => {
    // A quiz/landing page hosted on a Shopify theme: platform detected, but no
    // product/cart/checkout action signal and no commerce URL.
    const r = scoreCommerceAction(
      probe({ platform: "shopify" }),
      "https://brand.example/weight-loss-quiz",
    );
    expect(r.confidence).toBe(0);
    // platform is still surfaced as an informational signal
    expect(r.signals).toContain("platform:shopify");
  });

  it("an empty probe on a non-commerce URL scores zero", () => {
    const r = scoreCommerceAction(probe(), "https://brand.example/about");
    expect(r.confidence).toBe(0);
    expect(r.signals).toHaveLength(0);
  });

  it("takes the MAX weight when multiple signals are present", () => {
    const r = scoreCommerceAction(
      probe({ addToCartControls: 2, variantSelectors: 1, ogTypeProduct: true }),
      "https://shop.example/products/x",
    );
    expect(r.confidence).toBeGreaterThanOrEqual(0.9);
    expect(r.signals.length).toBeGreaterThan(2);
  });
});
