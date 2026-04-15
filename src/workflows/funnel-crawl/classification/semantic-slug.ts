/**
 * Pure semantic slug utilities for the funnel-crawl classification pipeline.
 *
 * All functions here are synchronous and free of I/O so they can be
 * exhaustively unit-tested and reused from any context (step, fallback,
 * API validation, tests).
 *
 * Canonical slug form:
 *   {pageRole}/{sectionRole}__{hook}[-N]
 *
 * Where:
 *   - `pageRole`    — e.g. "home", "pricing"
 *   - `sectionRole` — e.g. "hero", "features"
 *   - `hook`        — e.g. "free-trial-cta"
 *   - `-N`          — optional collision suffix (2, 3, …) appended by
 *                     {@link SemanticSlugAllocator}.
 *
 * The separator `__` (double underscore) is visually distinct and is
 * never produced by `safeSlug` (which only emits single `_`), so a
 * sanitized input can never collide with the separator syntax.
 */

import {
  HOOK_MAX_LEN,
  PAGE_ROLE_MAX_LEN,
  SECTION_ROLE_MAX_LEN,
  SEMANTIC_SEGMENT_RE,
  SEMANTIC_SLUG_MAX_LEN,
  SEMANTIC_SLUG_RE,
} from "../schemas.js";

/**
 * Sanitize one segment into the canonical `[a-z0-9_-]+` form while
 * preserving legitimate hyphens and underscores (unlike the more
 * aggressive `safeSlug` in storage/slug.ts which collapses every
 * non-alnum to `_`). The rules are:
 *
 *   1. lowercase
 *   2. replace control chars with `_` (so "hook\r\nname" keeps a
 *      boundary instead of collapsing to "hookname")
 *   3. replace any remaining character outside `[a-z0-9_-]` with `_`
 *   4. collapse runs of `_` (runs of `-` are preserved — user-supplied
 *      double-dash is rare and easy to read as-is)
 *   5. strip leading/trailing `_` or `-`
 *   6. length-cap to `maxLen`
 *   7. re-strip trailing `_`/`-` after the cap in case the truncation
 *      leaves one dangling
 */
function sanitizeSemanticSegment(raw: string, maxLen: number): string {
  const lowered = raw.toLowerCase();
  const controlReplaced = lowered.replace(/[\u0000-\u001f\u007f]/g, "_");
  const safeChars = controlReplaced.replace(/[^a-z0-9_-]/g, "_");
  const collapsed = safeChars.replace(/_+/g, "_");
  const trimmed = collapsed.replace(/^[_-]+|[_-]+$/g, "");
  const capped = trimmed.slice(0, maxLen);
  return capped.replace(/[_-]+$/g, "");
}

/**
 * Reserved segment names that must never appear as-is in a semantic slug.
 * Some are filesystem-reserved on Windows, others collide with the API
 * namespace or the screenshot directory layout. Any match is rewritten
 * by appending `-x` so allocator collision suffixes still behave.
 */
const RESERVED_SEGMENTS = new Set<string>([
  ".",
  "..",
  "manifest",
  "pages",
  "sections",
  "full",
  "api",
  "system",
  // Windows-reserved device names (case-insensitive — we're already
  // lowercased by `safeSlug`, so these are the only forms to worry about).
  "con",
  "nul",
  "prn",
  "aux",
]);

/**
 * Sanitize one segment (page role, section role, or hook) into the
 * canonical `[a-z0-9_-]+` form. Reserved names are rewritten rather than
 * rejected so the allocator can still produce a valid slug from hostile
 * input (the whole point is that the LLM can never cause a classification
 * failure, only a cosmetic downgrade).
 *
 * Returns the sanitized segment or `null` if the input has no usable
 * alphanumeric content at all (caller should then use the supplied
 * fallback).
 */
