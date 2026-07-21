import { describe, it, expect } from "vitest";
import {
  getRecipe,
  scoreCta,
  scoreBranch,
  findBestCta,
} from "../../../../src/workflows/funnel-crawl/crawler/action-recipes.js";
import type { PageClassification } from "../../../../src/workflows/funnel-crawl/crawler/page-classifier.js";
import type { PageSnapshot } from "../../../../src/workflows/funnel-crawl/types.js";

function makeSnapshot(overrides: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    title: "",
    headings: [],
    bodyText: "",
    elements: [],
    forms: [],
    links: [],
    ...overrides,
  };
}

function makeClassification(
  overrides: Partial<PageClassification> = {},
): PageClassification {
  return {
    pageType: "unknown",
    confidence: 0,
    signals: [],
    ...overrides,
  };
}

describe("scoreCta", () => {
  it("scores buy now highest", () => {
    expect(scoreCta("Buy Now")).toBe(100);
  });

  it("scores subscribe high", () => {
    expect(scoreCta("Subscribe")).toBe(90);
  });

  it("scores get started high", () => {
    expect(scoreCta("Get Started")).toBe(85);
  });

  it("scores continue medium", () => {
    expect(scoreCta("Continue")).toBe(60);
  });

  it("scores learn more low", () => {
    expect(scoreCta("Learn more")).toBe(20);
  });

  it("returns 0 for unknown text", () => {
    expect(scoreCta("Random button text")).toBe(0);
  });

  it("ranks auth CTAs (sign up / register) below every conversion CTA", () => {
    const auth = scoreCta("Sign up");
    expect(auth).toBeGreaterThan(0); // still selectable as a last resort
    expect(auth).toBeLessThan(scoreCta("Continue"));
    expect(auth).toBeLessThan(scoreCta("Learn more"));
    expect(scoreCta("Create account")).toBe(auth);
    expect(scoreCta("Register")).toBe(auth);
  });
});

describe("scoreBranch", () => {
  it("ranks main-content CTA above all other links above auth", () => {
    const mainCta = scoreBranch({ text: "Get started", href: "/start", region: "main" });
    const mainLink = scoreBranch({ text: "Our pricing", href: "/pricing", region: "main" });
    const chromeLink = scoreBranch({ text: "Our pricing", href: "/pricing", region: "footer" });
    const auth = scoreBranch({ text: "Sign up", href: "/signup", region: "main" });

    expect(mainCta).toBeGreaterThan(mainLink);
    // Only CTAs are primary — a non-CTA main link is the same low tier as chrome.
    expect(mainLink).toBe(chromeLink);
    expect(mainLink).toBeGreaterThan(auth);
    expect(auth).toBeGreaterThan(0); // deferred, not dropped
  });

  it("defers login/signup regardless of region", () => {
    const a = scoreBranch({ text: "Log in", href: "/login", region: "main" });
    const b = scoreBranch({ text: "Sign up", href: "/signup", region: "header" });
    expect(a).toBe(b); // both land in the auth tier
    expect(a).toBeLessThan(
      scoreBranch({ text: "Features", href: "/features", region: "footer" }),
    );
  });

  it("promotes a header BUY-NOW CTA into the main tier", () => {
    const headerBuy = scoreBranch({ text: "Buy now", href: "/buy", region: "header" });
    const mainOther = scoreBranch({ text: "About", href: "/about", region: "main" });
    expect(headerBuy).toBeGreaterThan(mainOther);
  });

  it("promotes a header CTA that repeats a main-content CTA", () => {
    const repeated = scoreBranch({
      text: "Start quiz",
      href: "/quiz",
      region: "header",
      repeatedInMain: true,
    });
    const notRepeated = scoreBranch({
      text: "Start quiz",
      href: "/quiz",
      region: "header",
      repeatedInMain: false,
    });
    expect(repeated).toBeGreaterThan(notRepeated);
  });

  it("does NOT treat a non-CTA main button (accordion/toggle) as a branch", () => {
    expect(scoreBranch({ text: "How does it work?", href: null, region: "main" })).toBe(0);
  });

  it("elevates conversion-intent URLs to primary regardless of anchor-text language", () => {
    // Lithuanian Shopify CTA text scores 0 on English patterns, but the URL wins.
    const ltCart = scoreBranch({ text: "Į krepšelį", href: "https://noreo.lt/cart", region: "footer" });
    const ltCollection = scoreBranch({ text: "ŠILKO UŽVALKALAI", href: "/collections/silk", region: "main" });
    const plainNav = scoreBranch({ text: "Apie mus", href: "/about", region: "main" });
    expect(ltCart).toBeGreaterThan(plainNav);
    expect(ltCollection).toBeGreaterThan(plainNav);
    // /checkout, /products etc. also qualify
    expect(scoreBranch({ text: "x", href: "/checkout" })).toBeGreaterThan(plainNav);
    expect(scoreBranch({ text: "x", href: "/products/silk-pillowcase" })).toBeGreaterThan(plainNav);
  });

  it("excludes social/noise links entirely", () => {
    expect(scoreBranch({ text: "Facebook", href: "https://facebook.com/acme" })).toBe(0);
    expect(scoreBranch({ text: "FAQ", href: "/faq", region: "footer" })).toBe(0);
  });
});

