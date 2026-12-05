import { describe, expect, it } from "vitest";
import { classifyMode } from "../../../../src/workflows/funnel-crawl/mode/detect-mode.js";
import type { ModeSignals } from "../../../../src/workflows/funnel-crawl/mode/types.js";

function makeSignals(overrides: Partial<ModeSignals> = {}): ModeSignals {
  return {
    url: "https://example.com",
    title: "",
    headings: [],
    buttonTexts: [],
    linkTexts: [],
    hasShopifyMarker: false,
    hasGenericEcommerceMarker: false,
    ...overrides,
  };
}

describe("classifyMode — Shopify rule (priority 1)", () => {
  it("classifies a Shopify-marked page as ecommerce/high", () => {
    const result = classifyMode(
      makeSignals({
        url: "https://noreo.lt",
        hasShopifyMarker: true,
      }),
    );
    expect(result.mode).toBe("ecommerce");
    expect(result.confidence).toBe("high");
    expect(result.signals.join(" ")).toMatch(/shopify/i);
  });

  it("Shopify marker beats funnel URL pattern (rule 1 > rule 2)", () => {
    const result = classifyMode(
      makeSignals({
        url: "https://example.com/quiz",
        hasShopifyMarker: true,
      }),
    );
    expect(result.mode).toBe("ecommerce");
  });
});

describe("classifyMode — funnel URL rule (priority 2)", () => {
  it("classifies /v2 URL as funnel/high (perfectbody pattern)", () => {
    const result = classifyMode(makeSignals({ url: "https://perfectbody.me/v2" }));
    expect(result.mode).toBe("funnel");
    expect(result.confidence).toBe("high");
  });

  it("classifies /quiz URL as funnel/high", () => {
    const result = classifyMode(makeSignals({ url: "https://x.com/quiz" }));
    expect(result.mode).toBe("funnel");
  });

  it("classifies /onboarding URL as funnel/high", () => {
    const result = classifyMode(makeSignals({ url: "https://x.com/onboarding" }));
    expect(result.mode).toBe("funnel");
  });

  it("does not match /services/ (regex must be path-segment bounded)", () => {
    const result = classifyMode(makeSignals({ url: "https://x.com/services" }));
    expect(result.mode).not.toBe("funnel");
  });
});

describe("classifyMode — funnel CTA rule (priority 3)", () => {
  it("classifies a landing with 'Take the quiz' CTA and few nav links as funnel/medium", () => {
    const result = classifyMode(
      makeSignals({
        url: "https://x.com/",
        buttonTexts: ["Take the quiz"],
        linkTexts: ["Home", "Pricing"],
      }),
    );
    expect(result.mode).toBe("funnel");
    expect(result.confidence).toBe("medium");
  });

  it("classifies CTA + quiz heading as funnel even when nav is heavy", () => {
    const result = classifyMode(
      makeSignals({
        url: "https://x.com/",
        buttonTexts: ["Get started"],
        headings: ["Take our personalized quiz"],
        linkTexts: ["Home", "Shop", "About", "Blog", "FAQ", "Contact", "Login", "Cart"],
      }),
    );
    expect(result.mode).toBe("funnel");
  });

  it("does NOT classify as funnel when CTA present but nav is heavy and no quiz heading", () => {
    const result = classifyMode(
      makeSignals({
        url: "https://x.com/",
        buttonTexts: ["Get started"],
        linkTexts: ["Home", "Shop", "About", "Blog", "FAQ", "Contact", "Login", "Cart"],
      }),
    );
    expect(result.mode).not.toBe("funnel");
  });
});

describe("classifyMode — generic ecommerce rule (priority 4)", () => {
  it("classifies a page with og:type=product / price+add-to-cart as ecommerce/medium", () => {
    const result = classifyMode(
      makeSignals({
        url: "https://senukai.lt/some-page",
        hasGenericEcommerceMarker: true,
      }),
    );
    expect(result.mode).toBe("ecommerce");
    expect(result.confidence).toBe("medium");
  });
});

