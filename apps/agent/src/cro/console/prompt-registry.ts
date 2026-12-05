/**
 * Prompt registry — single source of truth for the prompts colleagues can
 * tune from the operator console.
 *
 * Each entry has a stable name (e.g. `insights.system`) and a canonical
 * fallback string. At runtime, `getPrompt(name)` returns the override when
 * one exists in `prompt_overrides`, else the canonical.
 *
 * The cache is a sync `Map` populated at CRO boot via `refreshPromptCache()`
 * and re-warmed on every PUT/DELETE through the prompt routes. Consumers
 * call `getPrompt()` synchronously — no DB hit per LLM call.
 *
 * Important: this only covers the *system* / persona prompts. Builder
 * functions in `shared/prompts.ts` that compose dynamic data are not
 * overridable through this registry — they call into the registry for
 * their system prompt and assemble the user payload as before.
 */

import {
  ANALYSIS_SYSTEM_INSTRUCTION,
  SYNTHESIS_SYSTEM_INSTRUCTION,
  ITERATE_SYSTEM_INSTRUCTION,
  OBSERVATION_SYSTEM_INSTRUCTION,
  OUTCOME_WIN_SYSTEM,
  OUTCOME_LOSS_SYSTEM,
  OUTCOME_INCONCLUSIVE_SYSTEM,
} from "../shared/prompts.js";
import { buildCrawlerSystemPrompt } from "../../workflows/funnel-crawl/agent-prompt.js";
import { promptOverrideRepo, type Db } from "../shared/db.js";
import { createLogger } from "../../logger.js";

const log = createLogger("prompt-registry");

/**
 * The two `*_SYSTEM` constants below originally lived inline in the agent
 * files. Pulling them up here is the *only* registry-side requirement —
 * the agents themselves switch to `getPrompt("...")` and the legacy local
 * constants are removed in the same commit.
 */
const EVIDENCE_STANDARD = `

Evidence standard:
- Report what the observations and screenshots directly support. Do not invent metrics, percentages, or user-behavior claims you cannot verify.
- We do NOT know the real conversion rate of this site unless a baseline is explicitly provided. Speak in directional, observed-problem terms — never in fabricated revenue-loss terms ("losing 30% of users", "+15% CR", "$30K MRR uplift").
- Frame improvement suggestions as hypotheses, not predictions of outcome.
- Use measured, peer-practitioner language proportionate to the evidence. Forbidden words: hemorrhaging, bleeding, killing, destroying, punishing, decimating, catastrophic, dying, broken, terrible, awful, horrendous, disaster. Allowed framing: "creating friction", "reducing trust", "limiting basket size", "may be suppressing conversion".
- Industry-knowledge speculation is welcome when clearly framed as such, but do not attach specific numbers to it.
- Empty findings are valid output — do not pad.`;

const INSIGHTS_SYSTEM_CANONICAL =
  "You are a world-class CRO Strategist and Business Consultant. You specialize in heuristic analysis, design system review, and copywriting assessment. Respond with structured JSON only." +
  EVIDENCE_STANDARD;

const ROADMAP_SYSTEM_CANONICAL =
  "You are a world-class CRO Strategist and Business Consultant. You specialize in A/B testing roadmaps, conversion optimization, competitive analysis, and business growth strategy. Respond with structured JSON only." +
  EVIDENCE_STANDARD;

export interface PromptDefinition {
  /** Stable id used by the registry, the override table, and the API. */
  readonly name: string;
  /** Human label shown in the console. */
  readonly label: string;
  /** Which pipeline stage uses this prompt. */
  readonly stage: string;
  /** One-line description for the editor sidebar. */
  readonly description: string;
  /** Canonical content. Returned when no override is set. */
  readonly canonical: string;
}

/**
 * Catalog of overridable prompts. Adding a new entry here + replacing the
 * direct constant import in the consumer is enough to make a prompt tunable.
 */