export function toSemanticSegment(
  raw: string | undefined | null,
  maxLen: number,
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || raw.length === 0) return null;

  const sanitized = sanitizeSemanticSegment(raw, maxLen);
  if (sanitized.length === 0) return null;

  // `sanitizeSemanticSegment` guarantees `[a-z0-9_-]+` and trimmed
  // `_`/`-` edges, but the stricter SEMANTIC_SEGMENT_RE requires the
  // first character to be alnum. Defensive re-check — should never
  // trigger in practice because the sanitizer already strips edges.
  if (!SEMANTIC_SEGMENT_RE.test(sanitized)) return null;

  // Reserved-name guard. We rewrite rather than throw because the
  // allocator already handles collisions; rewriting folds the rare
  // reserved-segment case into the same code path as "duplicate hook".
  if (RESERVED_SEGMENTS.has(sanitized)) {
    return `${sanitized.slice(0, Math.max(1, maxLen - 2))}-x`;
  }

  return sanitized;
}

/**
 * Build the canonical semantic slug (without any collision suffix).
 * Returns `null` if any segment fails to sanitize to a non-empty value
 * — callers should then substitute a fallback.
 */
export function buildSemanticSlug(input: {
  readonly pageRole: string;
  readonly sectionRole: string;
  readonly hook: string;
}): string | null {
  const pageRole = toSemanticSegment(input.pageRole, PAGE_ROLE_MAX_LEN);
  const sectionRole = toSemanticSegment(
    input.sectionRole,
    SECTION_ROLE_MAX_LEN,
  );
  const hook = toSemanticSegment(input.hook, HOOK_MAX_LEN);

  if (pageRole === null || sectionRole === null || hook === null) {
    return null;
  }

  const slug = `${pageRole}/${sectionRole}__${hook}`;
  if (slug.length > SEMANTIC_SLUG_MAX_LEN) {
    // Budget the overflow against the hook, which is the most expendable
    // segment (section/page roles are dictionary-like and should stay
    // legible).
    const overflow = slug.length - SEMANTIC_SLUG_MAX_LEN;
    const newHookLen = Math.max(1, hook.length - overflow);
    const truncatedHook = hook.slice(0, newHookLen);
    const retry = toSemanticSegment(truncatedHook, HOOK_MAX_LEN);
    if (retry === null) return null;
    return `${pageRole}/${sectionRole}__${retry}`;
  }
  return slug;
}

/**
 * Throws if the input is not a safe semantic segment matching
 * {@link SEMANTIC_SEGMENT_RE}. Used at API boundaries where we receive
 * slugs from clients and need to reject anything that couldn't have
 * come out of our own sanitizer.
 */
export function assertSafeSemanticSegment(
  value: unknown,
  segmentName: string,
): asserts value is string {
  if (typeof value !== "string") {
    throw new Error(
      `Invalid ${segmentName}: expected string, got ${typeof value}`,
    );
  }
  if (value.length === 0) {
    throw new Error(`Invalid ${segmentName}: empty string`);
  }
  if (!SEMANTIC_SEGMENT_RE.test(value)) {
    throw new Error(
      `Unsafe ${segmentName} "${value}": must match ${SEMANTIC_SEGMENT_RE}`,
    );
  }
  if (RESERVED_SEGMENTS.has(value)) {
    throw new Error(`Reserved ${segmentName} "${value}"`);
  }
}

/**
 * Throws if the input is not a canonical semantic slug matching
 * {@link SEMANTIC_SLUG_RE}. The regex already guards the overall shape;
 * we additionally check each sub-segment against the reserved list and
 * enforce the length cap.
 */
