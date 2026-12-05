/**
 * Generic retry-with-timeout wrapper for external SDK calls.
 *
 * Anthropic and `@google/genai` don't expose AbortSignal in our call sites,
 * so a hung HTTP request can block a pipeline indefinitely. This wraps each
 * attempt in a hard wall-clock timeout and retries with exponential backoff,
 * logging structured progress for production debuggability.
 *
 * The underlying request keeps running after a timeout (we just stop
 * awaiting it) — acceptable trade-off given the SDKs' API surface.
 */

import { withTimeout } from "../../workflows/funnel-crawl/crawler/async-utils.js";

export interface RetryLogger {
  info(msg: string): void;
  warning(msg: string): void;
  error(msg: string): void;
}

export interface CallWithRetryOptions {
  /** Shows up in every log line and in the final error message. */
  readonly label: string;
  /** Hard cap per attempt. Default 5 minutes. */
  readonly timeoutMs?: number;
  /** Total tries including the first. Default 3. */
  readonly maxAttempts?: number;
  /**
   * Delay before each retry. `backoffMs[i]` is the delay before attempt
   * i+1 (i.e. after attempt i failed). Defaults to [10s, 30s].
   */
  readonly backoffMs?: readonly number[];
  /**
   * Decide whether an error should be retried. Returning false aborts
   * immediately. Default: retry everything except 4xx client errors.
   */
  readonly isRetryable?: (err: unknown) => boolean;
  readonly logger?: RetryLogger;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = [10_000, 30_000] as const;

const SILENT_LOGGER: RetryLogger = {
  info: () => {},
  warning: () => {},
  error: () => {},
};

interface AttemptRecord {
  readonly attempt: number;
  readonly durationMs: number;
  readonly error: string;
}

/**
 * Final error thrown when all attempts fail. Carries the full attempt
 * history so webhook payloads / job error rows have actionable context.
 */
export class RetryExhaustedError extends Error {
  readonly label: string;
  readonly attempts: readonly AttemptRecord[];

  constructor(label: string, attempts: readonly AttemptRecord[]) {
    const summary = attempts
      .map((a) => `#${a.attempt} ${a.durationMs}ms: ${a.error}`)
      .join(" | ");
    super(`[${label}] gave up after ${attempts.length} attempt(s): ${summary}`);
    this.name = "RetryExhaustedError";
    this.label = label;
    this.attempts = attempts;
  }
}

/**
 * Default retryability rule: skip 4xx client errors, retry everything else
 * (timeouts, 5xx, network failures, transient SDK errors).
 */
export function defaultIsRetryable(err: unknown): boolean {
  if (err instanceof RetryExhaustedError) return false;
  const msg = err instanceof Error ? err.message : String(err);
  // Common Anthropic / Gemini 4xx surface area:
  //   "400 invalid_request_error"
  //   "status: 400"
  //   "status: 404"
  if (/\b40[0-9]\b/.test(msg) && !/\b408\b/.test(msg)) return false;
  if (/invalid_request_error/i.test(msg)) return false;
  return true;
}

export async function callWithRetry<T>(
  fn: () => Promise<T>,
  opts: CallWithRetryOptions,
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  const isRetryable = opts.isRetryable ?? defaultIsRetryable;
  const logger = opts.logger ?? SILENT_LOGGER;

  const attempts: AttemptRecord[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const startedAt = Date.now();
    logger.info(`[${opts.label}] attempt ${attempt}/${maxAttempts} starting`);

    try {
      const result = await withTimeout(
        fn(),
        timeoutMs,
        `[${opts.label}] timed out after ${timeoutMs}ms`,
      );
      const ms = Date.now() - startedAt;
      logger.info(`[${opts.label}] attempt ${attempt}/${maxAttempts} succeeded in ${ms}ms`);
      return result;
    } catch (err) {
      const ms = Date.now() - startedAt;
      const msg = err instanceof Error ? err.message : String(err);
      attempts.push({ attempt, durationMs: ms, error: msg });

      const isLast = attempt === maxAttempts;
      const retryable = isRetryable(err);

      if (isLast || !retryable) {
        logger.error(
          `[${opts.label}] attempt ${attempt}/${maxAttempts} failed in ${ms}ms: ${msg}` +
            (isLast ? " (no attempts left)" : " (non-retryable)"),
        );
        throw new RetryExhaustedError(opts.label, attempts);
      }

      const delay = backoffMs[attempt - 1] ?? backoffMs[backoffMs.length - 1] ?? 0;
      logger.warning(
        `[${opts.label}] attempt ${attempt}/${maxAttempts} failed in ${ms}ms: ${msg}` +
          ` (will retry in ${delay}ms)`,
      );
      await sleep(delay);
    }
  }

  // Unreachable — the loop always either returns or throws.
  throw new RetryExhaustedError(opts.label, attempts);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
