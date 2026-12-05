export class WorkflowError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "WorkflowError";
  }
}

export class StepError extends WorkflowError {
  constructor(
    public readonly stepId: string,
    message: string,
    cause?: unknown,
  ) {
    super(`Step "${stepId}": ${message}`, "STEP_ERROR", cause);
    this.name = "StepError";
  }
}

export class DagValidationError extends WorkflowError {
  constructor(message: string) {
    super(message, "DAG_VALIDATION_ERROR");
    this.name = "DagValidationError";
  }
}

export class ToolError extends WorkflowError {
  constructor(
    public readonly toolName: string,
    message: string,
    cause?: unknown,
  ) {
    super(`Tool "${toolName}": ${message}`, "TOOL_ERROR", cause);
    this.name = "ToolError";
  }
}

export class ValidationError extends WorkflowError {
  constructor(
    message: string,
    public readonly details?: readonly string[],
  ) {
    super(message, "VALIDATION_ERROR");
    this.name = "ValidationError";
  }
}

export class AiError extends WorkflowError {
  constructor(
    message: string,
    cause?: unknown,
  ) {
    super(message, "AI_ERROR", cause);
    this.name = "AiError";
  }
}

/**
 * Thrown when a crawl can't make progress because the navigation LLM was
 * unreachable (rate-limited / overloaded / timing out), as opposed to a
 * genuine dead-end page. This is the loud signal that replaces the old silent
 * degradation to a 1-page "successful" crawl — it lets the job queue schedule
 * a backoff retry instead of shipping a broken audit.
 */
export class LlmUnavailableError extends WorkflowError {
  constructor(
    message: string,
    public readonly llmErrorCount: number,
    cause?: unknown,
  ) {
    super(message, "LLM_UNAVAILABLE", cause);
    this.name = "LlmUnavailableError";
  }
}

/**
 * True when a failure is a transient LLM/capacity problem worth retrying later
 * (rate limit, overload, timeout, connection reset), rather than a
 * deterministic error (bad input, code bug) that would just fail again.
 *
 * Recognizes: `LlmUnavailableError` (crawl), `RetryExhaustedError` (the
 * roadmap/analysis retry harness only retries transient failures, so
 * exhaustion means a transient problem persisted), HTTP 429/503/529, and
 * common capacity/timeout message shapes.
 */
export function isRetryableFailure(err: unknown): boolean {
  if (!err) return false;
  const status = (err as { status?: number }).status;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();

  // Auth failures are DETERMINISTIC — a bad/rotated/expired key won't heal on a
  // backoff retry, so fail fast. Checked first so it also short-circuits an
  // LlmUnavailableError whose underlying cause was a 401 (e.g. the crawler's
  // Claude key being invalid). Restarting with a good key is the fix, not retry.
  if (
    status === 401 ||
    status === 403 ||
    /\b40[13]\b|authentication_error|invalid api key|api key is invalid|unauthorized|forbidden|permission denied/.test(
      msg,
    )
  ) {
    return false;
  }

  if (err instanceof LlmUnavailableError) return true;
  const name = err instanceof Error ? err.name : "";
  if (name === "RetryExhaustedError") return true;
  if (status === 429 || status === 503 || status === 529) return true;
  return /\b(429|503|529)\b|rate.?limit|too many requests|overloaded|unavailable|high demand|timeout|deadline_exceeded|etimedout|econnreset|econnrefused|socket hang up|fetch failed|resource_exhausted|\bquota\b/.test(
    msg,
  );
}
