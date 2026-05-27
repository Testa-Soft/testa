/**
 * Pure function that merges a `RawPageRecord` with an optional Haiku
 * classification into a fully-enriched `PageRecord` plus
 * `SectionIndexEntry[]`. No I/O, no allocation side effects other than
 * the shared {@link SemanticSlugAllocator} the caller supplies.
 *
 * Merge contract:
 *
 *   - **LLM output absent / null** → full fallback path:
 *     * `pageRole` from URL heuristic
 *     * per-section `sectionRole` from detector role/tag
 *     * per-section `hook` from heading/label/seq
 *     * page `classifiedBy: "fallback"`, every section `"fallback"`
 *
 *   - **LLM output present but missing some sections** (by `sectionSeq`)
 *     → mixed path:
 *     * `pageRole` from LLM
 *     * sections covered by LLM → `classifiedBy: "haiku"`
 *     * sections NOT covered → fallback, `classifiedBy: "fallback"`
 *     * page `classifiedBy: "haiku-partial"`
 *
 *   - **LLM output present and covers every section** → happy path:
 *     * `pageRole` from LLM
 *     * every section from LLM, `classifiedBy: "haiku"`
 *     * page `classifiedBy: "haiku"`
 *
 * The collision allocator is shared across a whole run (passed in by
 * the caller) so two different pages that both produce `home/hero__cta`
 * get distinct suffixes (`home/hero__cta`, `home/hero__cta-2`).
 *
 * Per the user's explicit choice this session: fallback slugs are
 * derived from the raw section's `label` / `headingText` / `tag` /
 * `role` / `url` — there is no second LLM call when the primary call
 * fails. That keeps the workflow fully deterministic on the unhappy
 * path and makes the fallback trivially testable.
 */
import {
  type PageRecord,
  type RawPageRecord,
  type RawSectionRecord,
  type SectionIndexEntry,
  type SectionRecord,
} from "../schemas.js";
import {
  SemanticSlugAllocator,
  toSemanticSegment,
} from "./semantic-slug.js";
import {
  PAGE_ROLE_MAX_LEN,
  SECTION_ROLE_MAX_LEN,
  HOOK_MAX_LEN,
} from "../schemas.js";
import type { ClassifyLlmPage } from "./llm-schemas.js";

/** Fallback page role derived from the URL's last path segment. */
export function derivePageRoleFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const last = segments[segments.length - 1] ?? "home";
    // Go straight through `toSemanticSegment` — it preserves hyphens
    // and underscores, so `Pricing-Plans` stays `pricing-plans` rather
    // than being collapsed to `pricing_plans` by `safeSlug`.
    return toSemanticSegment(last, PAGE_ROLE_MAX_LEN) ?? "home";
  } catch {
    return "home";
  }
}

/** Fallback section role — heading-derived heuristic, then tag/role. */
export function deriveSectionRoleFromLabel(section: RawSectionRecord): string {
  const label = section.label?.toLowerCase() ?? "";
  const heading = section.headingText?.toLowerCase() ?? "";
  const haystack = `${label} ${heading}`;

  // Ordered list of (pattern, role) tuples. First match wins. Kept
  // small + readable — the LLM does the heavy lifting on the happy path.
  const heuristics: ReadonlyArray<readonly [RegExp, string]> = [
    [/\bhero\b|\bmain\b|\bbanner\b/, "hero"],
    [/\bhow.?it.?works\b|\bprocess\b|\bsteps?\b/, "how_it_works"],
    [/\bfeatures?\b|\bbenefits?\b|\bwhy\b/, "features"],
    [/\btestimonial|\breview|\bquote|\bratings?\b/, "testimonials"],
    [/\bpricing\b|\bplans?\b|\bcost\b/, "pricing"],
    [/\bfaq\b|\bfrequently/, "faq"],
    [/\bcta\b|\bcall.?to.?action\b|\bget.?started\b/, "cta_banner"],
    [/\bfooter\b|\bcopyright\b/, "footer"],
    [/\bnav(igation)?\b|\bmenu\b|\bheader\b/, "nav"],
    [/\bstats?\b|\bnumbers?\b|\bmetrics?\b/, "stats"],
    [/\blogos?\b|\bpartners?\b|\bclients?\b|\bfeatured.?in\b/, "logos"],
    [/\bcompare|\bvs\b/, "comparison"],
    [/\bform\b|\bsign.?up\b|\bsubscribe\b|\bcontact\b/, "form"],
    [/\bgallery\b|\bphotos?\b|\bimages?\b/, "gallery"],
  ];

  for (const [pattern, role] of heuristics) {
    if (pattern.test(haystack)) return role;
  }

  // Generic HTML section/div tags carry no useful signal — collapse to
  // "content" rather than surfacing tag names that aren't part of the
  // canonical vocabulary.
  return "content";
}

