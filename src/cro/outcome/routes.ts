/**
 * Outcome routes — POST /api/analyze-outcome
 */

import { Hono } from "hono";
import type { OutcomeService } from "./service.js";
import type { ImagePart } from "../shared/types.js";

export function createOutcomeRoutes(service: OutcomeService): Hono {
  const app = new Hono();

  app.post("/api/analyze-outcome", async (c) => {
    const { idea, outcome, images } = await c.req.json();

    if (!idea || !outcome) {
      return c.json({ error: "Missing idea or outcome." }, 400);
    }

    try {
      const imageParts: ImagePart[] = (images ?? []).map((img: string) => ({
        inlineData: {
          mimeType: "image/jpeg",
          data: img.includes(",") ? img.split(",")[1]! : img,
        },
      }));

      const result = await service.analyze(idea, outcome, imageParts);
      return c.json(result);
    } catch (error: unknown) {
      console.error("Outcome Analysis Error:", error);
      const message =
        error instanceof Error
          ? error.message
          : "Internal server error.";
      return c.json({ error: message }, 500);
    }
  });

  return app;
}