export function assertSafeSemanticSlug(
  value: unknown,
): asserts value is string {
  if (typeof value !== "string") {
    throw new Error(
      `Invalid semantic slug: expected string, got ${typeof value}`,
    );
  }
  if (value.length === 0) {
    throw new Error("Invalid semantic slug: empty string");
  }
  if (value.length > SEMANTIC_SLUG_MAX_LEN) {
    throw new Error(
      `Semantic slug "${value}" exceeds max length ${SEMANTIC_SLUG_MAX_LEN}`,
    );
  }
  if (!SEMANTIC_SLUG_RE.test(value)) {
    throw new Error(
      `Unsafe semantic slug "${value}": must match ${SEMANTIC_SLUG_RE}`,
    );
  }

  // Defense in depth: the regex is technically ambiguous for slugs that
  // contain runs of 3+ underscores (e.g. `home/hero___cta` could match
  // as sectionRole=`hero_` + hook=`cta` via backtracking, which would
  // make the split below pick a different breakpoint than the regex).
  // Reject any such run outright — canonical sanitized segments never
  // contain `__` internally.
  if (/_{3,}/.test(value)) {
    throw new Error(
      `Unsafe semantic slug "${value}": contains a run of 3+ underscores`,
    );
  }
  // Similarly the `__` separator must appear exactly once.
  const doubleUnderscoreCount = (value.match(/__/g) ?? []).length;
  if (doubleUnderscoreCount !== 1) {
    throw new Error(
      `Unsafe semantic slug "${value}": must contain exactly one "__" separator`,
    );
  }

  // Split and validate each named segment individually. The regex already
  // proves the shape, so these splits cannot throw.
  const [pageRole, rest] = value.split("/", 2) as [string, string];
  const [sectionRole, hookWithSuffix] = rest.split("__", 2) as [string, string];
  // Strip the optional `-N` suffix before reserved-name check on hook.
  const hook = hookWithSuffix.replace(/-\d+$/, "");

  if (RESERVED_SEGMENTS.has(pageRole)) {
    throw new Error(`Reserved page role "${pageRole}" in slug "${value}"`);
  }
  if (RESERVED_SEGMENTS.has(sectionRole)) {
    throw new Error(
      `Reserved section role "${sectionRole}" in slug "${value}"`,
    );
  }
  if (RESERVED_SEGMENTS.has(hook)) {
    throw new Error(`Reserved hook "${hook}" in slug "${value}"`);
  }
}

/**
 * Allocator that deduplicates semantic slugs within a single run.
 *
 * On collision it appends a numeric suffix (`-2`, `-3`, …) to the hook
 * segment. The suffix counter is global across the allocator instance
 * but keyed per base slug, so unrelated pages don't interfere with each
 * other's numbering.
 *
 * Thread-unsafe by design: the classify-sections step processes pages
 * sequentially per run, so a single allocator per run is sufficient.
 */
export class SemanticSlugAllocator {
  private readonly used = new Set<string>();
  private _collisionsResolved = 0;

  /** Number of slugs that required a `-N` suffix. */
  get collisionsResolved(): number {
    return this._collisionsResolved;
  }

  /**
   * Allocate a unique slug from the given segments. On collision the
   * hook segment receives a `-N` suffix. Returns `null` if the segments
   * cannot be sanitized into a valid slug — the caller should then fall
   * back to heuristic defaults and retry.
   */
  allocate(input: {
    readonly pageRole: string;
    readonly sectionRole: string;
    readonly hook: string;
  }): string | null {
    const base = buildSemanticSlug(input);
    if (base === null) return null;
    // Defensive final validation. Should never throw because
    // buildSemanticSlug only returns canonical forms, but cheap to assert.
    if (!SEMANTIC_SLUG_RE.test(base)) return null;

    if (!this.used.has(base)) {
      this.used.add(base);
      return base;
    }

    // Collision — walk the suffix counter until we find a free slot.
    // The upper bound is just a paranoid sanity cap; real runs won't
    // have hundreds of collisions.
    for (let n = 2; n < 10_000; n++) {
      const candidate = `${base}-${n}`;
      if (candidate.length > SEMANTIC_SLUG_MAX_LEN) return null;
      if (!this.used.has(candidate)) {
        this.used.add(candidate);
        this._collisionsResolved++;
        return candidate;
      }
    }
    return null;
  }

  /** Read-only view of the slugs this allocator has produced. */
  snapshot(): readonly string[] {
    return Array.from(this.used);
  }
}
