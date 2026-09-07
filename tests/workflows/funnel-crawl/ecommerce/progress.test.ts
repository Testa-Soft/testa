import { describe, expect, it } from "vitest";
import { computeProgress } from "../../../../src/workflows/funnel-crawl/ecommerce/run-ecommerce-crawl.js";

describe("computeProgress", () => {
  it("does NOT invent a checklist when no guide is supplied (site-agnostic)", () => {
    const p = computeProgress(new Set(["https://s.com/"]), ["home page"]);
    expect(p.visitedCount).toBe(1);
    expect(p.capturedTypes).toEqual(["home page"]);
    expect(p.stillSuggested).toEqual([]);
  });

  it("dedupes captured type labels", () => {
    const p = computeProgress(new Set(), ["product page", "product page", "cart"]);
    expect(p.capturedTypes.sort()).toEqual(["cart", "product page"]);
  });

  it("reports suggested-but-missing types only when a guide is injected", () => {
    const p = computeProgress(
      new Set(["https://s.com/", "https://s.com/c/shoes"]),
      ["home page", "category: shoes"],
      ["home", "category", "product", "cart", "checkout"],
    );
    // 'home' and 'category' are substring-matched in the captured labels.
    expect(p.stillSuggested).toEqual(["product", "cart", "checkout"]);
  });

  it("treats the guide as a hint, matching loosely (localized labels)", () => {
    const p = computeProgress(
      new Set(),
      ["checkout login page", "krepselis (cart)"],
      ["cart", "checkout"],
    );
    expect(p.stillSuggested).toEqual([]);
  });

  it("returns an empty guide result once all suggested types are captured", () => {
    const p = computeProgress(
      new Set(),
      ["home", "product detail", "checkout"],
      ["home", "product", "checkout"],
    );
    expect(p.stillSuggested).toEqual([]);
  });
});
