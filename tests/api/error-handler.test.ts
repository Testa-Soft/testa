/**
 * Verifies the API error contract:
 *   1. `serverError` returns a 500 JSON with { error, code, requestId }
 *   2. The error is captured on the Hono context so middleware can read it
 *   3. `app.onError` safety net catches uncaught throws from routes
 *   4. `handleApiError` maps ValidationError → 400 and preserves details
 */

import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import {
  serverError,
  captureError,
  getCapturedError,
  handleApiError,
} from "../../src/api/middleware/error-handler.js";
import { ValidationError } from "../../src/core/errors.js";

describe("api error handler", () => {
  it("serverError returns 500 with error, code, and requestId", async () => {
    const app = new Hono();
    app.get("/boom", (c) => serverError(c, new Error("db unreachable")));

    const res = await app.request("/boom", {
      headers: { "x-request-id": "req-1" },
    });

    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, string>;
    expect(body.error).toBe("db unreachable");
    expect(body.code).toBe("INTERNAL_ERROR");
    expect(body.requestId).toBe("req-1");
  });

  it("serverError accepts a friendly message override", async () => {
    const app = new Hono();
    app.get("/boom", (c) =>
      serverError(c, new Error("internals"), "Failed to do thing"),
    );

    const res = await app.request("/boom");
    const body = (await res.json()) as Record<string, string>;
    expect(body.error).toBe("Failed to do thing");
  });

  it("captures error on context for the HTTP middleware to read", async () => {
    const app = new Hono();
    let captured: unknown;

    app.use("*", async (c, next) => {
      await next();
      captured = getCapturedError(c);
    });
    app.get("/boom", (c) => serverError(c, new Error("captured!")));

    await app.request("/boom");
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("captured!");
  });

  it("captureError works without returning a response", async () => {
    const app = new Hono();
    let captured: unknown;

    app.use("*", async (c, next) => {
      await next();
      captured = getCapturedError(c);
    });
    app.get("/silent", (c) => {
      captureError(c, new Error("silent failure"));
      return c.json({ ok: true });
    });

    await app.request("/silent");
    expect((captured as Error).message).toBe("silent failure");
  });

  it("app.onError safety net catches uncaught throws and returns 500 + requestId", async () => {
    const app = new Hono();
    app.onError((err, c) => serverError(c, err));
    app.get("/throw", () => {
      throw new Error("uncaught!");
    });

    const res = await app.request("/throw", {
      headers: { "x-request-id": "req-9" },
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, string>;
    expect(body.error).toBe("uncaught!");
    expect(body.requestId).toBe("req-9");
  });

  it("handleApiError maps ValidationError to 400 with details", async () => {
    const app = new Hono();
    app.get("/bad", (c) =>
      handleApiError(
        new ValidationError("bad input", { field: "email" }),
        c,
      ),
    );

    const res = await app.request("/bad");
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("bad input");
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(body.details).toEqual({ field: "email" });
    expect(body.requestId).toBe("unknown");
  });
});
