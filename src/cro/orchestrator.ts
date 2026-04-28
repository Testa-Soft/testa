/**
 * CRO Audit Orchestrator — coordinates crawl + visual analysis + reactive
 * agent triggers + roadmap generation in a single pipeline.
 *
 * Bypasses the workflow engine to call crawler, classification, and agent
 * components directly. Designed to be called from API routes.
 *
 * Pipeline:
 *   Phase A (during crawl): Visual analysis fires on each captured page.
 *     Agents trigger mid-crawl as soon as their preconditions are met.
 *   Phase B (post-crawl): Dedup → classify → manifest. Remaining agents
 *     trigger once crawlComplete flips.
 *   Phase C (on demand): Decision tree + variations (after user selects tests)
 */

import { chromium } from "playwright";
import type Anthropic from "@anthropic-ai/sdk";
import type { GoogleGenAI } from "@google/genai";
import type Database from "better-sqlite3";
import { promises as fs } from "node:fs";
import type { ClaudeClient } from "../ai/claude-client.js";
import { CrawlSession, type CrawlSessionOptions } from "../workflows/funnel-crawl/crawler/crawl-session.js";
import { ScreenshotStore, resolveRunId } from "../workflows/funnel-crawl/storage/screenshot-store.js";
import { runHeuristicCrawl } from "../workflows/funnel-crawl/crawler/heuristic-crawl-loop.js";
import { TranscriptCollector } from "../workflows/funnel-crawl/crawler/transcript.js";
import { setTestEmail } from "../workflows/funnel-crawl/crawler/field-matcher.js";
import { dedupePages } from "../workflows/funnel-crawl/dedup/dedupe-pages.js";
import { classifyPage, isClassifyFallback } from "../workflows/funnel-crawl/classification/classify-page.js";
import { applyClassification } from "../workflows/funnel-crawl/classification/apply-classification.js";
import { SemanticSlugAllocator } from "../workflows/funnel-crawl/classification/semantic-slug.js";
import { writeManifest } from "../workflows/funnel-crawl/storage/manifest-writer.js";
import type { RawPageRecord, PageRecord, SectionIndexEntry, ClassificationStats, FunnelCrawlOutput } from "../workflows/funnel-crawl/schemas.js";
import type { CrawlerLogger } from "../workflows/funnel-crawl/types.js";

import { compressForAnalysis } from "./shared/image-compress.js";
import { VisualAnalyst, type VisualAnalystObservation } from "./agents/visual-analyst.js";
import { TestSynthesizer } from "./agents/test-synthesizer.js";
import { InsightsAggregator, type InsightsResult } from "./agents/insights-aggregator.js";
import { CompetitiveResearcher, type CompetitiveResult } from "./agents/competitive-researcher.js";
import { DecisionTreeBuilder, type DecisionTreeResult } from "./agents/decision-tree-builder.js";
import { matchTestsToSections } from "./shared/section-matcher.js";
import { generateVariationsForMatches } from "./shared/variation-runner.js";
import { addSlugsToTestIdeas, generateSlug, parseRangeToNumber } from "./shared/utils.js";
import { analysisRepo, roadmapRepo } from "./shared/db.js";
import { BackgroundTaskManager } from "./shared/background-tasks.js";
import type { AnalysisResult, RoadmapVariation, TestIdea } from "./shared/types.js";

// ── Types ──

export interface AuditOptions {
  readonly startUrl: string;
  readonly name?: string;
  readonly runId?: string;
  readonly maxPages?: number;
  readonly objective?: string;
  readonly trafficVolume?: string;
  readonly monthlyTransactions?: string;
  readonly conversionRate?: string;
  readonly testEmail?: string;
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
  readonly webhookUrl?: string;
  readonly webhookSecret?: string;
}

export interface AuditAnalysisResult {
  readonly auditId: string;
  readonly analysisId: string;
  readonly runId: string;
  readonly testIdeas: readonly TestIdea[];
  readonly overallAssessment: string;
  readonly insights?: InsightsResult;
  readonly competitive?: CompetitiveResult;
  readonly pageCount: number;
  readonly observationCount: number;
  readonly durationMs: number;
}

export interface RoadmapGenerationOptions {
  readonly auditId: string;
  readonly likedSlugs: readonly string[];
  readonly objective?: string;
  readonly trafficVolume?: string;
  readonly monthlyTransactions?: string;
  readonly webhookUrl?: string;
  readonly webhookSecret?: string;
}

