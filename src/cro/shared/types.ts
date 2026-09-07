/**
 * CRO domain types — ported verbatim from testa-cro-agent server.ts
 */

import { z } from "zod";
import { WebsiteUrlSchema } from "../../shared/url.js";

// ── Crawl area stats ──

export interface CrawlAreaStat {
  readonly slug: string;
  readonly category: string;
  readonly sectionCount: number;
  readonly pageCount: number;
  readonly findingsCount: number;
}

// ── Critical fixes ──

export interface CriticalFix {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly impact: "High" | "Medium" | "Low";
  readonly affectedArea: string;
}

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
  readonly criticalFixes?: readonly CriticalFix[];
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

/** A single key insight inside a branch's analysis. */
export interface BranchAnalysisInsight {
  readonly title: string;
  readonly body: string;
}

/**
 * Structured outcome analysis for a branch. Replaces the old single-string
 * `interpretation` markdown blob — the prior shape required a regex parser
 * on the frontend that misfired whenever prose contained "<digits>. <CapitalLetter>"
 * (e.g. "Pages 22 and 23. The hypothesis…"), causing whole sections to vanish.
 */
export interface BranchAnalysis {
  /** Outcome heading — e.g. "Why It Would Win" / "Why It Would Lose" / "Why It Would Be Inconclusive". */
  readonly outcome: string;
  /**
   * Short synthesis of `insights` — the single most important reason for the
   * outcome. Generated after the insights and sized to match one of them, so
   * it renders as a peer card rather than a wall of text.
   */
  readonly summary: string;
  /** 1–4 named insights, each a labeled paragraph. */
  readonly insights: readonly BranchAnalysisInsight[];
  /**
   * Retired — `summary` now carries the takeaway. Still present on audits
   * generated before that change, so consumers must treat it as optional.
   */
  readonly conclusion?: string;
}

/** Suggested next test to run, presented when this outcome resolves. */
export interface BranchNextTest {
  /** Optional one-sentence bridge connecting the analysis to the next test. */
  readonly bridge?: string;
  /** Concise test name. */
  readonly testIdea: string;
  /** If/Then hypothesis statement. */
  readonly hypothesis: string;
  /** Brief justification for why this is the right next test. */
  readonly rationale: string;
}

export interface DecisionTreeBranch {
  // readonly recommendation: string;  // disabled — re-enable when recommendation feature is needed
  readonly nextNodeId: string;
  /**
   * Structured outcome analysis. Required for new audits. Older audits that
   * predate the structured-JSON migration may only carry `interpretation`
   * (legacy markdown blob) — frontend falls back to the old parser for those.
   */
  readonly analysis?: BranchAnalysis;
  /** Suggested next test. Same back-compat policy as `analysis`. */
  readonly nextTest?: BranchNextTest;
  /** Legacy markdown blob — kept only so existing in-flight audits still render. */
  readonly interpretation?: string;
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
  /**
   * URL path segment identifying which funnel page this test runs on.
   * Populated by the LLM during tree structure generation (e.g. "results",
   * "checkout", "" for the landing/home page). Used by the section matcher
   * to restrict screenshot selection to the correct page.
   */
  readonly targetPage?: string;
  /**
   * sectionRole of the section this test targets (e.g. "hero", "cta_banner",
   * "form"). Together with targetPage, enables deterministic section lookup
   * without lexical scoring.
   */
  readonly targetSectionRole?: string;
  /**
   * hook of the specific section this test targets (e.g. "hair_match_promise").
   * Optional — only needed when multiple sections share the same sectionRole
   * on the target page.
   */
  readonly targetSectionHook?: string;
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
  /** Competitor homepage URL. Empty string when the model could not resolve one. */
  readonly website: string;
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
  /**
   * Label + value for the Primary Objective's own metric tile (e.g.
   * "Conversion Rate Lift" / "+3-7% CR"). Optional: reports predating these
   * fields fall back to the `rpvImprovement` pair in the frontend.
   */
  readonly primaryMetricLabel?: string;
  readonly primaryMetricValue?: string;
  readonly rpvImprovement: string;
  readonly heuristicAnalysis: HeuristicAnalysis;
  readonly designSystemInsights: string;
  readonly copywritingInsights: string;
  readonly businessModelAnalysis: string;
  /**
   * The single biggest reason the funnel underperforms — a funnel problem, not a
   * description of the roadmap. Optional: absent on reports generated before this
   * field existed, which the frontend backfills from `overall_assessment`.
   */
  readonly keyFinding?: string;
  /** Synthesis of the heuristic / design / copy / business findings above. Optional for the same reason. */
  readonly insightsSummary?: string;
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
  readonly crawlAreaStats?: readonly CrawlAreaStat[];
  readonly criticalFixes?: readonly CriticalFix[];
}

// ── Roadmap generation options ──

