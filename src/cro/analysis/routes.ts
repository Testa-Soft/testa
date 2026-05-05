/**
 * Analysis routes — POST /api/analyze, POST /api/analyze-urls, GET /api/analyses/:id
 */

import { Hono } from "hono";
import type { AnalysisService } from "./service.js";
import type { ImagePart } from "../shared/types.js";

export function createAnalysisRoutes(service: AnalysisService): Hono {
  const app = new Hono();

  // Analyze base64 images or crawl runId
  app.post("/api/analyze", async (c) => {
    const body = await c.req.json();
    const { images, runId, prompt, objective, trafficVolume, monthlyTransactions, conversionRate } = body;

    try {
      // Path 1: Crawl-based analysis (runId)
      if (runId && typeof runId === "string") {
        const result = await service.analyzeCrawl({
          runId,
          prompt,
          objective,
          trafficVolume,
          monthlyTransactions,
          conversionRate,
        });
        return c.json(result);
      }

      // Path 2: Base64 images (original path)
      if (!images || !Array.isArray(images) || images.length === 0) {
        return c.json({ error: "Either 'runId' or 'images' array is required." }, 400);
      }

      const imageParts: ImagePart[] = images.map((img: string) => ({
        inlineData: {
          mimeType: "image/jpeg",
          data: img.includes(",") ? img.split(",")[1]! : img,
        },
      }));

      const result = await service.analyzeImages({
        imageParts,
        prompt,
        objective,
        trafficVolume,
        monthlyTransactions,
        conversionRate,
      });

      return c.json(result);
    } catch (error: unknown) {
      console.error("API Analysis Error:", error);
      const message = error instanceof Error ? error.message : "Internal server error during analysis.";
      return c.json({ error: message }, 500);
    }
  });

  // Analyze from URLs
  app.post("/api/analyze-urls", async (c) => {
    const body = await c.req.json();
    const { imageUrls, prompt, objective, trafficVolume, monthlyTransactions, conversionRate } = body;

    if (!imageUrls || !Array.isArray(imageUrls) || imageUrls.length === 0) {
      return c.json({ error: "At least one imageUrl is required." }, 400);
    }

    try {
      const result = await service.analyzeUrls({
        imageUrls,
        prompt,
        objective,
        trafficVolume,
        monthlyTransactions,
        conversionRate,
      });
      return c.json(result);
    } catch (error: unknown) {
      console.error("API Analysis (URLs) Error:", error);
      const message = error instanceof Error ? error.message : "Internal server error during URL analysis.";
      return c.json({ error: message }, 500);
    }
  });

  // Retrieve saved analysis (public — no auth)
  app.get("/api/analyses/:id", async (c) => {
    const id = c.req.param("id");
    try {
      const result = await service.getAnalysis(id);
      if (!result) {
        return c.json({ error: "Analysis not found." }, 404);
      }
      return c.json(result);
    } catch (error: unknown) {
      console.error("Get Analysis Error:", error);
      return c.json({ error: "Failed to retrieve analysis." }, 500);
    }
  });

  return app;
}