describe("getRecipe", () => {
  describe("quiz/single-select", () => {
    it("defers to LLM by returning empty recipe", () => {
      const snapshot = makeSnapshot({
        elements: [
          { tag: "button", type: null, text: "Option A", href: null, name: null, placeholder: null, required: false, selector: ".a", aboveFold: true },
          { tag: "button", type: null, text: "Option B", href: null, name: null, placeholder: null, required: false, selector: ".b", aboveFold: true },
          { tag: "button", type: null, text: "Continue", href: null, name: null, placeholder: null, required: false, selector: ".next", aboveFold: true },
        ],
      });

      const actions = getRecipe(
        snapshot,
        makeClassification({ pageType: "quiz", subType: "single-select" }),
      );

      // Single-select quiz pages defer to Tier 2 LLM for semantic option selection
      expect(actions.length).toBe(0);
    });
  });

  describe("quiz/email-capture", () => {
    it("fills email and clicks submit", () => {
      const snapshot = makeSnapshot({
        forms: [
          {
            selector: "form",
            fields: [
              { tag: "input", type: "email", name: "email", placeholder: "Your email", required: true, selector: "#email" },
            ],
            submitSelector: "#submit",
          },
        ],
        elements: [
          { tag: "button", type: "submit", text: "Get Results", href: null, name: null, placeholder: null, required: false, selector: "#submit", aboveFold: true },
        ],
      });

      const actions = getRecipe(
        snapshot,
        makeClassification({ pageType: "quiz", subType: "email-capture" }),
      );

      expect(actions.length).toBeGreaterThanOrEqual(2);
      const fillAction = actions.find((a) => a.type === "fill");
      expect(fillAction).toBeDefined();
      expect(fillAction!.value).toBe("mbagdonas6@gmail.com");

      const clickAction = actions.find((a) => a.type === "click");
      expect(clickAction).toBeDefined();
    });
  });

  describe("quiz/text-input", () => {
    it("fills matched input and clicks continue", () => {
      const snapshot = makeSnapshot({
        forms: [
          {
            selector: "form",
            fields: [
              { tag: "input", type: "number", name: "weight", placeholder: "Weight in lbs", required: true, selector: "#weight" },
            ],
            submitSelector: null,
          },
        ],
        elements: [
          { tag: "button", type: null, text: "Next", href: null, name: null, placeholder: null, required: false, selector: ".next", aboveFold: true },
        ],
      });

      const actions = getRecipe(
        snapshot,
        makeClassification({ pageType: "quiz", subType: "text-input" }),
      );

      const fillAction = actions.find((a) => a.type === "fill");
      expect(fillAction).toBeDefined();
      expect(fillAction!.value).toBe("180");
    });
  });

  describe("form", () => {
    it("fills all matched form fields and clicks submit", () => {
      const snapshot = makeSnapshot({
        forms: [
          {
            selector: "form",
            fields: [
              { tag: "input", type: "text", name: "first_name", placeholder: "First Name", required: true, selector: "#fname" },
              { tag: "input", type: "email", name: "email", placeholder: "Email", required: true, selector: "#email" },
            ],
            submitSelector: "#submit",
          },
        ],
        elements: [
          { tag: "button", type: "submit", text: "Submit", href: null, name: null, placeholder: null, required: false, selector: "#submit", aboveFold: true },
        ],
      });

      const actions = getRecipe(
        snapshot,
        makeClassification({ pageType: "form" }),
      );

      const fills = actions.filter((a) => a.type === "fill");
      expect(fills.length).toBe(2);
      const click = actions.find((a) => a.type === "click");
      expect(click).toBeDefined();
    });
  });

  describe("landing", () => {
    it("clicks the best CTA", () => {
      const snapshot = makeSnapshot({
        elements: [
          { tag: "button", type: null, text: "Get Started", href: null, name: null, placeholder: null, required: false, selector: ".cta", aboveFold: true },
          { tag: "a", type: null, text: "Learn more", href: "/learn", name: null, placeholder: null, required: false, selector: ".learn", aboveFold: true },
        ],
      });

      const actions = getRecipe(
        snapshot,
        makeClassification({ pageType: "landing" }),
      );

      expect(actions.length).toBe(1);
      expect(actions[0]!.label).toBe("Get Started");
    });
  });

  describe("pricing", () => {
    it("clicks the buy/subscribe button", () => {
      const snapshot = makeSnapshot({
        elements: [
          { tag: "button", type: null, text: "Subscribe", href: null, name: null, placeholder: null, required: false, selector: ".sub", aboveFold: true },
        ],
      });

      const actions = getRecipe(
        snapshot,
        makeClassification({ pageType: "pricing" }),
      );

      expect(actions.length).toBe(1);
      expect(actions[0]!.label).toBe("Subscribe");
    });
  });

  describe("checkout", () => {
    it("returns empty — terminal page", () => {
      const actions = getRecipe(
        makeSnapshot(),
        makeClassification({ pageType: "checkout" }),
      );

      expect(actions).toEqual([]);
    });
  });

  describe("interstitial", () => {
    it("clicks the dismiss button", () => {
      const snapshot = makeSnapshot({
        elements: [
          { tag: "button", type: null, text: "Got it", href: null, name: null, placeholder: null, required: false, selector: ".dismiss", aboveFold: true },
        ],
      });

      const actions = getRecipe(
        snapshot,
        makeClassification({ pageType: "interstitial" }),
      );

      expect(actions.length).toBe(1);
      expect(actions[0]!.label).toBe("Got it");
    });
  });

  describe("unknown", () => {
    it("returns empty — triggers LLM fallback", () => {
      const actions = getRecipe(
        makeSnapshot(),
        makeClassification({ pageType: "unknown" }),
      );

      expect(actions).toEqual([]);
    });
  });
});

describe("findBestCta", () => {
  it("picks highest priority CTA", () => {
    const snapshot = makeSnapshot({
      elements: [
        { tag: "a", type: null, text: "Learn more", href: "/learn", name: null, placeholder: null, required: false, selector: ".learn", aboveFold: true },
        { tag: "button", type: null, text: "Buy Now", href: null, name: null, placeholder: null, required: false, selector: ".buy", aboveFold: true },
        { tag: "button", type: null, text: "Get Started", href: null, name: null, placeholder: null, required: false, selector: ".start", aboveFold: true },
      ],
    });

    const cta = findBestCta(snapshot);
    expect(cta).not.toBeNull();
    expect(cta!.text).toBe("Buy Now");
  });

  it("returns null when no CTAs found", () => {
    const snapshot = makeSnapshot({
      elements: [
        { tag: "div", type: null, text: "Some random div", href: null, name: null, placeholder: null, required: false, selector: ".div", aboveFold: true },
      ],
    });

    expect(findBestCta(snapshot)).toBeNull();
  });
});