export interface RoadmapOptions {
  readonly selectedTests: readonly TestIdea[];
  /** Ideas the operator explicitly rejected — never padded into the roadmap. */
  readonly dislikedTests?: readonly TestIdea[];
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

// ── Task tracking ──

export type TaskStatus = "pending" | "running" | "complete" | "failed";

export interface TaskRow {
  readonly id: string;
  readonly job_id: string;
  readonly name: string;
  readonly status: TaskStatus;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly error: string | null;
  readonly metadata: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export const TASK_NAMES = {
  CRAWL: "crawl",
  VISUAL_ANALYSIS: "visual-analysis",
  CLASSIFICATION: "classification",
  MANIFEST: "manifest",
  COMPETITIVE_RESEARCHER: "competitive-researcher",
  INSIGHTS_AGGREGATOR: "insights-aggregator",
  TEST_SYNTHESIZER: "test-synthesizer",
  WEBHOOK_DELIVERY: "webhook-delivery",
  DECISION_TREE: "decision-tree",
  VARIATION_GENERATION: "variation-generation",
} as const;

export type TaskName = (typeof TASK_NAMES)[keyof typeof TASK_NAMES];

// ── CRO config ──

export interface CroConfig {
  /**
   * Anthropic API key. Required: powers every CRO LLM call (visual analysis,
   * synthesis, insights, competitive research via web_search, decision tree).
   */
  readonly anthropicApiKey: string;
  /**
   * Optional. Only needed for variation image generation (Nano Banana /
   * Imagen). All analytical paths run on Claude. When unset the CRO module
   * mounts everything except `/api/cro/variation`.
   */
  readonly geminiApiKey?: string;
  readonly apiKeySecret: string;
  readonly appUrl?: string;
}

// ── Persisted request shapes (for crash recovery) ──
//
// These are the exact bodies stored in jobs.metadata so a fresh process can
// re-invoke the orchestrator after a crash. Keep these in sync with the
// audit and roadmap route handlers and AuditOptions / RoadmapGenerationOptions.

export const AuditRequestSchema = z.object({
  /**
   * Accepts incomplete input (`example.com`, `www.example.com/quiz`) and
   * normalizes to a full URL, so what lands in jobs.metadata — and what the
   * recovery sweep replays — is always navigable.
   */
  startUrl: WebsiteUrlSchema,
  runId: z.string().optional(),
  name: z.string().optional(),
  maxPages: z.number().optional(),
  objective: z.string().optional(),
  trafficVolume: z.string().optional(),
  monthlyTransactions: z.string().optional(),
  conversionRate: z.string().optional(),
  testEmail: z.string().optional(),
  viewportWidth: z.number().optional(),
  viewportHeight: z.number().optional(),
  webhookUrl: z.string().optional(),
  webhookSecret: z.string().optional(),
  /**
   * Optional second webhook fired right after the manifest is written, in
   * the Apify-compatible `crawler-complete` shape (`{ event, screenshots[],
   * count }`). Lets crobot's existing DownloadScreenshotsJob /
   * UploadToGoogleDriveJob pipeline consume our screenshots unchanged.
   * Reuses `webhookSecret` for signing.
   */
  screenshotsWebhookUrl: z.string().optional(),
  /**
   * Optional webhook fired the moment competitive research settles —
   * mid-analysis, ahead of the `audit.analysis.complete` webhook and long
   * before any roadmap exists. Carries `{ event, auditId, analysisId,
   * runId, competitors[] }` so crobot can raise a Klaviyo event naming the
   * lead's competitors while they are still deciding whether to unlock.
   * Reuses `webhookSecret` for signing.
   */
  competitorsWebhookUrl: z.string().optional(),
  // Populated after the first successful run completes; lets recovery skip
  // re-running an audit that finished but lost its completion handler.
  analysisId: z.string().optional(),
  /**
   * When true, automatically chains a roadmap-generation pass right after
   * the analysis completes (using ALL test ideas — no user selection
   * step). The roadmap fires its own `audit.roadmap.complete` webhook to
   * the same webhookUrl. Default false — preserves the legacy two-step
   * "audit → user picks tests → roadmap" flow.
   */
  autoRoadmap: z.boolean().optional().default(false),
  /**
   * When true, skip the browser crawl and re-run analysis on existing
   * screenshots. Requires `runId` to match an existing crawl on disk.
   */
  skipCrawl: z.boolean().optional(),
});
export type AuditRequest = z.infer<typeof AuditRequestSchema>;

export const RoadmapRequestSchema = z.object({
  auditId: z.string(),
  analysisId: z.string(),
  likedSlugs: z.array(z.string()),
  /** Ideas the operator explicitly rejected — excluded from roadmap padding. */
  dislikedSlugs: z.array(z.string()).optional(),
  objective: z.string().optional(),
  trafficVolume: z.string().optional(),
  monthlyTransactions: z.string().optional(),
  webhookUrl: z.string().optional(),
  webhookSecret: z.string().optional(),
});
export type RoadmapRequest = z.infer<typeof RoadmapRequestSchema>;
