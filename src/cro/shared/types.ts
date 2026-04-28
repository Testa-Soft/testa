/**
 * CRO domain types — ported verbatim from testa-cro-agent server.ts
 */

// ── Analysis ──

export interface ImagePart {
  readonly inlineData: {
    readonly mimeType: string;
    readonly data: string;
  };
}

export interface AnalysisOptions {
  readonly imageParts: readonly ImagePart[];
  readonly prompt?: string;
  readonly objective?: string;
  readonly trafficVolume?: string;
  readonly monthlyTransactions?: string;
  readonly conversionRate?: string;
  readonly systemInstruction?: string;
}

export interface TestIdea {
  readonly id: string;
  readonly name: string;
  readonly slug?: string;
  readonly hypothesis: string;
  readonly impact: "High" | "Medium" | "Low";
  readonly effort: "High" | "Medium" | "Low";
  readonly rationale: string;
  readonly estimatedConversionUplift: string;
  readonly estimatedRevenueImpact: string;
}

export interface AnalysisResult {
  readonly id: string;
  readonly overallAssessment: string;
  readonly testIdeas: readonly TestIdea[];
  readonly analysisId?: string;
  readonly shareUrl?: string;
}

// ── Roadmap ──

export interface HeuristicAnalysis {
  readonly usability: string;
  readonly usabilityScore: number;
  readonly clarity: string;
  readonly clarityScore: number;
  readonly friction: string;
  readonly frictionScore: number;
  readonly trust: string;
  readonly trustScore: number;
  readonly style: string;
  readonly styleScore: number;
}

export interface HolisticStrategyItem {
  readonly id: string;
  readonly channel: string;
  readonly recommendation: string;
}

export interface DecisionTreeBranch {
  readonly recommendation: string;
  readonly interpretation: string;
  readonly nextNodeId: string;
}

export interface DecisionTreeNode {
  readonly id: string;
  readonly name: string;
  readonly hypothesis: string;
  readonly impactScore: number;
  readonly rationale: string;
  readonly estimatedConversionUplift: string;
  readonly estimatedRevenueImpact: string;
  readonly variationUrl?: string;
  readonly branches: {
    readonly win: DecisionTreeBranch;
    readonly loss: DecisionTreeBranch;
    readonly inconclusive: DecisionTreeBranch;
  };
}

export interface CompetitorScores {
  readonly usability: number;
  readonly clarity: number;
  readonly friction: number;
  readonly trust: number;
  readonly style: number;
}

export interface CompetitorEntry {
  readonly id: string;
  readonly name: string;
  readonly philosophy: string;
  readonly freeTier: string;
  readonly entryPaidPrice: string;
  readonly valueMetric: string;
  readonly enterpriseApproach: string;
  readonly keyStrength: string;
  readonly keyVulnerability: string;
  readonly scores: CompetitorScores;
}

export interface RoadmapResult {
  readonly id: string;
  readonly summary: string;
  readonly totalRevenueImpact: string;
  readonly rpvImprovement: string;
  readonly heuristicAnalysis: HeuristicAnalysis;
  readonly designSystemInsights: string;
  readonly copywritingInsights: string;
  readonly businessModelAnalysis: string;
  readonly holisticStrategy: readonly HolisticStrategyItem[];
  readonly decisionTree: {
    readonly rootNodeId: string;
    readonly nodes: readonly DecisionTreeNode[];
  };
  readonly competitivePositioning: {
    readonly description: string;
    readonly competitors: readonly CompetitorEntry[];
    readonly insight: string;
  };
}

// ── Roadmap generation options ──

export interface RoadmapOptions {
  readonly selectedTests: readonly TestIdea[];
  readonly imageParts: readonly ImagePart[];
  readonly objective: string;
  readonly trafficVolume: string;
  readonly monthlyTransactions: string;
}

// ── Feedback ──

export interface FeedbackRow {
  readonly id: number;
  readonly test_name: string;
  readonly hypothesis: string;
  readonly vote: number;
  readonly timestamp: string;
}

// ── DB row helpers ──

export interface StoredAnalysis {
  readonly result: AnalysisResult;
  readonly imageUrls?: readonly string[];
}

// ── Roadmap variation ──

export interface RoadmapVariation {
  readonly testSlug: string;
  readonly sectionSlug: string;
  readonly variationUrl: string;
  readonly hypothesis: string;
}

// ── CRO provider ──

export type CroProvider = "claude" | "gemini";

// ── CRO config ──

export interface CroConfig {
  readonly geminiApiKey: string;
  readonly apiKeySecret: string;
  readonly dbPath?: string;
  readonly appUrl?: string;
  readonly anthropicApiKey?: string;
  readonly provider?: CroProvider;
}
