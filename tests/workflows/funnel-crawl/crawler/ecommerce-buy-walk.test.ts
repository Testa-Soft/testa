import { describe, expect, it } from "vitest";
import { getRecipe } from "../../../../src/workflows/funnel-crawl/crawler/action-recipes.js";
import type {
  PageSnapshot,
  PageSnapshotElement,
} from "../../../../src/workflows/funnel-crawl/types.js";
import type { PageClassification } from "../../../../src/workflows/funnel-crawl/crawler/page-classifier.js";

function el(overrides: Partial<PageSnapshotElement>): PageSnapshotElement {
  return {
    tag: "button",
    type: null,
    text: "",
    href: null,
    name: null,
    placeholder: null,
    required: false,
    selector: "button.x",
    aboveFold: true,
    ...overrides,
  };
}

function snap(elements: readonly PageSnapshotElement[]): PageSnapshot {
  return {
    title: "",
    headings: [],
    bodyText: "",
    elements,
    forms: [],
    links: [],
  };
}

const landingClassification: PageClassification = {
  pageType: "landing",
  confidence: 0.5,
  signals: [],
};

describe("getRecipe — ecommerce buy walk", () => {
  it("returns checkout click when a Checkout button is present (priority 1)", () => {
    const result = getRecipe(
      snap([
        el({ text: "Add to cart", selector: "button.atc" }),
        el({ text: "Checkout", selector: "button.checkout" }),
      ]),
      landingClassification,
      "ecommerce",
    );
    expect(result).toHaveLength(1);
    expect(result[0]!.label).toBe("Checkout");
    expect(result[0]!.selector).toBe("button.checkout");
  });

  it("returns Add to cart click when no checkout but ATC visible (priority 2)", () => {
    const result = getRecipe(
      snap([
        el({ text: "Add to cart", selector: "button.atc" }),
        el({ text: "Read reviews", selector: "button.reviews" }),
      ]),
      landingClassification,
      "ecommerce",
    );
    expect(result).toHaveLength(1);
    expect(result[0]!.label).toBe("Add to cart");
  });

  it("matches Shopify-canonical button[name=add]", () => {
    const result = getRecipe(
      snap([
        el({ text: "", name: "add", selector: 'form button[name="add"]' }),
      ]),
      landingClassification,
      "ecommerce",
    );
    expect(result).toHaveLength(1);
    expect(result[0]!.label).toBe("Add to cart");
  });

  it("matches Lithuanian Pirkti / Krepšelis", () => {
    const result = getRecipe(
      snap([el({ text: "Pirkti", selector: "button.pirkti" })]),
      landingClassification,
      "ecommerce",
    );
    expect(result).toHaveLength(1);
    expect(result[0]!.label).toBe("Pirkti");
  });

  it("matches Atsiskaityti (Lithuanian checkout)", () => {
    const result = getRecipe(
      snap([
        el({ text: "Pirkti", selector: "button.pirkti" }),
        el({ text: "Atsiskaityti", selector: "a.checkout" }),
      ]),
      landingClassification,
      "ecommerce",
    );
    expect(result[0]!.label).toBe("Atsiskaityti");
  });

  it("Checkout takes priority over ATC only in ecommerce mode (funnel mode goes through normal recipe)", () => {
    // In funnel mode, both ATC and Checkout exist in CTA_PRIORITY so findBestCta
    // returns checkout (score 100 for "checkout"). In ecommerce mode, the buy-walk
    // recipe makes the priority explicit and the FIRST match (checkout) wins —
    // same outcome on this snapshot, but the buy-walk path is deterministic and
    // doesn't depend on universal CTA scoring.
    const ecomResult = getRecipe(
      snap([
        el({ text: "Add to cart", selector: "button.atc" }),
        el({ text: "Checkout", selector: "button.checkout" }),
      ]),
      landingClassification,
      "ecommerce",
    );
    expect(ecomResult[0]!.selector).toBe("button.checkout");
  });

  it("falls through to page-type recipe when no buy/checkout button matches", () => {
    // Truly inert text — no CTA pattern matches in any mode. Buy-walk
    // returns []; landing recipe's findBestCta returns null; final []
    const result = getRecipe(
      snap([el({ text: "Lorem ipsum dolor", selector: "button.x" })]),
      landingClassification,
      "ecommerce",
    );
    expect(result).toHaveLength(0);
  });
});
