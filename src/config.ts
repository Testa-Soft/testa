/**
 * Central runtime configuration.
 *
 * One place for env-var reads, model strings, and tunable thresholds.
 * Import from here instead of hard-coding `"claude-sonnet-4-5-20250929"`
 * across the codebase — when Anthropic deprecates a snapshot, the diff
 * is one line.
 *
 * Conventions:
 *   - Every value has an env-var override and a hard-coded default.
 *   - Defaults reflect "what production runs today."
 *   - Reads happen at module load. For values that need to change at
 *     runtime, expose a getter, not a constant.
 *   - `as const` everywhere so the inferred types stay narrow.
 */

// ── LLM models ───────────────────────────────────────────────────────────────

export const MODELS = {
  /** Default model for `ClaudeClient` (the agent-loop SDK wrapper). */
  claudeDefault:
    process.env["MODEL_CLAUDE_DEFAULT"] ?? "claude-sonnet-4-5-20250929",
  /** Cheap, fast Claude used for classification + small tool loops. */
  claudeHaiku:
    process.env["MODEL_CLAUDE_HAIKU"] ?? "claude-haiku-4-5-20251001",
  /** Heavy Claude for CRO analysis / roadmap generation. */
  claudeSonnet:
    process.env["MODEL_CLAUDE_SONNET"] ?? "claude-sonnet-4-5-20250929",
  /** Gemini default — visual analysis, structured-output fallback. */
  geminiFlash: process.env["MODEL_GEMINI_FLASH"] ?? "gemini-2.5-flash",
  /**
   * Funnel-crawl agent loop model. Falls back to claudeHaiku when
   * `FUNNEL_CRAWL_MODEL` isn't set. Kept as a separate knob so we can
   * pin the crawler to a specific snapshot during regression testing.
   */
  funnelCrawl:
    process.env["FUNNEL_CRAWL_MODEL"] ??
    process.env["MODEL_CLAUDE_HAIKU"] ??
    "claude-haiku-4-5-20251001",
} as const;

// ── CRO pipeline tunables ────────────────────────────────────────────────────

export const CRO = {
  /** Default page cap for a single audit crawl. */
  maxPagesDefault: numEnv("CRO_MAX_PAGES_DEFAULT", 50),
  /** Browser viewport for crawl screenshots. */
  viewportWidth: numEnv("CRO_VIEWPORT_WIDTH", 1440),
  viewportHeight: numEnv("CRO_VIEWPORT_HEIGHT", 1080),
  /** dHash threshold for treating two pages as duplicates (0–64). */
  dedupHashThreshold: numEnv("CRO_DEDUP_HASH_THRESHOLD", 5),
} as const;

// ── External services / runtime ──────────────────────────────────────────────

export const RUNTIME = {
  port: numEnv("PORT", 3000),
  appUrl: process.env["APP_URL"] ?? "http://localhost:3000",
  isProduction: process.env["NODE_ENV"] === "production",
} as const;

// ── Internal helpers ─────────────────────────────────────────────────────────

function numEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}
