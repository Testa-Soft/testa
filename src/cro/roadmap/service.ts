/**
 * Roadmap service — generates strategic CRO roadmaps via Gemini.
 */

import type Database from "better-sqlite3";
import type { GoogleGenAI } from "@google/genai";
import {
  withRetry,
  roadmapResponseSchema,
  ThinkingLevel,
} from "../shared/gemini.js";
import { buildRoadmapPrompt } from "../shared/prompts.js";
import { parseRangeToNumber, addSlugsToTestIdeas } from "../shared/utils.js";
import { analysisRepo, roadmapRepo } from "../shared/db.js";
import { fetchImageAsBase64 } from "../shared/image-utils.js";
import type {
  ImagePart,
  RoadmapResult,
  RoadmapOptions,
  TestIdea,
} from "../shared/types.js";

export interface RoadmapService {
  generate(opts: RoadmapOptions): Promise<RoadmapResult & { roadmapId: string; shareUrl: string }>;
  generateFromAnalysis(opts: {
    analysisId: string;
    likedIdeaNames?: string[];
    likedSlugs?: string[];
    objective?: string;
    trafficVolume?: string;
    monthlyTransactions?: string;
    conversionRate?: string;
  }): Promise<RoadmapResult & { roadmapId: string; shareUrl: string }>;
  save(roadmapData: unknown): string;
  getById(id: string): RoadmapResult | null;
}

export function createRoadmapService(
  ai: GoogleGenAI,
  db: Database.Database,
  appUrl: string,
): RoadmapService {
  async function generateRoadmap(
    opts: RoadmapOptions,
  ): Promise<RoadmapResult & { roadmapId: string; shareUrl: string }> {
    const trafficNum = parseRangeToNumber(opts.trafficVolume ?? "");
    const transNum = parseRangeToNumber(opts.monthlyTransactions ?? "");
    let baselineCR = 0;
    if (trafficNum > 0 && transNum > 0) {
      baselineCR = (transNum / trafficNum) * 100;
    }

    const prompt = buildRoadmapPrompt({
      selectedTests: opts.selectedTests,
      objective: opts.objective,
      trafficVolume: opts.trafficVolume,
      monthlyTransactions: opts.monthlyTransactions,
      baselineCR,
    });

    console.log(
      ">>> STARTING AI ROADMAP GENERATION with model: gemini-3-flash-preview",
    );
    const startTime = Date.now();

    const response = await withRetry(
      () =>
        ai.models.generateContent({
          model: "gemini-3-flash-preview",
          contents: [
            {
              parts: [
                ...(opts.imageParts as ImagePart[]),
                { text: prompt },
              ],
            },
          ],
          config: {
            tools: [{ googleSearch: {} }],
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: "application/json",
            responseSchema: roadmapResponseSchema,
          },
        }),
      10,
      5000,
    );

    const duration = Date.now() - startTime;
    console.log(`>>> AI ROADMAP GENERATION COMPLETED in ${duration}ms`);

    const text = response.text;
    if (!text) throw new Error("AI returned empty text");

    console.log(
      ">>> AI ROADMAP RESPONSE TEXT:",
      text.substring(0, 500) + "...",
    );
    const roadmapResult = JSON.parse(text) as RoadmapResult;

    // Auto-save roadmap and return ID + share URL
    const roadmapId =
      Math.random().toString(36).substring(2, 15) +
      Math.random().toString(36).substring(2, 15);
    roadmapRepo.save(db, roadmapId, text);

    const shareUrl = `${appUrl}/?roadmap=${roadmapId}`;
    return { ...roadmapResult, roadmapId, shareUrl };
  }

  return {
    generate: generateRoadmap,

    async generateFromAnalysis(opts) {
      const raw = analysisRepo.getById(db, opts.analysisId);
      if (!raw) {
        throw Object.assign(new Error("Analysis not found."), {
          statusCode: 404,
        });
      }

      const stored = JSON.parse(raw);
      const analysisResult = stored.result ?? stored;
      const storedImageUrls: string[] = stored.imageUrls ?? [];

      // Ensure test ideas have slugs
      const testIdeas = addSlugsToTestIdeas(
        (analysisResult.testIdeas ?? []) as TestIdea[],
      );

      // Filter test ideas by slugs (preferred) or names (backward compat)
      let resolvedTests: TestIdea[];
      if (
        opts.likedSlugs &&
        Array.isArray(opts.likedSlugs) &&
        opts.likedSlugs.length > 0
      ) {
        resolvedTests = testIdeas.filter((t) =>
          opts.likedSlugs!.includes(t.slug),
        );
      } else if (
        opts.likedIdeaNames &&
        Array.isArray(opts.likedIdeaNames) &&
        opts.likedIdeaNames.length > 0
      ) {
        resolvedTests = testIdeas.filter((t) =>
          opts.likedIdeaNames!.includes(t.name),
        );
      } else {
        resolvedTests = testIdeas;
      }

      // Re-fetch stored image URLs for context in roadmap generation
      let imageParts: ImagePart[] = [];
      if (storedImageUrls.length > 0) {
        try {
          const processedImages = await Promise.all(
            storedImageUrls.map((url) => fetchImageAsBase64(url)),
          );
          imageParts = processedImages.map((img) => ({
            inlineData: { mimeType: img.mimeType, data: img.data },
          }));
        } catch (imgErr) {
          console.warn(
            "Could not re-fetch stored image URLs for roadmap, continuing without images:",
            imgErr,
          );
        }
      }

      const objective =
        opts.objective ??
        (opts.conversionRate
          ? "Quiz Funnel Optimization"
          : "General conversion optimization");
      const trafficVolume =
        opts.trafficVolume ??
        (opts.conversionRate
          ? `Current CR: ${opts.conversionRate}`
          : "Unknown");
      const monthlyTransactions = opts.monthlyTransactions ?? "Unknown";

      return generateRoadmap({
        selectedTests: resolvedTests,
        imageParts,
        objective,
        trafficVolume,
        monthlyTransactions,
      });
    },

    save(roadmapData) {
      const id =
        Math.random().toString(36).substring(2, 15) +
        Math.random().toString(36).substring(2, 15);
      roadmapRepo.save(db, id, JSON.stringify(roadmapData));
      return id;
    },

    getById(id) {
      const raw = roadmapRepo.getById(db, id);
      if (!raw) return null;
      return JSON.parse(raw) as RoadmapResult;
    },
  };
}
