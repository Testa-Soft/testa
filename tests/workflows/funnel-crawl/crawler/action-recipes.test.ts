import { describe, it, expect } from "vitest";
import {
  getRecipe,
  scoreCta,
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
