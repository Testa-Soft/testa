/**
 * Gemini AI client wrapper — ported from testa-cro-agent server.ts
 */

import { GoogleGenAI, Type, ThinkingLevel } from "@google/genai";

// ── Client factory ──

export function createGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({ apiKey });
}

// ── Retry wrapper ──

export async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 6,
  initialDelay = 3000,
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await fn();
    } catch (error: unknown) {
      lastError = error;
      const errorMsg =
        error instanceof Error
          ? error.message.toLowerCase()
          : JSON.stringify(error).toLowerCase();

      console.error(`>>> AI CALL ATTEMPT ${i + 1} FAILED:`, errorMsg);

      const status = (error as { status?: number }).status;
      const isTransient =
        errorMsg.includes("503") ||
        errorMsg.includes("429") ||
        status === 503 ||
        status === 429 ||
        errorMsg.includes("high demand") ||
        errorMsg.includes("too many requests") ||
        errorMsg.includes("unavailable") ||
        errorMsg.includes("deadline_exceeded") ||
        errorMsg.includes("timeout") ||
        errorMsg.includes("fetch failed");

      if (!isTransient || i === maxRetries - 1) {
        throw error;
      }

      const delay = initialDelay * Math.pow(2, i) + Math.random() * 1000;
      console.warn(
        `Retry ${i + 1}/${maxRetries} after ${Math.round(delay)}ms due to high demand/transient error.`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

// ── Response schemas (Gemini structured output) ──

export const analysisResponseSchema = {
  type: Type.OBJECT,
  properties: {
    id: {
      type: Type.STRING,
      description: "Unique identifier for this analysis.",
    },
    overallAssessment: {
      type: Type.STRING,
      description: "Concise co-founder style assessment. No fluff.",
    },
    testIdeas: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          name: { type: Type.STRING, description: "Short test name." },
          hypothesis: { type: Type.STRING, description: "Direct hypothesis." },
          impact: { type: Type.STRING, enum: ["High", "Medium", "Low"] },
          effort: { type: Type.STRING, enum: ["High", "Medium", "Low"] },
          rationale: {
            type: Type.STRING,
            description: "One-sentence rationale.",
          },
          estimatedConversionUplift: {
            type: Type.STRING,
            description: "e.g. +5% relative uplift",
          },
          estimatedRevenueImpact: {
            type: Type.STRING,
            description:
              "Estimated monthly revenue increase based on traffic, transactions and uplift.",
          },
        },
        required: [
          "id",
          "name",
          "hypothesis",
          "impact",
          "effort",
          "rationale",
          "estimatedConversionUplift",
          "estimatedRevenueImpact",
        ],
      },
    },
  },
  required: ["id", "overallAssessment", "testIdeas"],
} as const;

export const iterateResponseSchema = {
  type: Type.OBJECT,
  properties: {
    name: { type: Type.STRING },
    hypothesis: { type: Type.STRING },
    impact: { type: Type.STRING, enum: ["High", "Medium", "Low"] },
    effort: { type: Type.STRING, enum: ["High", "Medium", "Low"] },
    rationale: { type: Type.STRING },
  },
  required: ["name", "hypothesis", "impact", "effort", "rationale"],
} as const;

