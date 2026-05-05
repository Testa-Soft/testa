import { describe, expect, it } from "vitest";
import { buildSynthesisPrompt } from "../../../src/cro/shared/prompts.js";
import { ANALYSIS_SCHEMA_HINT } from "../../../src/cro/analysis/service.js";

/**
 * The frontend's overallAssessment parser depends on a very specific text
 * markup (see testa-marketing-web). These tests pin the spec into the
 * backend prompts so a future edit can't quietly drop the structure
 * without the test breaking.
 */

const STUB_OBSERVATIONS = [
  {
    pageObservations: [
      {
        pageUrl: "https://x.com/",
        pageTitle: "Home",
        issues: ["weak hero copy"],
        opportunities: ["add social proof"],
        heuristicNotes: {
          usability: "ok",
          clarity: "weak",
          friction: "low",
          trust: "low",
          style: "ok",
        },
      },
    ],
    crossPagePatterns: [],
    quickWins: [],
  },
];

describe("buildSynthesisPrompt — overallAssessment 4-part structure", () => {
  const prompt = buildSynthesisPrompt(STUB_OBSERVATIONS, "Test business context");

  it("declares the 4-part structure as required", () => {
    expect(prompt).toMatch(/4-PART STRUCTURE/);
  });

  it("names each of the four parts in order", () => {
    const headlineIdx = prompt.indexOf("PART 1");
    const listIdx = prompt.indexOf("PART 2");
    const diagnosisIdx = prompt.indexOf("PART 3");
    const priorityIdx = prompt.indexOf("PART 4");

    expect(headlineIdx).toBeGreaterThan(-1);
    expect(listIdx).toBeGreaterThan(headlineIdx);
    expect(diagnosisIdx).toBeGreaterThan(listIdx);
    expect(priorityIdx).toBeGreaterThan(diagnosisIdx);
  });

  it("requires the (1) (2) (3) numbering style and forbids alternatives", () => {
    expect(prompt).toContain("(1)");
    expect(prompt).toContain("(2)");
    expect(prompt).toContain("(3)");
    expect(prompt).toMatch(/NEVER\s+`1\.`/);
  });

  it("requires the priority-actions trigger words", () => {
    expect(prompt).toMatch(/Fixing.*Addressing.*Prioritizing/s);
  });

  it("specifies the word-count budget", () => {
    expect(prompt).toMatch(/150[–\-]250 words/);
  });

  it("includes a fully-formed example output to anchor the LLM cadence", () => {
    expect(prompt).toMatch(/EXAMPLE OUTPUT/i);
    // The example contains an intro label ending with a colon and a (1)... list
    expect(prompt).toMatch(/:\s*\(1\)/);
  });

  it("keeps the test-ideas + critical-fixes instructions intact", () => {
    expect(prompt).toMatch(/exactly 5 high-impact A\/B test ideas/);
    expect(prompt).toMatch(/critical fixes/);
    expect(prompt).toMatch(/Respond with structured JSON only/);
  });
});

describe("ANALYSIS_SCHEMA_HINT — single-call path mirrors the same spec", () => {
  it("describes the 4-part shape on the overallAssessment field", () => {
    expect(ANALYSIS_SCHEMA_HINT).toMatch(/4 parts/i);
    expect(ANALYSIS_SCHEMA_HINT).toMatch(/headline verdict/i);
    expect(ANALYSIS_SCHEMA_HINT).toMatch(/\(1\) \(2\) \(3\)/);
    expect(ANALYSIS_SCHEMA_HINT).toMatch(/Fixing.*Addressing.*Prioritizing/);
    expect(ANALYSIS_SCHEMA_HINT).toMatch(/150[–\-]250 words/);
  });

  it("does not still carry the legacy 'concise co-founder style' phrasing", () => {
    expect(ANALYSIS_SCHEMA_HINT).not.toMatch(/concise co-founder style/);
  });
});
