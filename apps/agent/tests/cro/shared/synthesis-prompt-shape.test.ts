import { describe, expect, it } from 'vitest';
import { ANALYSIS_SCHEMA_HINT } from '../../../src/cro/analysis/service.js';
import { buildSynthesisPrompt } from '../../../src/cro/shared/prompts.js';

/**
 * Two synthesis paths produce overallAssessment for the marketing-web
 * frontend:
 *
 *   - The orchestrator path (`buildSynthesisPrompt`) was stripped to a
 *     POC-style minimal prompt in 2026-05. The 4-part structure is no
 *     longer prescribed; the model emits it organically from training
 *     priors. We assert only what the prompt MUST still ask for (5 ideas,
 *     critical fixes, structured JSON) — locking the prose prescription
 *     here proved fragile and undid the creativity strip.
 *
 *   - The single-call analysis service path (`ANALYSIS_SCHEMA_HINT`) is
 *     consumed by an older endpoint that downstream parsers may still
 *     rely on. The 4-part literal contract is pinned there.
 */

const STUB_OBSERVATIONS = [
  {
    pageObservations: [
      {
        pageUrl: 'https://x.com/',
        pageTitle: 'Home',
        issues: ['weak hero copy'],
        opportunities: ['add social proof'],
        heuristicNotes: {
          usability: 'ok',
          clarity: 'weak',
          friction: 'low',
          trust: 'low',
          style: 'ok',
        },
      },
    ],
    crossPagePatterns: [],
    quickWins: [],
  },
];

describe('buildSynthesisPrompt — POC-style minimal contract', () => {
  const prompt = buildSynthesisPrompt(STUB_OBSERVATIONS, 'Test business context');

  it('asks for exactly 5 high-impact A/B test ideas', () => {
    expect(prompt).toMatch(/exactly 5 high-impact A\/B test ideas/);
  });

  it('asks for 0–3 critical fixes separated from test ideas', () => {
    expect(prompt).toMatch(/critical fixes/);
  });

  it('forces structured JSON only on the response', () => {
    expect(prompt).toMatch(/structured JSON only/);
  });

  it('threads through the business context block', () => {
    expect(prompt).toMatch(/Test business context/);
  });

  it('threads through the per-page observations as supplemental context', () => {
    // The observations should be present but framed as supplemental — the
    // screenshots remain the source of truth.
    expect(prompt).toMatch(/weak hero copy/);
    expect(prompt).toMatch(/add social proof/);
  });

  it('inlines a baseline-status guard when no analytics CR is provided', () => {
    // Without a baselineConversionRatePct, the prompt should explicitly
    // tell the model not to fabricate precise numbers.
    expect(prompt).toMatch(/No analytics-sourced baseline/);
  });
});

describe('ANALYSIS_SCHEMA_HINT — single-call path keeps the 4-part spec', () => {
  it('describes the 4-part shape on the overallAssessment field', () => {
    expect(ANALYSIS_SCHEMA_HINT).toMatch(/4 parts/i);
    expect(ANALYSIS_SCHEMA_HINT).toMatch(/headline verdict/i);
    expect(ANALYSIS_SCHEMA_HINT).toMatch(/\(1\)[^(]*\(2\)[^(]*\(3\)/);
    expect(ANALYSIS_SCHEMA_HINT).toMatch(/Fixing.*Addressing.*Prioritizing/);
    expect(ANALYSIS_SCHEMA_HINT).toMatch(/150[–\-]250 words/);
  });

  it("does not still carry the legacy 'concise co-founder style' phrasing", () => {
    expect(ANALYSIS_SCHEMA_HINT).not.toMatch(/concise co-founder style/);
  });
});
