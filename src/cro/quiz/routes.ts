/**
 * Quiz routes — POST /api/quiz/analyze, POST /api/quiz/generate-roadmap
 *
 * Thin wrappers around analysis and roadmap services with quiz-specific defaults.
 */

import { Hono } from "hono";
import type { AnalysisService } from "../analysis/service.js";
import type { RoadmapService } from "../roadmap/service.js";
import type { ImagePart } from "../shared/types.js";

export function createQuizRoutes(
  analysisService: AnalysisService,
  roadmapService: RoadmapService,
): Hono {
  const app = new Hono();

  app.post("/api/quiz/analyze", async (c) => {
    const { objective, conversionRate, imageUrls } = await c.req.json();

    if (!imageUrls || !Array.isArray(imageUrls) || imageUrls.length === 0) {
      return c.json({ error: "At least one imageUrl is required." }, 400);
    }

    try {
      const prompt =
        `Analyze these screenshots for a quiz funnel lead. Provide a quick assessment and 3-5 high-impact A/B tests.` +
        (objective ? `\n\nUSER'S PRIMARY OBJECTIVE: ${objective}.` : "") +
        (conversionRate
          ? `\n\nCURRENT CONVERSION RATE: ${conversionRate}.`
          : "") +
        `\n\nFocus on revenue-generating improvements and psychological triggers.`;

      const result = await analysisService.analyzeUrls({
        imageUrls,
        prompt,
        objective,
        conversionRate,
      });

      return c.json(result);
    } catch (error: unknown) {
      console.error("Quiz Analyze Error:", error);
      const message =
        error instanceof Error ? error.message : "Internal server error.";
      return c.json({ error: message }, 500);
    }
  });

  // Quiz roadmap — delegates to the main roadmap handler
  app.post("/api/quiz/generate-roadmap", async (c) => {
    const body = await c.req.json();

    try {
      if (body.analysisId) {
        const result = await roadmapService.generateFromAnalysis(body);
        return c.json(result);
      }

      // Direct input fallback
      const imageParts: ImagePart[] = (body.images ?? []).map(
        (img: string) => ({
          inlineData: {
            mimeType: "image/jpeg",
            data: img.includes(",") ? img.split(",")[1]! : img,
          },
        }),
      );

      const result = await roadmapService.generate({
        selectedTests: body.selectedTests ?? [],
        imageParts,
        objective: body.objective ?? "Quiz Funnel Optimization",
        trafficVolume: body.trafficVolume ?? "Unknown",
        monthlyTransactions: body.monthlyTransactions ?? "Unknown",
      });

      return c.json(result);
    } catch (err: unknown) {
      console.error("Quiz Roadmap Error:", err);
      const statusCode = (err as { statusCode?: number }).statusCode ?? 500;
      const message =
        err instanceof Error ? err.message : "Failed to generate roadmap";
      return c.json({ error: message }, statusCode as 400);
    }
  });

  return app;
}
