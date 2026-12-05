/**
 * URL + label slugification for human-readable, filesystem-safe screenshot paths.
 * Guarantees:
 *   - Output is lowercase
 *   - Output contains only [a-z0-9_-]
 *   - Output is never empty (falls back to "page" / "section")
 *   - Output is length-capped (default 80 chars)
 */

const DEFAULT_MAX_LEN = 80;

function sanitize(raw: string, maxLen: number): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, maxLen);
}

/** Sanitize a candidate slug with a fallback if empty. */
export function safeSlug(
  raw: string,
  fallback: string,
  maxLen = DEFAULT_MAX_LEN,
): string {
  const s = sanitize(raw, maxLen);
  return s || fallback;
}

/**
 * Turn a URL into a readable slug derived from its pathname + query.
 * Examples:
 *   https://example.com/                    → "home"
 *   https://example.com/quiz/step-1         → "quiz_step_1"
 *   https://example.com/pricing?plan=pro    → "pricing_plan_pro"
 */
export function urlToSlug(url: string, maxLen = DEFAULT_MAX_LEN): string {
  try {
    const parsed = new URL(url);
    const raw = `${parsed.pathname}${parsed.search}`.replace(/^\//, "");
    return safeSlug(raw, "home", maxLen);
  } catch {
    return safeSlug(url, "page", maxLen);
  }
}

/**
 * Turn a section label (heading text, aria-label, etc.) into a slug.
 * Fallback is "section".
 */
export function labelToSlug(label: string, maxLen = 40): string {
  return safeSlug(label, "section", maxLen);
}

/** Zero-pad a sequence number to a fixed width (default 3). */
export function seqPrefix(n: number, width = 3): string {
  return String(n).padStart(width, "0");
}

/** Combine sequence prefix + slug for a directory/file segment. */
export function seqSlug(n: number, slug: string, width = 3): string {
  return `${seqPrefix(n, width)}-${slug}`;
}

/**
 * Validate that a runId is safe to use as a directory name.
 * Throws if it contains path separators or control characters.
 */
export function assertSafeRunId(runId: string): void {
  if (!runId || typeof runId !== "string") {
    throw new Error(`Invalid runId: ${String(runId)}`);
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(runId)) {
    throw new Error(
      `Unsafe runId "${runId}": must match /^[a-zA-Z0-9._-]+$/`,
    );
  }
}

/**
 * Slugify a human-readable crawl name into a runId-safe string.
 * Uses dashes as separators (more readable than underscores for IDs).
 *
 * Examples:
 *   "Bioma Health"       → "bioma-health"
 *   "perfectbody.me/v2"  → "perfectbody-me-v2"
 *   ""                   → "crawl"
 */
export function nameToSlug(name: string, maxLen = 60): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, maxLen);
  return slug || "crawl";
}
