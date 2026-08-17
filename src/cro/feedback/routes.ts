/**
 * Feedback routes — POST /api/feedback, GET /api/feedback/list
 */

import { Hono } from "hono";
import type { FeedbackService } from "./service.js";
import { serverError } from "../../api/middleware/error-handler.js";

/**
 * Normalize an incoming vote to the INTEGER the `feedback.vote` column stores
 * (getLikedRecent keys "liked" off `vote = 1`). Clients send the vote in
 * different shapes — crobot posts the string `"up"`/`"down"`, others may send
 * a boolean or a raw number — so we coerce at the boundary instead of letting
 * a non-integer reach Postgres (which 500s with `invalid input syntax for
 * type integer`). Returns null for anything we can't map, so the route can
 * reject it with a 400 rather than a 500.
 */
export function normalizeVote(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isInteger(raw) ? raw : null;
  if (typeof raw === "boolean") return raw ? 1 : -1;
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (["up", "like", "liked", "yes", "true", "1", "+1"].includes(v)) return 1;
    if (["down", "dislike", "disliked", "no", "false", "-1", "0"].includes(v)) return -1;
    const n = Number(v);
    if (v !== "" && Number.isInteger(n)) return n;
  }
  return null;
}

export function createFeedbackRoutes(service: FeedbackService): Hono {
  const app = new Hono();

  app.post("/api/feedback", async (c) => {
    const { testName, hypothesis, vote } = await c.req.json();

    if (!testName || vote === undefined) {
      return c.json({ error: "Missing required feedback data." }, 400);
    }

    const normalizedVote = normalizeVote(vote);
    if (normalizedVote === null) {
      return c.json(
        {
          error: `Invalid vote value: ${JSON.stringify(vote)} — expected "up"/"down", a boolean, or an integer.`,
        },
        400,
      );
    }

    try {
      await service.submit(testName, hypothesis, normalizedVote);
      return c.json({ success: true });
    } catch (error: unknown) {
      return serverError(c, error);
    }
  });

  app.get("/api/feedback/list", async (c) => {
    try {
      const rows = await service.listAll();
      return c.json(rows);
    } catch (error: unknown) {
      return serverError(c, error);
    }
  });

  return app;
}
