/**
 * Analysis service — runs CRO screenshot analysis via Gemini.
 */

import type Database from "better-sqlite3";
import type { GoogleGenAI } from "@google/genai";
import {
  withRetry,
  analysisResponseSchema,
  ThinkingLevel,
} from "../shared/gemini.js";
import { ANALYSIS_SYSTEM_INSTRUCTION } from "../shared/prompts.js";
import { addSlugsToTestIdeas, parseRangeToNumber } from "../shared/utils.js";
import { feedbackRepo, analysisRepo } from "../shared/db.js";
import { fetchImageAsBase64 } from "../shared/image-utils.js";
import type { AnalysisOptions, AnalysisResult, ImagePart } from "../shared/types.js";

export interface AnalysisService {
  analyzeImages(opts: AnalysisOptions): Promise<AnalysisResult>;
  analyzeUrls(opts: {
    imageUrls: string[];
    prompt?: string;
    objective?: string;
    trafficVolume?: string;
    monthlyTransactions?: string;
    conversionRate?: string;
  }): Promise<AnalysisResult & { analysisId: string; shareUrl: string }>;
  getAnalysis(id: string): AnalysisResult | null;
}

export function createAnalysisService(
  ai: GoogleGenAI,
  db: Database.Database,
  appUrl: string,
): AnalysisService {
  async function runAnalysis(options: AnalysisOptions): Promise<AnalysisResult> {
    // Fetch "liked" ideas from the database to "learn" from them
    let likedContext = "";
    try {
      const likedRows = feedbackRepo.getLikedRecent(db);
      if (likedRows.length > 0) {
        likedContext =
          "\n\nCONTEXT: Here are some A/B test ideas the user previously LIKED. Use these to understand the style and depth of recommendations they prefer:\n" +
          likedRows.map((r) => `- ${r.test_name}: ${r.hypothesis}`).join("\n");
      }
    } catch (dbErr) {
      console.error("Failed to fetch liked context:", dbErr);
    }

    const objectiveContext = options.objective
      ? `\n\nUSER'S PRIMARY OBJECTIVE: ${options.objective}. Prioritize recommendations that align with this goal.`
      : "";
    const trafficContext = options.trafficVolume
      ? `\n\nMONTHLY TRAFFIC VOLUME: ${options.trafficVolume} sessions. Adjust the complexity, quantity, and statistical significance requirements of your test ideas accordingly (e.g., suggest more radical changes for low traffic, or more frequent/granular refinements for high traffic).`
      : "";
    const transactionContext = options.monthlyTransactions
      ? `\n\nMONTHLY TRANSACTIONS: ${options.monthlyTransactions}. This provides context on the current scale of conversions.`
      : "";
    const crContext = options.conversionRate
      ? `\n\nCURRENT BASELINE CONVERSION RATE: ${options.conversionRate}. Use this as context when estimating potential uplift and prioritizing tests.`
      : "";

    const trafficNum = parseRangeToNumber(options.trafficVolume ?? "");
    const transNum = parseRangeToNumber(options.monthlyTransactions ?? "");
    let baselineCR = 0;
    if (trafficNum > 0 && transNum > 0) {
      baselineCR = (transNum / trafficNum) * 100;
    }

    const calculationContext =
      baselineCR > 0
        ? `\n\nCALCULATED BASELINE METRICS:
- Estimated Monthly Traffic: ${trafficNum.toLocaleString()}
- Estimated Monthly Transactions: ${transNum.toLocaleString()}
- Calculated Baseline Conversion Rate: ${baselineCR.toFixed(2)}%

Use these metrics to calculate the 'estimatedConversionUplift' and 'estimatedRevenueImpact' for each test.
For 'estimatedRevenueImpact', assume an average order value (AOV) if not provided, or simply describe the relative scale of the impact.
Example: If a test provides a +10% relative uplift on a 2% CR, the new CR is 2.2%. Revenue impact = (0.2% * Traffic) * AOV.
Provide these as strings in the 'estimatedConversionUplift' and 'estimatedRevenueImpact' fields.`
        : "";

    const promptText =
      (options.prompt ??
        "Analyze these screenshots. Give me a quick assessment and exactly 5 high-impact A/B tests. Keep it Slack-concise.") +
      likedContext +
      objectiveContext +
      trafficContext +
      transactionContext +
      crContext +
      calculationContext;

    console.log(
      ">>> STARTING AI ANALYSIS with model: gemini-3.1-flash-lite-preview",
    );
    const startTime = Date.now();

    const response = await withRetry(() =>
      ai.models.generateContent({
        model: "gemini-3.1-flash-lite-preview",
        contents: [
          {
            parts: [
              ...(options.imageParts as ImagePart[]),
              { text: promptText },
            ],
          },
        ],
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
          systemInstruction:
            options.systemInstruction ?? ANALYSIS_SYSTEM_INSTRUCTION,
          responseMimeType: "application/json",
          responseSchema: analysisResponseSchema,
        },
      }),
    );

    const duration = Date.now() - startTime;
    console.log(`>>> AI ANALYSIS COMPLETED in ${duration}ms`);

    const text = response.text;
    if (!text) {
      throw new Error(
        "The AI failed to generate the analysis. Please try again.",
      );
    }

    const parsed = JSON.parse(text) as AnalysisResult;
    return { ...parsed, testIdeas: addSlugsToTestIdeas(parsed.testIdeas) };
  }

  return {
    analyzeImages: runAnalysis,

    async analyzeUrls(opts) {
      console.log(`Processing ${opts.imageUrls.length} image URLs...`);
      const processedImages = await Promise.all(
        opts.imageUrls.map((url) => fetchImageAsBase64(url)),
      );

      const imageParts: ImagePart[] = processedImages.map((img) => ({
        inlineData: { mimeType: img.mimeType, data: img.data },
      }));

      const result = await runAnalysis({
        imageParts,
        prompt: opts.prompt,
        objective: opts.objective,
        trafficVolume: opts.trafficVolume,
        monthlyTransactions: opts.monthlyTransactions,
        conversionRate: opts.conversionRate,
      });

      const analysisId = Math.random().toString(36).substring(2, 15);
      const storedData = JSON.stringify({ result, imageUrls: opts.imageUrls });
      analysisRepo.save(db, analysisId, storedData);

      const shareUrl = `${appUrl}/?analysis=${analysisId}`;
      return { ...result, analysisId, shareUrl };
    },

    getAnalysis(id) {
      const raw = analysisRepo.getById(db, id);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed.result ?? parsed;
    },
  };
}
