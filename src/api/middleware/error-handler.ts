/**
 * API error handling — single helper that ensures every 5xx response and
 * its corresponding HTTP_REQUEST_FAILED log carries the underlying error
 * message + stack and a stable requestId for correlation.
 *
 * Call shapes:
 *   - `serverError(c, err)`              — generic 500 with err.message in body
 *   - `serverError(c, err, "friendly")`  — 500 with friendly body, full err in log
 *   - `handleApiError(err, c)`           — typed dispatch (ValidationError → 400,
 *                                          WorkflowError → 500, else → 500)
 *
 * The helper stashes the error on the Hono context under `__caughtError`.
 * The HTTP middleware in `server.ts` reads it back so HTTP_REQUEST_FAILED
 * log lines include `err` + `stack` even when the route caught the error
 * and returned 500 directly (without throwing).
 */

import type { Context } from "hono";
import { WorkflowError, ValidationError } from "../../core/errors.js";

export const ERROR_CONTEXT_KEY = "__caughtError";

interface ServerErrorBody {
  readonly error: string;
  readonly code: string;
  readonly requestId: string;
}

/**
 * Stash an error on the Hono context so the HTTP middleware can include
 * its message + stack in the request-level log.
 */
export function captureError(c: Context, err: unknown): void {
  c.set(ERROR_CONTEXT_KEY, err);
}

/**
 * Read a previously captured error off the Hono context. Returns `undefined`
 * if no error was captured for this request.
 */
export function getCapturedError(c: Context): unknown {
  return c.get(ERROR_CONTEXT_KEY);
}

/**
 * Return a 500 JSON response and capture the error on the context so the
 * HTTP middleware logs the message + stack alongside HTTP_REQUEST_FAILED.
 *
 * The body always includes `requestId` so callers can grep logs to find
 * the matching server-side trace.
 */
export function serverError(
  c: Context,
  err: unknown,
  friendlyMessage?: string,
): Response {
  captureError(c, err);
  const requestId = c.req.header("x-request-id") ?? "unknown";
  const message =
    friendlyMessage ??
    (err instanceof Error ? err.message : "Internal server error");
  const body: ServerErrorBody = {
    error: message,
    code: "INTERNAL_ERROR",
    requestId,
  };
  return c.json(body, 500);
}

/**
 * Typed-error dispatch. Use in routes that already use the framework's
 * error hierarchy (ValidationError → 400, WorkflowError → 500).
 *
 * For ad-hoc try/catch in domain routes, prefer `serverError(c, err)`.
 */
export function handleApiError(err: unknown, c: Context): Response {
  captureError(c, err);
  const requestId = c.req.header("x-request-id") ?? "unknown";

  if (err instanceof ValidationError) {
    return c.json(
      {
        error: err.message,
        code: err.code,
        details: err.details,
        requestId,
      },
      400,
    );
  }

  if (err instanceof WorkflowError) {
    return c.json(
      { error: err.message, code: err.code, requestId },
      500,
    );
  }

  const message = err instanceof Error ? err.message : "Internal server error";
  return c.json({ error: message, code: "INTERNAL_ERROR", requestId }, 500);
}
