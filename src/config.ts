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
   * Retention window (hours) before the TTL sweep deletes audit artifacts
   * (analyses/roadmaps/feedback) and operational rows (jobs/tasks). Was a
   * hardcoded 12h, which silently deleted an audit's test ideas if the user
   * didn't generate a roadmap within half a day. Default 30 days (720h);
   * override via `CRO_RETENTION_HOURS` (e.g. 336 for 2 weeks) if DB storage
   * becomes a concern.
   */
  retentionHours: numEnv("CRO_RETENTION_HOURS", 720),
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

// ── Job queue tunables ───────────────────────────────────────────────────────

/**
 * Durable inbox job queue (`src/cro/queue/`). Audit and roadmap requests are
 * written to the `jobs` table as `pending` (the inbox), and a background
 * worker relays them into execution under a per-queue concurrency cap so N
 * simultaneous requests can't collectively blow the LLM provider's rate/token
 * limits.
 *
 * Two independent queues, each with its own cap:
 *   - `analysis` — audit + roadmap jobs (LLM-heavy).
 *   - `crawl`    — crawl jobs (browser-heavy).
 *
 * Caps are enforced per process. On a single-instance deploy (the current
 * Fly topology, where the orchestrator owns in-process background promises)
 * this is a strict global cap. For multi-instance the cap becomes per-process
 * — see `job-queue.ts` for the advisory-lock upgrade path.
 */
export const QUEUE = {
  /** Max audit + roadmap jobs running concurrently. Default 2. */
  analysisConcurrency: numEnv("ANALYSIS_QUEUE_CONCURRENCY", 2),
  /** Max crawl jobs running concurrently. Default 2. */
  crawlConcurrency: numEnv("CRAWL_QUEUE_CONCURRENCY", 2),
  /** Worker poll interval (ms) between claim sweeps. Default 2000. */
  pollMs: numEnv("QUEUE_POLL_MS", 2000),
  /**
   * A `running` job whose heartbeat is older than this is treated as owned by
   * a dead process and requeued (subject to the restart budget). Default 120s
   * — matches the prior boot-recovery threshold.
   */
  staleAfterSec: numEnv("QUEUE_STALE_AFTER_SEC", 120),
  /** Hard cap on automatic requeues of a stalled job (poison-pill guard). Default 2. */
  maxRestarts: numEnv("QUEUE_MAX_RESTARTS", 2),
  /**
   * Whether THIS process runs the queue worker. Default on. Set
   * `QUEUE_WORKER_ENABLED=false` on extra web machines when scaling out, so
   * exactly one process drains the queue and the per-process concurrency caps
   * stay a strict GLOBAL cap (otherwise N machines = N× the caps). The DB
   * inbox still coordinates safely either way via FOR UPDATE SKIP LOCKED.
   */
  workerEnabled: process.env["QUEUE_WORKER_ENABLED"] !== "false",
} as const;

// ── Failure retry / backoff ──────────────────────────────────────────────────

/**
 * Automatic backoff-retry for jobs that fail with a TRANSIENT LLM/capacity
 * error (see `isRetryableFailure`). Instead of a terminal failure, the job is
 * rescheduled `pending` with a `next_attempt_at` in the future; the queue
 * worker only picks it up once that time passes. Deterministic failures are
 * NOT retried — they'd just fail again.
 *
 * Defaults give ~1m → ~3m → ~9m (base 60s × factor 3), 3 retries, then a
 * terminal failure. Tune per environment via env.
 */
export const RETRY = {
  /** Max automatic retries after the first failure. 0 disables auto-retry. */
  maxAttempts: numEnv("JOB_RETRY_MAX_ATTEMPTS", 3),
  /** Base backoff (seconds) for the first retry. */
  baseDelaySec: numEnv("JOB_RETRY_BASE_SEC", 60),
  /** Exponential factor between retries. */
  factor: numEnv("JOB_RETRY_FACTOR", 3),
} as const;

/**
 * Backoff delay (seconds) before the retry that follows `priorRetries` earlier
 * retries (0 → first retry). Exponential with ±15% jitter so a fleet of jobs
 * that all failed on the same provider blip don't retry in lockstep.
 */
export function computeBackoffSec(priorRetries: number): number {
  const base = RETRY.baseDelaySec * Math.pow(RETRY.factor, Math.max(0, priorRetries));
  const jitter = base * 0.15 * (Math.random() * 2 - 1);
  return Math.round(base + jitter);
}

// ── LLM / browser concurrency gates ──────────────────────────────────────────

/**
 * Process-wide concurrency ceilings applied below the queue, so that even
 * within the allowed number of concurrent jobs the fan-out of individual
 * calls can't exceed a provider/resource limit.
 *
 *   - `anthropic` / `gemini` — in-flight LLM HTTP calls per provider. Separate
 *     because the two providers have independent quotas. Applied in
 *     `src/observability/llm-instrument.ts`.
 *   - `browserLaunch` — concurrent headless Chromium instances, held for the
 *     whole crawl (launch → close). Applied at every `chromium.launch` site.
 *
 * `anthropic` keeps its legacy env name (`ANTHROPIC_GLOBAL_CONCURRENCY`) for
 * back-compat; the value is read in `global-semaphore.ts`.
 */
export const GATES = {
  /** In-flight Gemini calls process-wide. Default 4. */
  geminiConcurrency: numEnv("GEMINI_GLOBAL_CONCURRENCY", 4),
  /** Concurrent headless browsers process-wide. Default 2. */
  browserConcurrency: numEnv("BROWSER_LAUNCH_CONCURRENCY", 2),
} as const;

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
