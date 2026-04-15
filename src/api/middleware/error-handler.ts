import type { Context } from "hono";
import { WorkflowError, ValidationError } from "../../core/errors.js";

export function handleApiError(err: unknown, c: Context): Response {
  if (err instanceof ValidationError) {
    return c.json(
      { error: err.message, code: err.code, details: err.details },
      400,
    );
  }

  if (err instanceof WorkflowError) {
    return c.json(
      { error: err.message, code: err.code },
      500,
    );
  }

  const message = err instanceof Error ? err.message : "Internal server error";
  return c.json({ error: message, code: "INTERNAL_ERROR" }, 500);
}