export const roadmapResponseSchema = {
  type: Type.OBJECT,
  properties: {
    id: {
      type: Type.STRING,
      description: "Unique identifier for this roadmap.",
    },
    summary: { type: Type.STRING },
    totalRevenueImpact: { type: Type.STRING },
    rpvImprovement: { type: Type.STRING },
    heuristicAnalysis: {
      type: Type.OBJECT,
      properties: {
        usability: { type: Type.STRING },
        usabilityScore: { type: Type.NUMBER },
        clarity: { type: Type.STRING },
        clarityScore: { type: Type.NUMBER },
        friction: { type: Type.STRING },
        frictionScore: { type: Type.NUMBER },
        trust: { type: Type.STRING },
        trustScore: { type: Type.NUMBER },
        style: { type: Type.STRING },
        styleScore: { type: Type.NUMBER },
      },
      required: [
        "usability",
        "usabilityScore",
        "clarity",
        "clarityScore",
        "friction",
        "frictionScore",
        "trust",
        "trustScore",
        "style",
        "styleScore",
      ],
    },
    designSystemInsights: { type: Type.STRING },
    copywritingInsights: { type: Type.STRING },
    businessModelAnalysis: { type: Type.STRING },
    holisticStrategy: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          channel: {
            type: Type.STRING,
            description: "e.g., Paid Ads, Email, Upsells",
          },
          recommendation: { type: Type.STRING },
        },
        required: ["id", "channel", "recommendation"],
      },
    },
    decisionTree: {
      type: Type.OBJECT,
      properties: {
        rootNodeId: { type: Type.STRING },
        nodes: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.STRING },
              name: { type: Type.STRING },
              hypothesis: { type: Type.STRING },
              impactScore: { type: Type.INTEGER },
              rationale: { type: Type.STRING },
              estimatedConversionUplift: {
                type: Type.STRING,
                description: "e.g. +5% relative uplift",
              },
              estimatedRevenueImpact: {
                type: Type.STRING,
                description:
                  "Estimated monthly impact. If objective is 'generate leads', this MUST be 'X additional monthly leads'. If e-commerce, this is revenue in dollars.",
              },
              branches: {
                type: Type.OBJECT,
                properties: {
                  win: {
                    type: Type.OBJECT,
                    properties: {
                      recommendation: {
                        type: Type.STRING,
                        description:
                          "A massive, multi-channel action plan (300-500 words). MUST use numbered sections: 1. Email Marketing, 2. Meta & Google Ads, 3. Website & Product Improvements. Each section must have 2-3 specific tactics with bolded titles and detailed implementation steps. This is a full-funnel exploitation strategy.",
                      },
                      interpretation: {
                        type: Type.STRING,
                        description:
                          "A massive 'Senior CRO Expert Insight' (250-400 words). MUST follow this structure: 1. Critical Interpretation of Why It Won (Detailed analysis of hypothesis vs reality, 2-3 bolded sub-points like **Psychological Trigger:**, and a **Conclusion:**). 2. Next Best Logical A/B Test Idea (**Test Idea:**, **Hypothesis:**, **Why this makes sense:**).",
                      },
                      nextNodeId: {
                        type: Type.STRING,
                        description:
                          "ID of the next test node, or empty string if end of branch.",
                      },
                    },
                    required: ["recommendation", "interpretation", "nextNodeId"],
                  },
                  loss: {
                    type: Type.OBJECT,
                    properties: {
                      recommendation: {
                        type: Type.STRING,
                        description:
                          "A massive, multi-channel action plan (300-500 words). MUST use numbered sections: 1. Email Marketing, 2. Meta & Google Ads, 3. Website & Product Improvements. Each section must have 2-3 specific tactics with bolded titles and detailed implementation steps. This is a full-funnel exploitation strategy.",
                      },
                      interpretation: {
                        type: Type.STRING,
                        description:
                          "A massive 'Senior CRO Expert Insight' (250-400 words). MUST follow this structure: 1. Critical Interpretation of Why It Lost (Detailed analysis of hypothesis vs reality, 2-3 bolded sub-points like **Friction Trap:**, and a **Conclusion:**). 2. Next Best Logical A/B Test Idea (**Test Idea:**, **Hypothesis:**, **Why this makes sense:**).",
                      },
                      nextNodeId: {
                        type: Type.STRING,
                        description:
                          "ID of the next test node, or empty string if end of branch.",
                      },
                    },
                    required: ["recommendation", "interpretation", "nextNodeId"],
                  },
                  inconclusive: {
                    type: Type.OBJECT,
                    properties: {
                      recommendation: {
                        type: Type.STRING,
                        description:
                          "A massive, multi-channel action plan (300-500 words). MUST use numbered sections: 1. Email Marketing, 2. Meta & Google Ads, 3. Website & Product Improvements. Each section must have 2-3 specific tactics with bolded titles and detailed implementation steps. This is a full-funnel exploitation strategy.",
                      },
                      interpretation: {
                        type: Type.STRING,
                        description:
                          "A massive 'Senior CRO Expert Insight' (250-400 words). MUST follow this structure: 1. Critical Interpretation of Why It Was Inconclusive (Detailed analysis of hypothesis vs reality, 2-3 bolded sub-points like **Signal Noise:**, and a **Conclusion:**). 2. Next Best Logical A/B Test Idea (**Test Idea:**, **Hypothesis:**, **Why this makes sense:**).",
                      },
                      nextNodeId: {
                        type: Type.STRING,
                        description:
                          "ID of the next test node, or empty string if end of branch.",
                      },
                    },
                    required: ["recommendation", "interpretation", "nextNodeId"],
                  },
                },
                required: ["win", "loss", "inconclusive"],
              },
            },
            required: [
              "id",
              "name",
              "hypothesis",
              "impactScore",
              "rationale",
              "estimatedConversionUplift",
              "estimatedRevenueImpact",
              "branches",
            ],
          },
        },
      },
      required: ["rootNodeId", "nodes"],
    },
    competitivePositioning: {
      type: Type.OBJECT,
      properties: {
        description: { type: Type.STRING },
        competitors: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.STRING },
              name: { type: Type.STRING },
              philosophy: { type: Type.STRING },
              freeTier: { type: Type.STRING },
              entryPaidPrice: { type: Type.STRING },
              valueMetric: { type: Type.STRING },
              enterpriseApproach: { type: Type.STRING },
              keyStrength: { type: Type.STRING },
              keyVulnerability: { type: Type.STRING },
              scores: {
                type: Type.OBJECT,
                properties: {
                  usability: { type: Type.NUMBER },
                  clarity: { type: Type.NUMBER },
                  friction: { type: Type.NUMBER },
                  trust: { type: Type.NUMBER },
                  style: { type: Type.NUMBER },
                },
                required: [
                  "usability",
                  "clarity",
                  "friction",
                  "trust",
                  "style",
                ],
              },
            },
            required: [
              "id",
              "name",
              "philosophy",
              "freeTier",
              "entryPaidPrice",
              "valueMetric",
              "enterpriseApproach",
              "keyStrength",
              "keyVulnerability",
              "scores",
            ],
          },
        },
        insight: { type: Type.STRING },
      },
      required: ["description", "competitors", "insight"],
    },
  },
  required: [
    "id",
    "summary",
    "totalRevenueImpact",
    "rpvImprovement",
    "heuristicAnalysis",
    "designSystemInsights",
    "copywritingInsights",
    "businessModelAnalysis",
    "holisticStrategy",
    "decisionTree",
    "competitivePositioning",
  ],
} as const;

// Re-export ThinkingLevel for use in services
export { ThinkingLevel };
export type { GoogleGenAI };
