/**
 * `classifyPage` — one Haiku structured-output call per page.
 *
 * Takes a raw page (as produced by the crawl-funnel step), serializes
 * its text-level content into a compact JSON blob, and asks Haiku to
 * return a canonical `pageRole` plus a `{sectionSeq, sectionRole, hook}`
 * entry for every raw section the page has.
 *
 * Pure text input — no screenshots, no vision. That's ~10x cheaper and
 * faster than a vision call, and the scouts' own analysis shows that
 * heading + label text is almost always enough to infer structure.
 *
 * Uses the shared `runScout` retry harness so classification inherits:
 *   - Exponential backoff on 429/529
 *   - `warnOnce` loud-fail on silent failures (no-tool-block,
 *     schema-parse, caught-error, retries-exhausted)
 *   - Empty-fallback contract: NEVER throws, always resolves to a
 *     `ClassifyLlmPage` shape. A `null`-equivalent "no LLM signal"
 *     is expressed by returning the sentinel {@link emptyClassifyLlmPage}
 *     so `applyClassification` can detect it and switch to full fallback.
 *
 * The caller (`classify-sections-step.ts`) decides whether to treat the
 * returned value as "real LLM output" or "fallback trigger" by
 * reference-comparing against the empty sentinel before merging.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { RawPageRecord, RawSectionRecord } from "../schemas.js";
import {
  runScout,
  type ScoutSpec,
  type RunScoutOptions,
} from "../llm/run-scout.js";
import {
  CLASSIFY_PAGE_TOOL_INPUT_SCHEMA,
  ClassifyLlmPageSchema,
  PAGE_ROLE_VOCAB,
  SECTION_ROLE_VOCAB,
  emptyClassifyLlmPage,
  type ClassifyLlmPage,
} from "./llm-schemas.js";

export const CLASSIFY_PAGE_TOOL_NAME = "classify_page";

export const CLASSIFY_PAGE_SYSTEM_PROMPT = `You are a page structure classifier for marketing and product websites. Your ONLY job is to assign canonical labels to a page and its sections.

You will receive ONE page at a time with:
- url + title + pageType (raw hint from the crawler)
- a list of sections, each with a sequence number, label, heading text, and tag

Return:
- pageRole: exactly one of ${PAGE_ROLE_VOCAB.join(", ")}
- sections: an entry { sectionSeq, sectionRole, hook } for every section you can classify
  - sectionRole: exactly one of ${SECTION_ROLE_VOCAB.join(", ")}
  - hook: short lowercase slug (a-z, 0-9, _, -) capturing the section's distinctive content angle (e.g. "free_trial", "lab_test_flow", "money_back"). 1-60 chars. NEVER put spaces, capital letters, or punctuation.

Rules:
- sectionSeq MUST match the raw section's seq number exactly.
- If a section is too generic to classify confidently, OMIT it from the sections array. Do NOT guess.
- pageRole "other" is ALWAYS valid when nothing else fits — prefer it over guessing.
- sectionRole "other" is ALWAYS valid — same rule.
- hook should differentiate similar sections on the same page (e.g. two "features" sections → different hooks).`;

/**
 * Compact text serialization of a raw page for the classifier prompt.
 * Keeps only what's useful for structural classification; drops
 * bounds, screenshot paths, and other binary/positional junk.
 */
export interface ClassifyPageInput {
  readonly url: string;
  readonly title: string;
  readonly pageType: string;
  readonly sections: ReadonlyArray<{
    readonly seq: number;
    readonly label: string;
    readonly tag: string;
    readonly role?: string;
    readonly headingText?: string;
    readonly elementCount: number;
  }>;
}

/**
 * Shape a raw page into the minimal text-only payload we send to Haiku.
 * Exported for testability.
 */
export function toClassifyPageInput(
  rawPage: RawPageRecord,
): ClassifyPageInput {
  return {
    url: rawPage.url,
    title: rawPage.title,
    pageType: rawPage.pageType,
    sections: rawPage.sections.map(toClassifyInputSection),
  };
}

function toClassifyInputSection(s: RawSectionRecord): ClassifyPageInput["sections"][number] {
  return {
    seq: s.seq,
    label: s.label,
    tag: s.tag,
    ...(s.role !== undefined ? { role: s.role } : {}),
    ...(s.headingText !== undefined ? { headingText: s.headingText } : {}),
    elementCount: s.elementCount,
  };
}

export const classifyPageSpec: ScoutSpec<ClassifyLlmPage, ClassifyPageInput> = {
  toolName: CLASSIFY_PAGE_TOOL_NAME,
  toolDescription:
    "Classify a page's role and each of its sections with canonical slugs.",
  inputSchema: CLASSIFY_PAGE_TOOL_INPUT_SCHEMA,
  systemPrompt: CLASSIFY_PAGE_SYSTEM_PROMPT,
  schema: ClassifyLlmPageSchema,
  emptyFallback: emptyClassifyLlmPage,
  buildUserMessage: (input) =>
    `Classify this page and every listed section.\n\nPage:\n${JSON.stringify(input)}`,
  // Classification payloads are small and the LLM only has to emit a
  // compact JSON tool call; 2048 is plenty and bounds the cost.
  maxTokens: 2048,
};

/**
 * Run the classifier on one raw page. Returns a `ClassifyLlmPage` that
 * may be the empty fallback sentinel — callers should compare against
 * it before treating the result as "real LLM output". Never throws.
 */
export function classifyPage(
  rawPage: RawPageRecord,
  client: Anthropic,
  model: string,
  options: RunScoutOptions = {},
): Promise<ClassifyLlmPage> {
  const input = toClassifyPageInput(rawPage);
  return runScout(classifyPageSpec, input, client, model, options);
}

/**
 * Reference-equality check: was a classifyPage result the empty fallback
 * sentinel returned by the harness on any failure path? The sentinel is
 * a fresh object every time, so we identify it structurally: pageRole
 * "other" AND zero sections. A real Haiku response can legitimately
 * say "other" for an unknown page but will still contain section
 * classifications if any were emitted. The caller uses this to decide
 * whether to treat the page as "no LLM signal".
 *
 * Edge case: a real Haiku response could also be `{pageRole: "other",
 * sections: []}` if the model genuinely has nothing to say. In that
 * case it's functionally identical to the fallback sentinel — both
 * trigger the label-derived fallback merge, which is exactly what we
 * want.
 */
export function isClassifyFallback(result: ClassifyLlmPage): boolean {
  return result.pageRole === "other" && result.sections.length === 0;
}