const CATALOG: readonly PromptDefinition[] = [
  {
    name: "observation.system",
    label: "Visual Analyst — system",
    stage: "visual-analysis",
    description:
      "Persona for per-page visual analysis. Sets the voice of every page observation.",
    canonical: OBSERVATION_SYSTEM_INSTRUCTION,
  },
  {
    name: "synthesis.system",
    label: "Test Synthesizer — system",
    stage: "test-synthesizer",
    description:
      "Persona for synthesizing the overall assessment, critical issues, and test ideas from observations.",
    canonical: SYNTHESIS_SYSTEM_INSTRUCTION,
  },
  {
    name: "insights.system",
    label: "Insights Aggregator — system",
    stage: "insights-aggregator",
    description:
      "Persona for heuristic scores, copywriting, design system, and business model analysis.",
    canonical: INSIGHTS_SYSTEM_CANONICAL,
  },
  {
    name: "roadmap.system",
    label: "Roadmap / Competitive / Decision Tree — system",
    stage: "decision-tree",
    description:
      "Shared persona for competitive research, decision tree, and roadmap composition.",
    canonical: ROADMAP_SYSTEM_CANONICAL,
  },
  {
    name: "crawler.system",
    label: "Crawler Agent Loop — system",
    stage: "crawl",
    description:
      "Instructions for the funnel-crawl agent loop (Playwright + tools). Drives which pages get visited and what counts as a stop condition.",
    canonical: buildCrawlerSystemPrompt(),
  },
  {
    name: "analysis.system",
    label: "Analysis (legacy upload mode) — system",
    stage: "analysis",
    description:
      "Persona for the upload-mode analyze flow. Used when colleagues paste screenshots directly.",
    canonical: ANALYSIS_SYSTEM_INSTRUCTION,
  },
  {
    name: "iterate.system",
    label: "Iterate — system",
    stage: "iterate",
    description: "Persona for the 'iterate on a test idea' refinement flow.",
    canonical: ITERATE_SYSTEM_INSTRUCTION,
  },
  {
    name: "outcome.win.system",
    label: "Outcome (win) — system",
    stage: "outcome",
    description: "Persona for analyzing winning A/B test outcomes.",
    canonical: OUTCOME_WIN_SYSTEM,
  },
  {
    name: "outcome.loss.system",
    label: "Outcome (loss) — system",
    stage: "outcome",
    description: "Persona for analyzing losing A/B test outcomes.",
    canonical: OUTCOME_LOSS_SYSTEM,
  },
  {
    name: "outcome.inconclusive.system",
    label: "Outcome (inconclusive) — system",
    stage: "outcome",
    description: "Persona for analyzing inconclusive A/B test outcomes.",
    canonical: OUTCOME_INCONCLUSIVE_SYSTEM,
  },
] as const;

const CATALOG_BY_NAME: ReadonlyMap<string, PromptDefinition> = new Map(
  CATALOG.map((p) => [p.name, p]),
);

const overrideCache: Map<string, string> = new Map();

/** Names that the registry knows how to resolve. */
export type PromptName = string;

export function listPromptDefinitions(): readonly PromptDefinition[] {
  return CATALOG;
}

export function getPromptDefinition(name: string): PromptDefinition | undefined {
  return CATALOG_BY_NAME.get(name);
}

/**
 * Return the active prompt content — override if one is cached, else
 * canonical. Falls back to canonical for unknown names so misspellings
 * surface as "behaves like the original" rather than runtime errors.
 */
export function getPrompt(name: string): string {
  const override = overrideCache.get(name);
  if (override !== undefined) return override;
  const def = CATALOG_BY_NAME.get(name);
  if (def) return def.canonical;
  log.warn({ name }, "getPrompt() called with unknown name — returning empty string");
  return "";
}

/** Bypass the override cache. Useful for diff views in the editor. */
export function getCanonicalPrompt(name: string): string {
  return CATALOG_BY_NAME.get(name)?.canonical ?? "";
}

export function hasOverride(name: string): boolean {
  return overrideCache.has(name);
}

/** Hot-load the override cache from the DB. Call once at boot + on every write. */
export async function refreshPromptCache(db: Db): Promise<void> {
  try {
    const rows = await promptOverrideRepo.listAll(db);
    overrideCache.clear();
    for (const row of rows) {
      overrideCache.set(row.name, row.content);
    }
    log.info({ count: rows.length }, "prompt override cache refreshed");
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "prompt override cache refresh failed — falling back to canonical",
    );
  }
}

/** Test-only — preload the cache without hitting Postgres. */
export function _setOverrideForTest(name: string, content: string | null): void {
  if (content === null) overrideCache.delete(name);
  else overrideCache.set(name, content);
}