export interface RoadmapGenerationResult {
  readonly roadmapId: string;
  readonly roadmapResult: DecisionTreeResult;
  readonly insights: InsightsResult;
  readonly competitive: CompetitiveResult;
  readonly variations: readonly RoadmapVariation[];
  readonly durationMs: number;
}

/** Mutable state that accumulates during a crawl. */
interface AuditState {
  readonly analysisId: string;
  readonly businessContext: string;
  readonly observations: VisualAnalystObservation[];
  readonly pages: RawPageRecord[];
  crawlComplete: boolean;
  /** Populated after manifest is written (post-crawl, before triggers). */
  sectionIndex: SectionIndexEntry[];
}

/** Declarative rule: when to start an agent, and what to do with the result. */
interface AgentTrigger {
  readonly name: string;
  /** Evaluated after every state change. Return true = fire the agent. */
  readonly canStart: (state: AuditState) => boolean;
  /** Can this trigger fire more than once? */
  readonly repeatable: boolean;
  /** Create and run the agent work. Receives current state (snapshot arrays). */
  readonly run: (state: Readonly<AuditState>) => Promise<unknown>;
  /** Handle result — typically update DB and/or fire webhook. */
  readonly onComplete: (result: unknown, state: AuditState) => void;
  /** Internal: has this non-repeatable trigger already fired? */
  fired: boolean;
}

// ── Orchestrator ──

export class AuditOrchestrator {
  private readonly anthropic: Anthropic;
  private readonly gemini: GoogleGenAI;
  private readonly db: Database.Database;
  private readonly appUrl: string;
  private readonly claude?: ClaudeClient;
  private readonly logger: CrawlerLogger;
  private readonly taskManager: BackgroundTaskManager;

  constructor(options: {
    readonly anthropic: Anthropic;
    readonly gemini: GoogleGenAI;
    readonly db: Database.Database;
    readonly appUrl: string;
    readonly claude?: ClaudeClient;
    readonly logger?: CrawlerLogger;
  }) {
    this.anthropic = options.anthropic;
    this.gemini = options.gemini;
    this.db = options.db;
    this.appUrl = options.appUrl;
    this.claude = options.claude;
    this.logger = options.logger ?? {
      info: (msg: string) => console.log(`[audit] ${msg}`),
      warning: (msg: string) => console.warn(`[audit] ${msg}`),
      error: (msg: string) => console.error(`[audit] ${msg}`),
    };
    this.taskManager = new BackgroundTaskManager(this.logger);
  }

  /** Expose task manager so routes can query background task status. */
  get backgroundTasks(): BackgroundTaskManager {
    return this.taskManager;
  }

