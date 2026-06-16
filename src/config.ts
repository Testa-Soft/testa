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
  /**
   * Gemini idea-generation model. Only consumed when CRO_PROVIDER=gemini.
   * Defaults to `gemini-3.5-flash` (the strongest model in the Vertex
   * Express catalog). Point at `gemini-3.1-pro` here once Pro is
   * provisioned via the service-account path.
   */
  geminiIdeaGen: process.env["MODEL_GEMINI_IDEAGEN"] ?? "gemini-3.5-flash",
  /**
   * Gemini roadmap model. Only consumed when CRO_PROVIDER=gemini. Defaults
   * to `gemini-3.5-flash`. Bump to `gemini-3.1-pro` here once provisioned.
   */
  geminiRoadmap: process.env["MODEL_GEMINI_ROADMAP"] ?? "gemini-3.5-flash",
  /**
   * Backup Gemini model. `generateWithGeminiVertex` retries the whole call
   * with this model when the primary (idea-gen / roadmap / default) fails
   * — covers a model being throttled, overloaded, or retired. Kept on a
   * known-good 3.x snapshot, deliberately NOT the same as the primary.
   */
  geminiBackup:
    process.env["MODEL_GEMINI_BACKUP"] ?? "gemini-3-flash-preview",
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

/**
 * Translate a public Anthropic model id (e.g. `claude-sonnet-4-5-20250929`)
 * to a Bedrock cross-region inference profile id
 * (e.g. `eu.anthropic.claude-sonnet-4-5-20250929-v1:0`).
 *
 * Idempotent — already-translated ids pass through untouched. The region
 * prefix follows `BEDROCK_REGION`: `eu-*` → "eu", `us-*` → "us", anything
 * else falls back to "eu" (where the EU account is provisioned).
 */
export function bedrockModelId(model: string): string {
  if (
    model.startsWith("eu.anthropic.") ||
    model.startsWith("us.anthropic.") ||
    model.startsWith("apac.anthropic.")
  ) {
    return model;
  }
  if (model.startsWith("anthropic.")) return model;

  const region = process.env["BEDROCK_REGION"]?.trim() ?? "eu-central-1";
  const prefix = region.startsWith("us")
    ? "us"
    : region.startsWith("ap")
      ? "apac"
      : "eu";
  return `${prefix}.anthropic.${model}-v1:0`;
}

// ── CRO pipeline tunables ────────────────────────────────────────────────────

export const CRO = {
  /** Default page cap for a single audit crawl. */
  maxPagesDefault: numEnv("CRO_MAX_PAGES_DEFAULT", 50),
  /** Browser viewport for crawl screenshots. */
  viewportWidth: numEnv("CRO_VIEWPORT_WIDTH", 1440),
  viewportHeight: numEnv("CRO_VIEWPORT_HEIGHT", 1080),
  /** dHash threshold for treating two pages as duplicates (0–64). */
  dedupHashThreshold: numEnv("CRO_DEDUP_HASH_THRESHOLD", 5),
  /**
   * Extended thinking token budget for the test-synthesizer call.
   *
   * When > 0, Claude thinks for up to this many tokens before generating
   * test ideas — it evaluates and discards obvious options, resulting in
   * more non-obvious, higher-signal hypotheses. Minimum 1024 (Anthropic
   * enforced). Recommended: 8000.
   *
   * REQUIREMENT: Needs LLM_PROVIDER=direct (Anthropic public API).
   * Bedrock does not expose the thinking parameter in this SDK version.
   * Set to 0 (default) to disable and keep the standard generation path.
   */
  synthesisThinkingBudget: numEnv("CRO_SYNTHESIS_THINKING_BUDGET", 0),
} as const;

// ── Cross-provider fallback ──────────────────────────────────────────────────

export const FALLBACK = {
  /**
   * When true, `generateWithClaude` falls back to Gemini-via-Vertex
   * after Claude exhausts its retry budget on a retryable failure
   * (rate_limit / overloaded / timeout). Default off — flip on during
   * an incident when Bedrock + retries aren't enough headroom.
   */
  enabled: process.env["LLM_FALLBACK_ENABLED"] === "true",
  /**
   * Default Gemini analytical model — used by the cross-provider fallback
   * path AND as the per-call default for any CRO step that doesn't pass an
   * explicit `geminiModel` (analysis / iterate / outcome). The POC ran
   * those steps on `gemini-3.1-flash-lite-preview`, so that's the default.
   */
  geminiModel:
    process.env["MODEL_GEMINI_FALLBACK"] ??
    process.env["MODEL_GEMINI_FLASH"] ??
    "gemini-3.5-flash",
} as const;

// ── CRO provider override ────────────────────────────────────────────────────

/**
 * Top-level provider switch for every CRO analytical call (synthesizer,
 * insights, competitive, decision-tree, retries). When set to `gemini`,
 * `generateWithClaude` short-circuits and routes directly to
 * Gemini-via-Vertex — no Claude attempt, no fallback. Default `claude`
 * preserves the existing Bedrock/Anthropic path. Lets us A/B the same
 * prompts + same screenshots across providers without code changes:
 * just flip the env and restart.
 *
 * Reads CRO_PROVIDER first (the Fly secret convention), falls back to
 * CRO_LLM_PROVIDER (the local docker-compose convention) so both
 * environments work without renaming. Either env var set to "gemini"
 * flips the switch.
 */
export const CRO_PROVIDER = (
  process.env["CRO_PROVIDER"] === "gemini" ||
  process.env["CRO_LLM_PROVIDER"] === "gemini"
    ? "gemini"
    : "claude"
) as "claude" | "gemini";

// ── Variation generator tunables ─────────────────────────────────────────────

export const VARIATION = {
  /**
   * Max concurrent image generation calls per batch. Lower values trade
   * throughput for per-call latency under congestion — image-gen endpoints
   * throttle hard at peak, and unbounded parallelism backs up worse than
   * a small cap. Default 2.
   */
  concurrency: numEnv("VARIATION_GENERATION_CONCURRENCY", 2),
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
