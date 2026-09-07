/**
 * Roadmap routes — POST /api/generate-roadmap, POST /api/roadmaps/save, GET /api/roadmaps/:id
 */

import { Hono } from "hono";
import type { RoadmapService } from "./service.js";
import type { ImagePart } from "../shared/types.js";
import { serverError, captureError } from "../../api/middleware/error-handler.js";

export function createRoadmapRoutes(service: RoadmapService): Hono {
  const app = new Hono();

  // Generate roadmap
  const roadmapHandler = async (c: import("hono").Context) => {
    try {
      const body = await c.req.json();
      const {
        analysisId,
        likedIdeaNames,
        likedSlugs,
        selectedTests,
        dislikedSlugs,
        dislikedTests,
        images,
        objective,
        trafficVolume,
        monthlyTransactions,
        conversionRate,
      } = body;

      if (analysisId) {
        // Mode 1: from stored analysis
        // crobot sends selectedTests[] — map to likedSlugs for filtering
        const resolvedSlugs = selectedTests ?? likedSlugs;
        // crobot sends dislikedTests[] (ids) — accept either alias.
        const resolvedDislikedSlugs = dislikedTests ?? dislikedSlugs;
        const result = await service.generateFromAnalysis({
          analysisId,
          likedIdeaNames,
          likedSlugs: resolvedSlugs,
          dislikedSlugs: resolvedDislikedSlugs,
          objective,
          trafficVolume,
          monthlyTransactions,
          conversionRate,
        });
        return c.json(result);
      }

      // Mode 2: direct input
      if (
        !selectedTests ||
        !Array.isArray(selectedTests) ||
        selectedTests.length < 1
      ) {
        return c.json(
          {
            error:
              "At least 1 selected/liked test is required to generate a roadmap.",
          },
          400,
        );
      }

      const imageParts: ImagePart[] = (images ?? []).map((img: string) => ({
        inlineData: {
          mimeType: "image/jpeg",
          data: img.includes(",") ? img.split(",")[1]! : img,
        },
      }));

      const result = await service.generate({
        selectedTests,
        imageParts,
        objective:
          objective ??
          (conversionRate
            ? "Quiz Funnel Optimization"
            : "General conversion optimization"),
        trafficVolume:
          trafficVolume ??
          (conversionRate ? `Current CR: ${conversionRate}` : "Unknown"),
        monthlyTransactions: monthlyTransactions ?? "Unknown",
      });

      return c.json(result);
    } catch (err: unknown) {
      const statusCode = (err as { statusCode?: number }).statusCode;
      // Non-500 statuses (e.g. 4xx from upstream) bypass serverError so we
      // don't misclassify validation failures as server errors.
      if (statusCode && statusCode !== 500) {
        captureError(c, err);
        const message =
          err instanceof Error ? err.message : "Failed to generate roadmap";
        return c.json(
          { error: message, requestId: c.req.header("x-request-id") ?? "unknown" },
          statusCode as 400,
        );
      }
      return serverError(c, err);
    }
  };

  app.post("/api/generate-roadmap", roadmapHandler);

  // Helpful GET route for debugging
  app.get("/api/generate-roadmap", (c) => {
    return c.json(
      { error: "Method Not Allowed. Use POST to generate a roadmap." },
      405,
    );
  });

  // Save roadmap
  app.post("/api/roadmaps/save", async (c) => {
    const { roadmapData } = await c.req.json();
    if (!roadmapData) {
      return c.json({ error: "Roadmap data is required." }, 400);
    }

    try {
      const id = await service.save(roadmapData);
      return c.json({ id });
    } catch (error: unknown) {
      return serverError(c, error);
    }
  });

  // Retrieve roadmap (public — no auth)
  app.get("/api/roadmaps/:id", async (c) => {
    const id = c.req.param("id");
    try {
      const data = await service.getById(id);
      if (!data) {
        return c.json({ error: "Roadmap not found." }, 404);
      }
      return c.json(data);
    } catch (error: unknown) {
      return serverError(c, error);
    }
  });

  return app;
}
