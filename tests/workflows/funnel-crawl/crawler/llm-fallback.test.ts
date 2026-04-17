import { describe, it, expect } from "vitest";
import { selectPrompt } from "../../../../src/workflows/funnel-crawl/crawler/llm-fallback.js";

// ─── selectPrompt ───

describe("selectPrompt", () => {
  it("maps quiz → funnel prompt", () => {
    const prompt = selectPrompt("quiz");
    expect(prompt).toContain("move FORWARD through the funnel");
    expect(prompt).toContain("BOTH selecting an option AND clicking Continue/Next");
  });

  it("maps form → funnel prompt", () => {
    const prompt = selectPrompt("form");
    expect(prompt).toContain("move FORWARD through the funnel");
  });

  it("maps interstitial → funnel prompt", () => {
    const prompt = selectPrompt("interstitial");
    expect(prompt).toContain("move FORWARD through the funnel");
  });

  it("maps landing → landing prompt", () => {
    const prompt = selectPrompt("landing");
    expect(prompt).toContain("identify the main CTA or distinct navigable sections");
    expect(prompt).toContain("links");
  });

  it("maps checkout → checkout prompt", () => {
    const prompt = selectPrompt("checkout");
    expect(prompt).toContain("checkout and payment pages");
    expect(prompt).toContain("credit card fields");
  });

  it("maps pricing → checkout prompt", () => {
    const prompt = selectPrompt("pricing");
    expect(prompt).toContain("checkout and payment pages");
  });

  it("defaults unknown to funnel prompt", () => {
    const prompt = selectPrompt("unknown");
    expect(prompt).toContain("move FORWARD through the funnel");
  });

  it("defaults undefined to funnel prompt", () => {
    const prompt = selectPrompt(undefined);
    expect(prompt).toContain("move FORWARD through the funnel");
  });
});

// ─── Prompt content assertions ───

describe("prompt content", () => {
  it("funnel prompt contains the BOTH option+Continue instruction", () => {
    const prompt = selectPrompt("quiz");
    expect(prompt).toContain(
      "BOTH selecting an option AND clicking Continue/Next, return BOTH as separate click actions",
    );
  });

  it("funnel prompt only uses click and fill action types", () => {
    const prompt = selectPrompt("quiz");
    expect(prompt).toContain('"click"');
    expect(prompt).toContain('"fill"');
    expect(prompt).toContain('NEVER use "branch" or "advance"');
  });

  it("landing prompt references links section", () => {
    const prompt = selectPrompt("landing");
    expect(prompt).toContain('selectors from the "links" section');
  });

  it("checkout prompt tells LLM not to fill payment details", () => {
    const prompt = selectPrompt("checkout");
    expect(prompt).toContain("Do NOT fill payment details");
  });

  it("all prompts include test email", () => {
    // funnel + landing prompts include test email; checkout doesn't need it
    const funnel = selectPrompt("quiz");
    const landing = selectPrompt("landing");
    // Both should contain an email-like pattern
    expect(funnel).toMatch(/@/);
    expect(landing).toMatch(/@/);
  });

  it("all prompts include response format with reasoning field", () => {
    for (const pt of ["quiz", "landing", "checkout", undefined] as const) {
      const prompt = selectPrompt(pt);
      expect(prompt).toContain("reasoning");
      expect(prompt).toContain("isTerminal");
      expect(prompt).toContain("pageType");
      expect(prompt).toContain("actions");
    }
  });
});