  /**
   * Run the reactive audit pipeline: crawl + visual analysis + mid-crawl triggers.
   *
   * Phase A: During crawl, each captured page is analyzed visually. Agents
   *   trigger as soon as their preconditions are met (e.g. competitive starts
   *   after 3 observations).
   * Phase B: After crawl, dedup → classify → manifest. Remaining agents
   *   trigger when crawlComplete flips (insights, test-synthesizer).
   *
   * Returns once test-synthesizer completes (gates the webhook). Insights
   * and competitive may still be running in the background.
   */
  async runAudit(opts: AuditOptions): Promise<AuditAnalysisResult> {
    const pipelineStart = Date.now();
    const auditId = generateId();
    const analysisId = generateId();

    this.logger.info(
      `Starting audit ${auditId} for ${opts.startUrl}`,
    );

    // Configure test email
    if (opts.testEmail) {
      setTestEmail(opts.testEmail);
    }

    const viewportWidth = opts.viewportWidth ?? 1440;
    const viewportHeight = opts.viewportHeight ?? 1080;

    const runId = await resolveRunId({
      name: opts.name,
      runId: opts.runId,
      fallbackId: auditId,
    });

    const store = new ScreenshotStore(runId);
    await store.init();

    // Shared mutable state that accumulates during crawl
    const state: AuditState = {
      analysisId,
      businessContext: buildBusinessContext(opts),
      observations: [],
      pages: [],
      crawlComplete: false,
      sectionIndex: [],
    };

    // Define triggers — declarative rules for when agents start
    const triggers = this.buildTriggers(state, runId);

    // Phase A: Set up visual analyst + onPageCaptured callback
    const visualAnalyst = new VisualAnalyst(this.gemini);

    const sessionOptions: CrawlSessionOptions = {
      onPageCaptured: (page: RawPageRecord) => {
        state.pages.push(page);
        this.analyzePageVisually(visualAnalyst, page).then((obs) => {
          if (obs) {
            state.observations.push(obs);
            this.evaluateTriggers(triggers, state);
          }
        });
      },
    };

    const session = new CrawlSession(undefined, opts.maxPages ?? 50, sessionOptions);

    // Launch browser and crawl
    this.logger.info(`Launching browser for ${opts.startUrl}`);
    const browser = await chromium.launch({ headless: true });

    let manifest: FunnelCrawlOutput;
    try {
      const browserContext = await browser.newContext({
        viewport: { width: viewportWidth, height: viewportHeight },
        ignoreHTTPSErrors: true,
      });
      const page = await browserContext.newPage();

      // Polyfill esbuild helpers (see crawler-invariants.md R6)
      await page.addInitScript(`
        if (typeof globalThis.__defProp === 'undefined') {
          globalThis.__defProp = Object.defineProperty;
        }
        if (typeof globalThis.__name === 'undefined') {
          globalThis.__name = function(target, value) {
            return Object.defineProperty(target, 'name', { value: value, configurable: true });
          };
        }
      `);

      const transcript = new TranscriptCollector();

      await runHeuristicCrawl(opts.startUrl, {
        page,
        store,
        session,
        logger: this.logger,
        config: {
          waitAfterClick: 1000,
          viewportWidth,
          viewportHeight,
        },
        claude: this.claude,
        maxIterations: 80,
        transcript,
      });

      // Save transcript
      const transcriptEntries = transcript.toJSON();
      if (transcriptEntries.length > 0) {
        await store.writeTranscript(transcriptEntries);
      }

      // Phase B: Post-crawl pipeline
      const rawPages = [...session.getPages()];
      this.logger.info(`Crawl complete: ${rawPages.length} raw pages`);

      // Dedup
      const { kept: dedupedPages } = await dedupePages(rawPages);
      this.logger.info(
        `Dedup: ${rawPages.length} → ${dedupedPages.length} pages`,
      );

      // Classify
      const classifyModel = "claude-haiku-4-5-20251001";
      const allocator = new SemanticSlugAllocator();
      const enrichedPages: PageRecord[] = [];
      const sectionIndex: Record<string, SectionIndexEntry> = {};
      let haikuOk = 0;
      let haikuPartial = 0;
      let fallbackCount = 0;
      let collisionsResolved = 0;

      for (const rawPage of dedupedPages) {
        const llmResult = await classifyPage(rawPage, this.anthropic, classifyModel);
        const isFallback = isClassifyFallback(llmResult);
        const { page: enriched, indexEntries, fallbackSectionCount } = applyClassification(
          rawPage,
          isFallback ? null : llmResult,
          allocator,
        );
        enrichedPages.push(enriched);
        for (const entry of indexEntries) {
          sectionIndex[entry.semanticSlug] = entry;
        }
        if (isFallback) {
          fallbackCount++;
        } else if (fallbackSectionCount > 0) {
          haikuPartial++;
        } else {
          haikuOk++;
        }
      }
      collisionsResolved = allocator.collisionsResolved;

      const classificationStats: ClassificationStats = {
        haikuOk,
        haikuPartial,
        fallback: fallbackCount,
        collisionsResolved,
      };

      this.logger.info(
        `Classification: haiku=${haikuOk}, partial=${haikuPartial}, fallback=${fallbackCount}`,
      );

      // Write manifest
      manifest = await writeManifest({
        runId,
        startUrl: opts.startUrl,
        pages: enrichedPages,
        sectionIndex,
        classificationStats,
        cacheStats: { cacheHits: 0, cacheMisses: dedupedPages.length, cacheSize: 0 },
        durationMs: Date.now() - pipelineStart,
      });

      this.logger.info(
        `Manifest written: ${manifest.pageCount} pages, ${manifest.sectionCount} sections`,
      );

      // Populate section index on state for triggers to reference
      state.sectionIndex = Object.values(manifest.sectionIndex);
    } finally {
      await browser.close().catch(() => {});
    }

    // Flip crawlComplete and evaluate triggers one final time.
    // Some visual analyses may still be in-flight from the last pages —
    // wait briefly for any outstanding ones to land before triggering.
    await this.drainPendingObservations(state, 5000);

    state.crawlComplete = true;
    this.logger.info(
      `Visual analysis: ${state.observations.length} observations ready`,
    );
    this.evaluateTriggers(triggers, state);

    // Wait for test-synthesizer specifically — it gates the webhook
    await this.taskManager.waitForAgent(analysisId, "test-synthesizer");

    // Read test-synth result from DB
    const storedRaw = analysisRepo.getById(this.db, analysisId);
    const stored = storedRaw ? JSON.parse(storedRaw) : {};
    const analysisResult: AnalysisResult | undefined = stored.result;

    if (!analysisResult) {
      throw new Error(
        `Test synthesizer completed but no result found in DB for ${analysisId}`,
      );
    }

    const durationMs = Date.now() - pipelineStart;
    this.logger.info(
      `Audit ${auditId} analysis ready: analysisId=${analysisId}, duration=${durationMs}ms`,
    );

    // Fire webhook with test ideas (insights/competitive may still be running)
    if (opts.webhookUrl) {
      await this.fireAuditWebhook(opts.webhookUrl, opts.webhookSecret, {
        event: "audit.analysis.complete",
        auditId,
        analysisId,
        runId,
        testIdeas: analysisResult.testIdeas,
        overallAssessment: analysisResult.overallAssessment,
        pageCount: manifest.pageCount,
        durationMs,
      });
    }

    return {
      auditId,
      analysisId,
      runId,
      testIdeas: analysisResult.testIdeas,
      overallAssessment: analysisResult.overallAssessment,
      // These may not be available yet — background agents may still be running
      insights: stored.insights,
      competitive: stored.competitive,
      pageCount: manifest.pageCount,
      observationCount: state.observations.length,
      durationMs,
    };
  }

