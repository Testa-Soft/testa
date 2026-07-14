import { describe, it, expect } from "vitest";
import { selectSubagent } from "../../../../src/workflows/funnel-crawl/subagents/registry.js";
import {
  EMPTY_ECOMMERCE_PROBE,
  type EcommerceProbe,
} from "../../../../src/workflows/funnel-crawl/subagents/ecommerce-probe.js";
import type { PageSnapshot } from "../../../../src/workflows/funnel-crawl/types.js";

function probe(overrides: Partial<EcommerceProbe> = {}): EcommerceProbe {
  return { ...EMPTY_ECOMMERCE_PROBE, ...overrides };
}

const EMPTY_SNAPSHOT: PageSnapshot = {
  title: "",
  headings: [],
  bodyText: "",
  elements: [],
  forms: [],
  links: [],
};

describe("selectSubagent", () => {
  it("returns null for a non-commerce page (quiz / landing — no regression)", () => {
    const sel = selectSubagent(
      probe(),
      EMPTY_SNAPSHOT,
      "https://brand.example/weight-loss-quiz",
    );
    expect(sel).toBeNull();
  });

  it("returns null for a Shopify-themed page with NO commerce action", () => {
    // Platform present but no product/cart/checkout signal → no subagent.
    const sel = selectSubagent(
      probe({ platform: "shopify" }),
      EMPTY_SNAPSHOT,
      "https://brand.example/our-story",
    );
    expect(sel).toBeNull();
  });

  it("picks the generic ecommerce subagent on a non-platform store", () => {
    const sel = selectSubagent(
      probe({ addToCartControls: 1 }),
      EMPTY_SNAPSHOT,
      "https://store.example/products/widget",
    );
    expect(sel).not.toBeNull();
    expect(sel!.subagent.id).toBe("ecommerce");
    expect(sel!.match.confidence).toBeGreaterThanOrEqual(0.8);
  });

  it("prefers the more-specific Shopify subagent when the platform is Shopify", () => {
    const sel = selectSubagent(
      probe({ addToCartControls: 1, platform: "shopify" }),
      EMPTY_SNAPSHOT,
      "https://noreo.lt/products/x",
    );
    expect(sel).not.toBeNull();
    expect(sel!.subagent.id).toBe("shopify");
    expect(sel!.subagent.specificity).toBeGreaterThan(10);
  });

  it("does NOT pick Shopify when the platform is woocommerce — falls back to ecommerce", () => {
    const sel = selectSubagent(
      probe({ cartFormAction: true, platform: "woocommerce" }),
      EMPTY_SNAPSHOT,
      "https://store.example/?add-to-cart=42",
    );
    expect(sel).not.toBeNull();
    expect(sel!.subagent.id).toBe("ecommerce");
  });

  it("matches a weak (URL-only) product page — for stuck escalation", () => {
    const sel = selectSubagent(
      probe(),
      EMPTY_SNAPSHOT,
      "https://store.example/collections/all",
    );
    expect(sel).not.toBeNull();
    expect(sel!.subagent.id).toBe("ecommerce");
    expect(sel!.match.confidence).toBeLessThan(0.8); // proactive would skip; stuck would dispatch
  });

  it("Shopify subagent's system prompt carries Shopify-specific knowledge", () => {
    const sel = selectSubagent(
      probe({ addToCartControls: 1, platform: "shopify" }),
      EMPTY_SNAPSHOT,
      "https://noreo.lt/products/x",
    );
    const sys = sel!.subagent.buildSystemPrompt();
    expect(sys).toContain("/checkouts/");
    expect(sys).toContain("cart drawer");
  });
});
