/**
 * Iterate routes — POST /api/iterate
 */

import { Hono } from "hono";
import type { IterateService } from "./service.js";
import type { ImagePart } from "../shared/types.js";

export function createIterateRoutes(service: IterateService): Hono {
  const app = new Hono();

  app.post("/api/iterate", async (c) => {
    const { images, originalIdea } = await c.req.json();

    if (!originalIdea) {
      return c.json({ error: "Original idea is required." }, 400);
    }

    try {
      const imageParts: ImagePart[] = (images ?? []).map((img: string) => ({
        inlineData: {
          mimeType: "image/jpeg",
          data: img.includes(",") ? img.split(",")[1]! : img,
        },
      }));

      const result = await service.iterate(originalIdea, imageParts);
      return c.json(result);
    } catch (error: unknown) {
      console.error("API Iteration Error:", error);
      const message =
        error instanceof Error
          ? error.message
          : "Internal server error during iteration.";
      return c.json({ error: message }, 500);
    }
  });

  return app;
}