  /**
   * Generate a roadmap from a completed audit.
   *
   * Uses pre-computed insights + competitive from the audit phase (skips
   * redundant LLM calls), runs decision tree + variations.
   */
  async generateRoadmap(opts: RoadmapGenerationOptions): Promise<RoadmapGenerationResult> {
    const pipelineStart = Date.now();

    this.logger.info(
      `Generating roadmap for audit ${opts.auditId}, likedSlugs=${JSON.stringify(opts.likedSlugs)}`,
    );

    // Load stored analysis
    const raw = analysisRepo.getById(this.db, opts.auditId);
    if (!raw) {
      throw Object.assign(new Error("Audit not found"), { statusCode: 404 });
    }

    const stored = JSON.parse(raw);
    const analysisResult: AnalysisResult = stored.result;
    const storedRunId: string | undefined = stored.runId;
    const storedSectionIndex: SectionIndexEntry[] = stored.sectionIndex ?? [];
    const storedInsights: InsightsResult | undefined = stored.insights;
    const storedCompetitive: CompetitiveResult | undefined = stored.competitive;

    // Filter tests by liked slugs or IDs (crobot sends IDs, not slugs)
    const allTests = addSlugsToTestIdeas(analysisResult.testIdeas as TestIdea[]);
    const likedSet = new Set(opts.likedSlugs);
    const selectedTests = likedSet.size > 0
      ? allTests.filter((t) => likedSet.has(t.slug!) || likedSet.has(t.id))
      : allTests;

    this.logger.info(
      `Selected ${selectedTests.length}/${allTests.length} tests for roadmap`,
    );

    // Build observations text
    const observations = stored.observations;
    let observationsText: string;
    if (observations && Array.isArray(observations) && observations.length > 0) {
      interface StoredObs {
        readonly pageTitle: string;
        readonly pageUrl: string;
        readonly issues: readonly string[];
        readonly opportunities: readonly string[];
      }
      interface StoredBatch {
        readonly pageObservations: readonly StoredObs[];
      }
      const allObs = (observations as StoredBatch[]).flatMap((b) => b.pageObservations);
      observationsText = allObs
        .map(
          (o) =>
            `PAGE: "${o.pageTitle}" (${o.pageUrl})\n  Issues: ${o.issues.join("; ")}\n  Opportunities: ${o.opportunities.join("; ")}`,
        )
        .join("\n\n");
    } else {
      observationsText = analysisResult.overallAssessment ?? "";
    }

    // Compute baseline CR
    const trafficNum = parseRangeToNumber(opts.trafficVolume ?? "");
    const transNum = parseRangeToNumber(opts.monthlyTransactions ?? "");
    const baselineCR = trafficNum > 0 && transNum > 0 ? (transNum / trafficNum) * 100 : 0;

    // Use cached insights + competitive, only run decision tree + variations
    const decisionTreeBuilder = new DecisionTreeBuilder(this.anthropic);

    const [decisionTreeResult, variations] = await Promise.all([
      decisionTreeBuilder.build(
        selectedTests,
        observationsText,
        {
          objective: opts.objective ?? "General conversion optimization",
          trafficVolume: opts.trafficVolume ?? "Unknown",
          monthlyTransactions: opts.monthlyTransactions ?? "Unknown",
          baselineCR,
        },
        allTests,
      ),
      this.generateVariations(storedRunId, storedSectionIndex, selectedTests),
    ]);

    // Merge variation URLs into decision tree nodes
    let enrichedTree = decisionTreeResult;
    if (variations.length > 0) {
      const slugToUrl = new Map(
        variations.map((v) => [v.testSlug, v.variationUrl]),
      );
      const enrichedNodes = decisionTreeResult.decisionTree.nodes.map((node) => {
        const nodeSlug = generateSlug(node.name);
        const variationUrl = slugToUrl.get(nodeSlug);
        return variationUrl ? { ...node, variationUrl } : node;
      });
      enrichedTree = {
        ...decisionTreeResult,
        decisionTree: { ...decisionTreeResult.decisionTree, nodes: enrichedNodes },
      };
    }

    // Ensure insights + competitive are available — wait if still pending,
    // but never fire a webhook with incomplete data.
    let insights = storedInsights;
    let competitive = storedCompetitive;

    if (!insights || !competitive) {
      this.logger.info(
        `Roadmap waiting for precomputed data (insights=${!!insights}, competitive=${!!competitive})`,
      );

      // Check if background agents have permanently failed — fast-fail
      if (this.taskManager.hasFailed(opts.auditId)) {
        const failedTasks = this.taskManager
          .getByAnalysisId(opts.auditId)
          .filter((t) => t.status === "failed");
        this.logger.error(
          `Background agents failed: ${failedTasks.map((t) => t.agentName).join(", ")}`,
        );
      }

      const MAX_WAIT_MS = 30 * 60 * 1000; // 30 minutes
      const deadline = Date.now() + MAX_WAIT_MS;
      let pollInterval = 5_000; // start at 5s, ramp up

      while ((!insights || !competitive) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, pollInterval));
        // Exponential backoff: 5s → 10s → 20s → 40s → cap at 60s
        pollInterval = Math.min(pollInterval * 2, 60_000);
        const freshRaw = analysisRepo.getById(this.db, opts.auditId);
        if (freshRaw) {
          const fresh = JSON.parse(freshRaw);
          insights = fresh.insights ?? undefined;
          competitive = fresh.competitive ?? undefined;
        }

        // Check if all background agents have settled and data is still missing
        if (this.taskManager.allSettled(opts.auditId) && (!insights || !competitive)) {
          break;
        }
      }

