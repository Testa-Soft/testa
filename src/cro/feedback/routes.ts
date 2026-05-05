/**
 * Feedback routes — POST /api/feedback, GET /api/feedback/list
 */

import { Hono } from "hono";
import type { FeedbackService } from "./service.js";

export function createFeedbackRoutes(service: FeedbackService): Hono {
  const app = new Hono();

  app.post("/api/feedback", async (c) => {
    const { testName, hypothesis, vote } = await c.req.json();

    if (!testName || vote === undefined) {
      return c.json({ error: "Missing required feedback data." }, 400);
    }

    try {
      await service.submit(testName, hypothesis, vote);
      return c.json({ success: true });
    } catch (error: unknown) {
      console.error("Feedback Error:", error);
      return c.json({ error: "Failed to save feedback." }, 500);
    }
  });

  app.get("/api/feedback/list", async (c) => {
    try {
      const rows = await service.listAll();
      return c.json(rows);
    } catch (error: unknown) {
      console.error("Feedback Retrieval Error:", error);
      return c.json({ error: "Failed to retrieve feedback." }, 500);
    }
  });

  return app;
}