/** Fallback hook — heading text, then label, then seq. */
export function deriveHookFromLabel(section: RawSectionRecord): string {
  const source =
    section.headingText ?? section.label ?? `seq-${section.seq}`;
  return (
    toSemanticSegment(source, HOOK_MAX_LEN) ??
    toSemanticSegment(`seq-${section.seq}`, HOOK_MAX_LEN) ??
    "seq"
  );
}

export interface ApplyClassificationResult {
  readonly page: PageRecord;
  readonly indexEntries: readonly SectionIndexEntry[];
  /**
   * Number of sections for which we used the fallback heuristic even
   * though an LLM page classification was supplied. Non-zero here +
   * non-null `llmPage` → page is marked `"haiku-partial"`.
   */
  readonly fallbackSectionCount: number;
}

/**
 * Merge a raw page with an optional LLM classification.
 *
 * - `rawPage`  — the crawler's raw output
 * - `llmPage`  — `null` if the classify-page call failed or returned
 *                the empty fallback; otherwise the parsed Haiku output
 * - `allocator` — run-scoped `SemanticSlugAllocator` the caller threads
 *                 across pages for collision handling
 */
export function applyClassification(
  rawPage: RawPageRecord,
  llmPage: ClassifyLlmPage | null,
  allocator: SemanticSlugAllocator,
): ApplyClassificationResult {
  const llmSectionBySeq = new Map<number, ClassifyLlmPage["sections"][number]>();
  if (llmPage) {
    for (const s of llmPage.sections) {
      llmSectionBySeq.set(s.sectionSeq, s);
    }
  }

  // Decide the page role. We sanitize LLM output defensively — the
  // Zod schema already restricted it to the fixed vocab, so this is
  // belt-and-braces for reserved-name edge cases.
  const llmPageRole = llmPage
    ? toSemanticSegment(llmPage.pageRole, PAGE_ROLE_MAX_LEN)
    : null;
  const pageRole = llmPageRole ?? derivePageRoleFromUrl(rawPage.url);

  const enrichedSections: SectionRecord[] = [];
  const indexEntries: SectionIndexEntry[] = [];
  let fallbackSectionCount = 0;

  for (const section of rawPage.sections) {
    const llmSection = llmSectionBySeq.get(section.seq);

    // Primary: take LLM output if present and both fields sanitize OK.
    let sectionRole: string | null = null;
    let hook: string | null = null;
    let source: "haiku" | "fallback" = "fallback";

    if (llmSection) {
      const sRole = toSemanticSegment(
        llmSection.sectionRole,
        SECTION_ROLE_MAX_LEN,
      );
      const sHook = toSemanticSegment(llmSection.hook, HOOK_MAX_LEN);
      if (sRole !== null && sHook !== null) {
        sectionRole = sRole;
        hook = sHook;
        source = "haiku";
      }
    }

    // Fallback: derive from label/heading/tag.
    if (sectionRole === null || hook === null) {
      sectionRole = deriveSectionRoleFromLabel(section);
      hook = deriveHookFromLabel(section);
      source = "fallback";
    }

    // Allocator may still reject the combo (e.g. segments with zero
    // usable alnum content after sanitization). In that rare case we
    // final-fall-back to seq-based segments which are guaranteed valid.
    let semanticSlug = allocator.allocate({ pageRole, sectionRole, hook });
    if (semanticSlug === null) {
      const fallbackRole = "content";
      const fallbackHook = `seq-${section.seq}`;
      semanticSlug = allocator.allocate({
        pageRole,
        sectionRole: fallbackRole,
        hook: fallbackHook,
      });
      sectionRole = fallbackRole;
      hook = fallbackHook;
      source = "fallback";
    }

    // `allocator.allocate` can still return null if even the seq-based
    // combo collides past the 10_000 cap — functionally impossible in
    // a real run, but we don't want an unchecked null here.
    if (semanticSlug === null) {
      semanticSlug = `${pageRole}/content__seq-${section.seq}`;
      source = "fallback";
    }

    if (source === "fallback") fallbackSectionCount++;

    const enriched: SectionRecord = {
      ...section,
      sectionRole,
      hook,
      semanticSlug,
      classifiedBy: source,
    };
    enrichedSections.push(enriched);

    const entry: SectionIndexEntry = {
      semanticSlug,
      runId: "",
      pageSeq: rawPage.seq,
      pageRole,
      pageUrl: rawPage.url,
      sectionSeq: section.seq,
      sectionRole,
      hook,
      label: section.label,
      ...(section.headingText !== undefined
        ? { headingText: section.headingText }
        : {}),
      bounds: section.bounds,
      screenshotPath: section.screenshotPath,
      screenshotAbsolutePath: section.screenshotAbsolutePath,
      sizeBytes: section.sizeBytes,
      classifiedBy: source,
    };
    indexEntries.push(entry);
  }

  // When the page has no detected sections (e.g. dynamically-rendered results
  // pages, canvas-heavy layouts, or pages that don't meet the size thresholds
  // in the section detector), add a synthetic full-page fallback entry so the
  // page is represented in the section index.
  //
  // The synthetic entry uses the full-page screenshot as its image. This
  // means a test idea targeted at "the results page" can be matched to this
  // entry by the section matcher, and the variation generator will render the
  // mockup over the full-page screenshot — correct behaviour when no specific
  // section was captured.
  if (indexEntries.length === 0) {
    const titleHook =
      toSemanticSegment(rawPage.title, HOOK_MAX_LEN) ??
      toSemanticSegment(`seq-${rawPage.seq}`, HOOK_MAX_LEN) ??
      "full-page";

    let syntheticSlug = allocator.allocate({
      pageRole,
      sectionRole: "content",
      hook: titleHook,
    });
    if (syntheticSlug === null) {
      syntheticSlug = allocator.allocate({
        pageRole,
        sectionRole: "content",
        hook: `seq-${rawPage.seq}`,
      });
    }
    if (syntheticSlug === null) {
      // Last-resort: bypass allocator — guaranteed unique by page seq
      syntheticSlug = `${pageRole}/content__seq-${rawPage.seq}`;
    }

    const syntheticEntry: SectionIndexEntry = {
      semanticSlug: syntheticSlug,
      runId: "",
      pageSeq: rawPage.seq,
      pageRole,
      pageUrl: rawPage.url,
      sectionSeq: 1,
      sectionRole: "content",
      hook: titleHook,
      label: rawPage.title,
      ...(rawPage.title ? { headingText: rawPage.title } : {}),
      // Zero bounds — this is a full-page fallback, not a cropped section.
      // The variation generator uses screenshotAbsolutePath only; bounds are
      // unused during image generation.
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      screenshotPath: rawPage.fullPageScreenshot,
      screenshotAbsolutePath: rawPage.fullPageScreenshotAbsolutePath,
      sizeBytes: rawPage.fullPageSizeBytes,
      classifiedBy: "fallback",
    };

    indexEntries.push(syntheticEntry);
    // Note: we do NOT push to enrichedSections — the page record keeps
    // sections:[] (accurate: no DOM sections were detected). The synthetic
    // entry lives only in the sectionIndex and is invisible to the page
    // section count in the manifest.
  }

  // Decide the page-level classifiedBy marker.
  //   - no llmPage                               → "fallback"
  //   - llmPage + every section from LLM         → "haiku"
  //   - llmPage + at least 1 section fallback    → "haiku-partial"
  //   - llmPage + 0 sections                     → "haiku" (vacuously)
  let pageClassifiedBy: PageRecord["classifiedBy"];
  if (llmPage === null) {
    pageClassifiedBy = "fallback";
  } else if (fallbackSectionCount === 0) {
    pageClassifiedBy = "haiku";
  } else {
    pageClassifiedBy = "haiku-partial";
  }

  const page: PageRecord = {
    ...rawPage,
    sections: enrichedSections,
    pageRole,
    classifiedBy: pageClassifiedBy,
  };

  return { page, indexEntries, fallbackSectionCount };
}