      if (!insights || !competitive) {
        throw new Error(
          `Cannot generate roadmap: analysis ${opts.auditId} is missing precomputed data ` +
            `after polling (insights=${!!insights}, competitive=${!!competitive}).`,
        );
      }

      this.logger.info(`Precomputed data available — proceeding with roadmap`);
    }

    // Save roadmap
    const roadmapId = generateId();
    roadmapRepo.save(this.db, roadmapId, JSON.stringify({
      ...enrichedTree,
      heuristicAnalysis: insights.heuristicAnalysis,
      designSystemInsights: insights.designSystemInsights,
      copywritingInsights: insights.copywritingInsights,
      businessModelAnalysis: insights.businessModelAnalysis,
      competitivePositioning: competitive.competitivePositioning,
    }));

    const durationMs = Date.now() - pipelineStart;
    this.logger.info(
      `Roadmap ${roadmapId} complete: nodes=${enrichedTree.decisionTree.nodes.length}, ` +
        `variations=${variations.length}, duration=${durationMs}ms`,
    );

    // Fire webhook
    if (opts.webhookUrl) {
      await this.fireAuditWebhook(opts.webhookUrl, opts.webhookSecret, {
        event: "audit.roadmap.complete",
        auditId: opts.auditId,
        runId: storedRunId,
        roadmapId,
        shareUrl: `${this.appUrl}/?roadmap=${roadmapId}`,
        ...enrichedTree,
        heuristicAnalysis: insights.heuristicAnalysis,
        designSystemInsights: insights.designSystemInsights,
        copywritingInsights: insights.copywritingInsights,
        businessModelAnalysis: insights.businessModelAnalysis,
        competitivePositioning: competitive.competitivePositioning,
        variations,
        durationMs,
      });
    }

    return {
      roadmapId,
      roadmapResult: enrichedTree,
      insights,
      competitive,
      variations,
      durationMs,
    };
  }

  // ── Trigger system ──

  /**
   * Build declarative agent triggers. Each trigger defines a precondition
   * and an agent to fire when the precondition is met.
   */
  private buildTriggers(state: AuditState, resolvedRunId: string): AgentTrigger[] {
    const competitiveResearcher = new CompetitiveResearcher(this.gemini, this.anthropic);
    const insightsAggregator = new InsightsAggregator(this.anthropic);
    const testSynthesizer = new TestSynthesizer(this.anthropic, this.gemini);

    return [
      {
        name: "competitive-researcher",
        canStart: (s) => s.observations.length >= 3,
        repeatable: false,
        fired: false,
        run: (s) => competitiveResearcher.research(
          [...s.observations],
          s.businessContext,
        ),
        onComplete: (result) => {
          this.updateAnalysisField(state.analysisId, "competitive", result);
        },
      },
      {
        name: "insights-aggregator",
        canStart: (s) => s.crawlComplete,
        repeatable: false,
        fired: false,
        run: (s) => insightsAggregator.aggregate(
          [...s.observations],
          s.businessContext,
        ),
        onComplete: (result) => {
          this.updateAnalysisField(state.analysisId, "insights", result);
        },
      },
      {
        name: "test-synthesizer",
        canStart: (s) => s.crawlComplete,
        repeatable: false,
        fired: false,
        run: (s) => testSynthesizer.synthesize(
          [...s.observations],
          s.businessContext,
        ),
        onComplete: (result, s) => {
          // Build the core analysis payload
          const observationsData = [{
            pageObservations: s.observations.map((o) => ({
              pageUrl: o.pageUrl,
              pageTitle: o.pageTitle,
              issues: o.issues,
              opportunities: o.opportunities,
              heuristicNotes: o.heuristicNotes,
            })),
            crossPagePatterns: [],
            quickWins: [],
          }];

          const coreData: Record<string, unknown> = {
            result,
            runId: resolvedRunId,
            sectionIndex: s.sectionIndex,
            observations: observationsData,
          };

          // Merge with any partial record (competitive may have landed first)
          const existing = analysisRepo.getById(this.db, s.analysisId);
          if (existing) {
            const partial = JSON.parse(existing);
            // Preserve fields that background agents already wrote
            if (partial.competitive) coreData.competitive = partial.competitive;
            if (partial.insights) coreData.insights = partial.insights;
            analysisRepo.update(
              this.db,
              s.analysisId,
              JSON.stringify(coreData),
            );
          } else {
            analysisRepo.save(
              this.db,
              s.analysisId,
              JSON.stringify(coreData),
            );
          }
          this.logger.info(
            `[test-synthesizer] saved analysis ${s.analysisId} to DB`,
          );
        },
      },
    ];
  }

  /**
   * Evaluate all triggers against current state. Fires agents via
   * BackgroundTaskManager when preconditions are met.
   */
  private evaluateTriggers(
    triggers: readonly AgentTrigger[],
    state: AuditState,
  ): void {
    for (const trigger of triggers) {
      if (trigger.fired && !trigger.repeatable) continue;
      if (!trigger.canStart(state)) continue;

      trigger.fired = true;
      this.logger.info(`[trigger] ${trigger.name} activated (obs=${state.observations.length})`);

      this.taskManager.enqueue({
        analysisId: state.analysisId,
        agentName: trigger.name,
        fn: () => trigger.run(state),
        onComplete: (result) => trigger.onComplete(result, state),
        maxRetries: 2,
      });
    }
  }

  // ── Private helpers ──

  /**
   * Wait up to `timeoutMs` for any in-flight visual analyses to land.
   * Polls every 200ms checking if observations count has stabilized.
   */
  private async drainPendingObservations(
    state: AuditState,
    timeoutMs: number,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastCount = state.observations.length;
    let stableFor = 0;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      if (state.observations.length === lastCount) {
        stableFor += 200;
        if (stableFor >= 1000) return; // stable for 1s — done
      } else {
        lastCount = state.observations.length;
        stableFor = 0;
      }
    }
  }

  private async analyzePageVisually(
    analyst: VisualAnalyst,
    page: RawPageRecord,
  ): Promise<VisualAnalystObservation | null> {
    try {
      const screenshotBuffer = await fs.readFile(page.fullPageScreenshotAbsolutePath);
      const compressed = await compressForAnalysis(screenshotBuffer);
      return await analyst.analyze(
        {
          url: page.url,
          title: page.title,
          pageType: page.pageType,
          seq: page.seq,
        },
        compressed,
      );
    } catch (err) {
      this.logger.warning(
        `Visual analysis failed for page ${page.seq} (${page.url}): ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return null;
    }
  }

  /**
   * Update a single field on a stored analysis record.
   * Creates the record if it doesn't exist (race with test-synthesizer).
   */
  private updateAnalysisField(
    analysisId: string,
    field: string,
    value: unknown,
  ): void {
    const raw = analysisRepo.getById(this.db, analysisId);
    if (!raw) {
      // Analysis not saved yet (test-synth hasn't finished).
      // Save a partial record that test-synth will overwrite.
      this.logger.info(
        `[bg] ${field} ready before analysis saved — storing partial for ${analysisId}`,
      );
      analysisRepo.save(
        this.db,
        analysisId,
        JSON.stringify({ [field]: value }),
      );
      return;
    }

    const data = JSON.parse(raw);
    data[field] = value;
    analysisRepo.update(this.db, analysisId, JSON.stringify(data));
    this.logger.info(`[bg] ${field} written to DB for ${analysisId}`);
  }

  private async generateVariations(
    runId: string | undefined,
    sectionIndex: readonly SectionIndexEntry[],
    selectedTests: readonly TestIdea[],
  ): Promise<readonly RoadmapVariation[]> {
    if (!runId || sectionIndex.length === 0) {
      return [];
    }

    try {
      const matches = matchTestsToSections(selectedTests, sectionIndex);
      if (matches.length === 0) return [];

      return await generateVariationsForMatches(
        this.gemini,
        matches,
        `audit-var-${Date.now()}`,
        this.appUrl,
      );
    } catch (err) {
      this.logger.error(
        `Variation generation failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  private async fireAuditWebhook(
    webhookUrl: string,
    webhookSecret: string | undefined,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (webhookSecret) {
      headers["X-Webhook-Secret"] = webhookSecret;
    }

    try {
      this.logger.info(`[webhook] Firing ${payload.event} to ${webhookUrl}`);
      const response = await fetch(webhookUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      });

      if (response.ok) {
        this.logger.info(`[webhook] Delivered (${response.status})`);
      } else {
        this.logger.error(
          `[webhook] ${response.status}: ${await response.text().catch(() => "(no body)")}`,
        );
      }
    } catch (err) {
      this.logger.error(
        `[webhook] Delivery failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

// ── Helpers ──

function generateId(): string {
  return (
    Math.random().toString(36).substring(2, 15) +
    Math.random().toString(36).substring(2, 15)
  );
}

function buildBusinessContext(opts: AuditOptions): string {
  const parts: string[] = [];

  if (opts.objective) {
    parts.push(`PRIMARY OBJECTIVE: ${opts.objective}`);
  }
  if (opts.trafficVolume) {
    parts.push(`MONTHLY TRAFFIC: ${opts.trafficVolume}`);
  }
  if (opts.monthlyTransactions) {
    parts.push(`MONTHLY TRANSACTIONS: ${opts.monthlyTransactions}`);
  }
  if (opts.conversionRate) {
    parts.push(`CONVERSION RATE: ${opts.conversionRate}`);
  }

  return parts.length > 0
    ? parts.join("\n")
    : "General conversion optimization audit";
}