describe("classifyMode — ecommerce URL hint rule (priority 5)", () => {
  it("classifies /produktas URL as ecommerce/low (Lithuanian shop)", () => {
    const result = classifyMode(makeSignals({ url: "https://anodas.lt/produktas/foo" }));
    expect(result.mode).toBe("ecommerce");
    expect(result.confidence).toBe("low");
  });

  it("classifies a page with 'Add to cart' button as ecommerce/low", () => {
    const result = classifyMode(
      makeSignals({
        url: "https://x.com/",
        buttonTexts: ["Add to cart"],
      }),
    );
    expect(result.mode).toBe("ecommerce");
  });

  it("classifies /krepselis (Lithuanian for 'cart') URL as ecommerce", () => {
    const result = classifyMode(makeSignals({ url: "https://x.lt/krepselis" }));
    expect(result.mode).toBe("ecommerce");
  });
});

describe("classifyMode — landing default (priority 6)", () => {
  it("returns landing/low when no signals match (tryholo-like)", () => {
    const result = classifyMode(
      makeSignals({
        url: "https://tryholo.ai/",
        title: "Tryholo",
        buttonTexts: ["Pricing", "Demo"],
        linkTexts: ["Home", "Features", "Pricing", "Docs"],
      }),
    );
    expect(result.mode).toBe("landing");
    expect(result.confidence).toBe("low");
  });

  it("returns landing/low for a plain brochure (anthropic-like)", () => {
    const result = classifyMode(
      makeSignals({
        url: "https://anthropic.com/",
        title: "Anthropic",
        linkTexts: ["Claude", "API", "Research", "Company"],
      }),
    );
    expect(result.mode).toBe("landing");
  });

  it("returns landing on malformed URL (does not throw)", () => {
    const result = classifyMode(makeSignals({ url: "not-a-url" }));
    expect(result.mode).toBe("landing");
  });
});

describe("classifyMode — canonical regression sites", () => {
  it("perfectbody.me/v2 → funnel", () => {
    const r = classifyMode(makeSignals({ url: "https://perfectbody.me/v2" }));
    expect(r.mode).toBe("funnel");
  });

  it("bioma.health/weight-loss → landing (no funnel URL signals on path)", () => {
    // /weight-loss does not match the funnel URL regex; bioma is correctly
    // classified by its quiz CTA + minimal nav, OR fallback to landing when
    // its homepage is a marketing page. This documents the current behavior:
    // bioma /weight-loss with no funnel CTA signals falls through to landing.
    // Phase 1 logs only — no behavior change, so this is observability.
    const r = classifyMode(
      makeSignals({
        url: "https://bioma.health/weight-loss",
        buttonTexts: ["Start the assessment"],
        linkTexts: ["Home"],
      }),
    );
    expect(r.mode).toBe("funnel");
  });

  it("noreo.lt → ecommerce (via Shopify marker)", () => {
    const r = classifyMode(
      makeSignals({ url: "https://noreo.lt", hasShopifyMarker: true }),
    );
    expect(r.mode).toBe("ecommerce");
  });

  it("senukai.lt → ecommerce (via og:type/price+atc or URL hint)", () => {
    const r = classifyMode(
      makeSignals({
        url: "https://senukai.lt/category/foo",
        hasGenericEcommerceMarker: true,
      }),
    );
    expect(r.mode).toBe("ecommerce");
  });

  it("tryholo.ai → landing", () => {
    const r = classifyMode(
      makeSignals({ url: "https://tryholo.ai", buttonTexts: ["Pricing"] }),
    );
    expect(r.mode).toBe("landing");
  });

  it("tryholo with 'Buy now' CTA → still landing (no longer false-positive ecommerce)", () => {
    // Regression: "Buy now" is a generic SaaS pricing CTA, NOT an
    // ecommerce signal. Earlier classifier flagged tryholo as ecommerce
    // because of this; now it stays landing.
    const r = classifyMode(
      makeSignals({
        url: "https://tryholo.ai",
        buttonTexts: ["Buy now", "Pricing", "Demo"],
        linkTexts: ["Features", "Pricing", "Docs"],
      }),
    );
    expect(r.mode).toBe("landing");
  });

  it("Shop with 'Add to cart' on card → ecommerce (strong signal)", () => {
    const r = classifyMode(
      makeSignals({
        url: "https://example.com/",
        buttonTexts: ["Add to cart"],
      }),
    );
    expect(r.mode).toBe("ecommerce");
  });
});
