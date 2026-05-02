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
import { validateRoadmapCompleteness } from "./shared/roadmap-validator.js";
import { matchTestsToSections } from "./shared/section-matcher.js";
import { generateVariationsForMatches, computeVariationUrls } from "./shared/variation-runner.js";
import { addSlugsToTestIdeas, generateSlug, parseRangeToNumber } from "./shared/utils.js";
import { computeCrawlAreaStats } from "./shared/crawl-area-stats.js";
import { analysisRepo, roadmapRepo, jobRepo, taskRepo, observationRepo } from "./shared/db.js";
import { BackgroundTaskManager } from "./shared/background-tasks.js";
import type { AnalysisResult, CrawlAreaStat, CriticalFix, ImagePart, RoadmapVariation, TestIdea } from "./shared/types.js";
import { TASK_NAMES } from "./shared/types.js";
import { generateWithClaude } from "./shared/claude-cro.js";
import { batchObservationSchema, OBSERVATION_SCHEMA_HINT, type BatchObservation } from "./shared/batch-analysis.js";
import { OBSERVATION_SYSTEM_INSTRUCTION, buildObservationPrompt } from "./shared/prompts.js";
import { metrics } from "../observability/datadog-metrics.js";
import { createLogger } from "../logger.js";
import { logEvent } from "../observability/event-log.js";
import { generateAuditId } from "./shared/audit-id.js";
import { MODELS } from "../config.js";
import type pino from "pino";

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
  /** If provided, task records will be created under this job ID. */
  readonly jobId?: string;
  /**
   * Caller-supplied audit ID. When present, this value is used as the
   * single ID for `auditId`, `analysisId`, and (unless a separate
   * `runId` / `name` is provided) the screenshot folder. When absent,
   * the orchestrator generates a fresh `aud_xxx` ID. Routes typically
   * pass this in so the same ID is returned in the 202 response.
   */
  readonly auditId?: string;
}

export interface AuditAnalysisResult {
  readonly auditId: string;
  readonly analysisId: string;
  readonly runId: string;
  readonly testIdeas: readonly TestIdea[];
  readonly criticalFixes?: readonly CriticalFix[];
  readonly crawlAreaStats?: readonly CrawlAreaStat[];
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
  /** If provided, job status will be updated as roadmap progresses. */
  readonly roadmapJobId?: string;
  /**
   * Caller-supplied roadmap ID. When present, the orchestrator stores the
   * roadmap under this ID instead of generating a fresh one — keeps the
   * job-tracking ID and the persisted roadmap ID in sync.
   */
  readonly roadmapId?: string;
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
  readonly jobId?: string;
  readonly businessContext: string;
  readonly observations: VisualAnalystObservation[];
  readonly pages: RawPageRecord[];
  /** Pages whose visual analysis failed (Gemini 503, etc.) — retried persistently. */
  readonly failedPages: RawPageRecord[];
  /** Promises for in-flight visual analyses — used to wait for all to complete. */
  readonly pendingAnalyses: Promise<void>[];
  crawlComplete: boolean;
  /** Populated after manifest is written (post-crawl, before triggers). */
  sectionIndex: SectionIndexEntry[];
  /** Crawl area stats computed from classified pages. */
  crawlAreaStats: readonly CrawlAreaStat[];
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
  /** Structured pino logger for `event=...` payloads. Distinct from `logger`,
   *  which is the string-only `CrawlerLogger` interface used by shared code. */
  private readonly pinoLog: pino.Logger = createLogger("orchestrator");
  private readonly taskManager: BackgroundTaskManager;
  /** Track task start times for per-step duration metrics. */
  private readonly taskStarts = new Map<string, { name: string; startedAt: number }>();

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
    this.taskManager = new BackgroundTaskManager(this.logger, options.db);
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
    // Single ID for the whole audit. Falls back to fresh generation
    // when the caller didn't pre-allocate one. `analysisId` is just an
    // alias today — the separate-ID era is over.
    const auditId = opts.auditId ?? generateAuditId();
    const analysisId = auditId;

    logEvent(this.pinoLog, "info", {
      event: "AUDIT_STARTED",
      auditId,
      analysisId,
      jobId: opts.jobId,
      startUrl: opts.startUrl,
      objective: opts.objective,
      maxPages: opts.maxPages,
    });

    // Configure test email
    if (opts.testEmail) {
      setTestEmail(opts.testEmail);
    }

    const viewportWidth = opts.viewportWidth ?? 1440;
    const viewportHeight = opts.viewportHeight ?? 1080;

    // runId is the screenshot folder name. With the unified-ID world,
    // it equals auditId for new audits. Legacy callers can still force
    // an explicit `runId` or use a slugified `name` for backwards
    // compatibility — kept so existing fixtures and webhooks don't break.
    const runId = (opts.runId || opts.name)
      ? await resolveRunId({
          name: opts.name,
          runId: opts.runId,
          fallbackId: auditId,
        })
      : auditId;

    const store = new ScreenshotStore(runId);
    await store.init();

    // Shared mutable state that accumulates during crawl
    const state: AuditState = {
      analysisId,
      jobId: opts.jobId,
      businessContext: buildBusinessContext(opts),
      observations: [],
      pages: [],
      failedPages: [],
      pendingAnalyses: [],
      crawlComplete: false,
      sectionIndex: [],
      crawlAreaStats: [],
    };

    // Define triggers — declarative rules for when agents start
    const triggers = this.buildTriggers(state, runId);

    // Phase A: Set up visual analyst + onPageCaptured callback
    const visualAnalyst = new VisualAnalyst(this.gemini);

    const sessionOptions: CrawlSessionOptions = {
      onPageCaptured: (page: RawPageRecord) => {
        state.pages.push(page);
        logEvent(this.pinoLog, "info", {
          event: "AUDIT_CRAWL_PAGE_CAPTURED",
          auditId,
          analysisId,
          runId,
          url: page.url,
          pageIndex: state.pages.length,
          sectionCount: page.sections.length,
        });
        metrics.count("crawl.page.captured", 1);

        const analysisPromise = this.analyzePageVisually(visualAnalyst, page).then((obs) => {
          if (obs) {
            state.observations.push(obs);
            const issuesCount = obs.issues?.length ?? 0;
            const opportunitiesCount = obs.opportunities?.length ?? 0;
            logEvent(this.pinoLog, "info", {
              event: "AUDIT_OBSERVATION_RECORDED",
              auditId,
              analysisId,
              runId,
              pageUrl: obs.pageUrl,
              issuesCount,
              opportunitiesCount,
              findingsCount: issuesCount + opportunitiesCount,
            });
            metrics.count("crawl.observation.recorded", 1, {
              has_findings: issuesCount + opportunitiesCount > 0 ? "true" : "false",
            });
            // Persist immediately so a VM restart mid-crawl doesn't drop
            // partial work. Hydrated back into state on resume.
            try {
              observationRepo.upsertRecorded(
                this.db,
                analysisId,
                obs.pageUrl,
                JSON.stringify(obs),
              );
            } catch (err) {
              this.logger.error(
                `[obs-persist] failed to persist observation for ${obs.pageUrl}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            this.evaluateTriggers(triggers, state);
          } else {
            state.failedPages.push(page);
            logEvent(this.pinoLog, "warn", {
              event: "AUDIT_OBSERVATION_FAILED",
              auditId,
              analysisId,
              runId,
              pageUrl: page.url,
            });
            metrics.count("crawl.observation.failed", 1);
            try {
              observationRepo.upsertFailed(this.db, analysisId, page.url);
            } catch (err) {
              this.logger.error(
                `[obs-persist] failed to mark failed observation for ${page.url}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        });
        state.pendingAnalyses.push(analysisPromise);
      },
    };

    const session = new CrawlSession(undefined, opts.maxPages ?? 50, sessionOptions);

    // Launch browser and crawl
    const crawlTaskId = this.createAndStartTask(opts.jobId, TASK_NAMES.CRAWL);
    const visualTaskId = this.createAndStartTask(opts.jobId, TASK_NAMES.VISUAL_ANALYSIS);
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
      this.completeTask(crawlTaskId);

      // Dedup. Threshold ramps with budget consumption — loose when we
      // have headroom, aggressive only as we approach the cap. See
      // crawler-invariants R16 + chooseDedupThreshold for the policy.
      const dedupBudget = opts.maxPages ?? 50;
      const { kept: dedupedPages, removed: dedupedRemoved, thresholdUsed } =
        await dedupePages(rawPages, { maxPages: dedupBudget });
      logEvent(this.pinoLog, "info", {
        event: "AUDIT_CRAWL_DEDUP_COMPLETE",
        auditId,
        analysisId,
        runId,
        rawPages: rawPages.length,
        keptPages: dedupedPages.length,
        removedPages: dedupedRemoved.length,
        thresholdUsed,
        budgetMaxPages: dedupBudget,
        budgetFraction: rawPages.length / dedupBudget,
      });

      // Classify
      const classifyTaskId = this.createAndStartTask(opts.jobId, TASK_NAMES.CLASSIFICATION);
      const classifyModel = MODELS.claudeHaiku;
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

        // Per-page classification log — the field that explains why a page
        // landed (or didn't land) under a given crawl-area category. Grep on
        // event=AUDIT_CLASSIFY_PAGE_DONE to inspect classification at scale.
        logEvent(this.pinoLog, "info", {
          event: "AUDIT_CLASSIFY_PAGE_DONE",
          auditId,
          analysisId,
          runId,
          url: enriched.url,
          pageRole: enriched.pageRole,
          pageType: enriched.pageType,
          sectionRoles: enriched.sections.map((s) => s.sectionRole),
          sectionCount: enriched.sections.length,
          fallback: isFallback,
          partial: !isFallback && fallbackSectionCount > 0,
        });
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
      this.completeTask(classifyTaskId);

      // Write manifest
      const manifestTaskId = this.createAndStartTask(opts.jobId, TASK_NAMES.MANIFEST);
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
      this.completeTask(manifestTaskId);

      // Compute crawl area stats from classified pages + observations
      state.crawlAreaStats = computeCrawlAreaStats(enrichedPages, state.observations);
      logEvent(this.pinoLog, "info", {
        event: "AUDIT_CRAWL_AREA_STATS_COMPUTED",
        auditId,
        analysisId,
        runId,
        categoryCount: state.crawlAreaStats.length,
        totalPages: enrichedPages.length,
        totalObservations: state.observations.length,
        stats: state.crawlAreaStats.map((s) => ({
          slug: s.slug,
          category: s.category,
          sectionCount: s.sectionCount,
          pageCount: s.pageCount,
          findingsCount: s.findingsCount,
        })),
      });
      // Per-area metric so dashboards can chart category counts over time.
      for (const s of state.crawlAreaStats) {
        metrics.gauge("crawl.area.findings", s.findingsCount, { slug: s.slug });
        metrics.gauge("crawl.area.pages", s.pageCount, { slug: s.slug });
        metrics.gauge("crawl.area.sections", s.sectionCount, { slug: s.slug });
      }

      // Populate section index on state for triggers to reference
      state.sectionIndex = Object.values(manifest.sectionIndex);
    } finally {
      await browser.close().catch(() => {});
    }

    // Wait for ALL in-flight visual analyses to complete before triggering
    // post-crawl agents. This prevents the race condition where the
    // test-synthesizer fires with 0 observations.
    await Promise.race([
      Promise.allSettled(state.pendingAnalyses),
      new Promise((resolve) => setTimeout(resolve, 120_000)), // 2-minute timeout
    ]);

    // Persistent retry loop: keep retrying failed pages with Claude Haiku
    // until all pages are analyzed or 30-minute budget is exhausted.
    // Gemini 503 is transient — over 30 minutes, Claude picks up the slack.
    if (state.failedPages.length > 0) {
      this.logger.info(
        `${state.failedPages.length}/${state.pages.length} pages failed visual analysis — ` +
          `starting persistent retry loop (30 min budget)`,
      );
      await this.retryFailedPagesLoop(state);
    }

    // Final gate: if we still have 0 observations after all retries, throw
    if (state.observations.length === 0 && state.pages.length > 0) {
      throw new Error(
        `Visual analysis failed for all ${state.pages.length} pages after exhausting ` +
          `retry budget. Cannot produce meaningful audit results.`,
      );
    }

    state.crawlComplete = true;
    this.completeTask(visualTaskId);
    this.logger.info(
      `Visual analysis: ${state.observations.length} observations ready` +
        (state.failedPages.length > 0
          ? ` (${state.failedPages.length} pages still failed — proceeding with best effort)`
          : ` (all pages analyzed)`),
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
      const webhookTaskId = this.createAndStartTask(opts.jobId, TASK_NAMES.WEBHOOK_DELIVERY);
      try {
        await this.fireAuditWebhook(opts.webhookUrl, opts.webhookSecret, {
          event: "audit.analysis.complete",
          auditId,
          analysisId,
          runId,
          testIdeas: analysisResult.testIdeas,
          criticalFixes: analysisResult.criticalFixes ?? [],
          crawlAreaStats: state.crawlAreaStats,
          overallAssessment: analysisResult.overallAssessment,
          pageCount: manifest.pageCount,
          durationMs,
        });
        this.completeTask(webhookTaskId);
      } catch (err) {
        this.failTask(webhookTaskId, err instanceof Error ? err.message : String(err));
      }
    }

    return {
      auditId,
      analysisId,
      runId,
      testIdeas: analysisResult.testIdeas,
      criticalFixes: analysisResult.criticalFixes ?? [],
      crawlAreaStats: state.crawlAreaStats,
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
    const storedCrawlAreaStats: readonly CrawlAreaStat[] = stored.crawlAreaStats ?? [];
    const storedCriticalFixes: readonly CriticalFix[] = analysisResult.criticalFixes ?? [];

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

    // Build progress callback for job tracking
    const updateJobStep = opts.roadmapJobId
      ? (step: string, detail?: string) => {
          const fullStep = detail ? `${step} (${detail})` : step;
          jobRepo.updateStatus(this.db, opts.roadmapJobId!, "running", fullStep);
        }
      : undefined;

    // Build decision tree (await this — it's the critical path)
    const decisionTreeTaskId = this.createAndStartTask(opts.roadmapJobId, TASK_NAMES.DECISION_TREE);
    const decisionTreeBuilder = new DecisionTreeBuilder(this.anthropic);
    updateJobStep?.("Building decision tree");

    const decisionTreeResult = await decisionTreeBuilder.build(
      selectedTests,
      observationsText,
      {
        objective: opts.objective ?? "General conversion optimization",
        trafficVolume: opts.trafficVolume ?? "Unknown",
        monthlyTransactions: opts.monthlyTransactions ?? "Unknown",
        baselineCR,
      },
      allTests,
      updateJobStep,
    );

    this.completeTask(decisionTreeTaskId);

    // Match ALL decision tree nodes (not just selectedTests) to section screenshots
    // so that LLM-generated filler nodes also get variation images.
    const variationRunId = `audit-var-${Date.now()}`;
    const matchableNodes = decisionTreeResult.decisionTree.nodes.map((node) => ({
      id: node.id,
      name: node.name,
      hypothesis: node.hypothesis,
      slug: generateSlug(node.name),
    }));
    const matches = storedRunId && storedSectionIndex.length > 0
      ? matchTestsToSections(matchableNodes, storedSectionIndex)
      : [];
    const variations = computeVariationUrls(matches, variationRunId, this.appUrl);

    // Build a short business context string for Gemini variation prompts
    const geminiBusinessContext = [
      opts.objective,
      analysisResult.overallAssessment?.slice(0, 300),
    ].filter(Boolean).join(". ");

    // Fire variation image generation in background (non-blocking)
    if (matches.length > 0) {
      const variationTaskId = this.createAndStartTask(opts.roadmapJobId, TASK_NAMES.VARIATION_GENERATION);
      generateVariationsForMatches(this.gemini, matches, variationRunId, this.appUrl, geminiBusinessContext || undefined)
        .then((results) => {
          this.logger.info(
            `[roadmap:bg-variations] Complete: ${results.length}/${matches.length} generated`,
          );
          this.completeTask(variationTaskId);
        })
        .catch((err) => {
          this.logger.error(
            `[roadmap:bg-variations] Failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.failTask(variationTaskId, err instanceof Error ? err.message : String(err));
        });
    }

    // Merge variation URLs into decision tree nodes
    let enrichedTree = decisionTreeResult;
    if (variations.length > 0) {
      const slugToUrl = new Map(
        variations.map((v) => [v.testSlug, v.variationUrl]),
      );
      this.logger.info(
        `[roadmap:merge] ${variations.length} variations available: ${[...slugToUrl.keys()].join(", ")}`,
      );

      const enrichedNodes = decisionTreeResult.decisionTree.nodes.map((node) => {
        const nodeSlug = generateSlug(node.name);
        const variationUrl = slugToUrl.get(nodeSlug);
        if (variationUrl) {
          this.logger.info(
            `[roadmap:merge] Matched node "${node.name}" (slug="${nodeSlug}") → ${variationUrl}`,
          );
        } else {
          this.logger.info(
            `[roadmap:merge] No match for node "${node.name}" (slug="${nodeSlug}")`,
          );
        }
        return variationUrl ? { ...node, variationUrl } : node;
      });

      const matchCount = enrichedNodes.filter((n) => "variationUrl" in n).length;
      this.logger.info(
        `[roadmap:merge] Matched ${matchCount}/${enrichedNodes.length} nodes with variation URLs`,
      );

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
      updateJobStep?.("Waiting for insights/competitive data");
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

      // Re-trigger missing agents directly with available data
      if (!competitive) {
        this.logger.warning(
          `[roadmap] Competitive data missing — re-triggering with available data`,
        );
        try {
          const researcher = new CompetitiveResearcher(this.gemini, this.anthropic);
          const storedObs = stored.observations;
          const minimalObs: VisualAnalystObservation[] =
            storedObs?.flatMap((b: any) =>
              b.pageObservations?.map((o: any) => ({
                pageUrl: o.pageUrl ?? "",
                pageTitle: o.pageTitle ?? "",
                issues: o.issues ?? [],
                opportunities: o.opportunities ?? [],
                heuristicNotes: o.heuristicNotes ?? {},
                summary: "",
              })) ?? [],
            ) ?? [];

          competitive = await Promise.race([
            researcher.research(minimalObs, opts.objective ?? ""),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("timeout")), 120_000),
            ),
          ]);
          this.updateAnalysisField(opts.auditId, "competitive", competitive);
        } catch (err) {
          this.logger.warning(
            `[roadmap] Re-trigger competitive failed: ${err instanceof Error ? err.message : err} — using fallback`,
          );
          competitive = {
            competitivePositioning: {
              description: "Competitive analysis unavailable.",
              competitors: [],
              insight: "Unable to generate competitive insights.",
            },
          };
        }
      }

      if (!insights) {
        this.logger.warning(`[roadmap] Insights missing — re-triggering`);
        try {
          const aggregator = new InsightsAggregator(this.anthropic);
          const storedObs = stored.observations;
          const minimalObs: VisualAnalystObservation[] =
            storedObs?.flatMap((b: any) =>
              b.pageObservations?.map((o: any) => ({
                pageUrl: o.pageUrl ?? "",
                pageTitle: o.pageTitle ?? "",
                issues: o.issues ?? [],
                opportunities: o.opportunities ?? [],
                heuristicNotes: o.heuristicNotes ?? {},
                summary: "",
              })) ?? [],
            ) ?? [];

          insights = await Promise.race([
            aggregator.aggregate(minimalObs, opts.objective ?? ""),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("timeout")), 120_000),
            ),
          ]);
          this.updateAnalysisField(opts.auditId, "insights", insights);
        } catch (err) {
          this.logger.warning(
            `[roadmap] Re-trigger insights failed: ${err instanceof Error ? err.message : err} — using fallback`,
          );
          insights = {
            heuristicAnalysis: {
              usability: "Assessment unavailable", usabilityScore: 5,
              clarity: "Assessment unavailable", clarityScore: 5,
              friction: "Assessment unavailable", frictionScore: 5,
              trust: "Assessment unavailable", trustScore: 5,
              style: "Assessment unavailable", styleScore: 5,
            },
            designSystemInsights: "Design system insights unavailable.",
            copywritingInsights: "Copywriting insights unavailable.",
            businessModelAnalysis: "Business model analysis unavailable.",
          };
        }
      }

      this.logger.info(`Precomputed data available — proceeding with roadmap`);
    }

    // Save roadmap. Caller (routes) passes roadmapId so the job-tracking
    // ID and the persisted ID are the same string. Falls back to a fresh
    // generation only when called outside the routes (e.g. tests).
    const roadmapId = opts.roadmapId ?? generateId();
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

    // Validate roadmap completeness before delivery (safety net)
    const roadmapValidation = validateRoadmapCompleteness(enrichedTree);
    if (!roadmapValidation.valid) {
      this.logger.warning(
        `[roadmap] Delivering roadmap with ${roadmapValidation.issues.length} validation issues: ` +
          roadmapValidation.issues.map((i) => `${i.field}: ${i.problem}`).join("; "),
      );
    }

    // Fire webhook
    if (opts.webhookUrl) {
      const webhookTaskId = this.createAndStartTask(opts.roadmapJobId, TASK_NAMES.WEBHOOK_DELIVERY);
      try {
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
          crawlAreaStats: storedCrawlAreaStats,
          criticalFixes: storedCriticalFixes,
          variations,
          durationMs,
        });
        this.completeTask(webhookTaskId);
      } catch (err) {
        this.failTask(webhookTaskId, err instanceof Error ? err.message : String(err));
      }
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

  // ── Task tracking helpers ──

  /** Create a task record and immediately mark it as running. Returns the task ID or undefined. */
  private createAndStartTask(jobId: string | undefined, name: string): string | undefined {
    if (!jobId) return undefined;
    try {
      const taskId = `task-${name}-${Date.now()}`;
      taskRepo.create(this.db, taskId, jobId, name);
      taskRepo.start(this.db, taskId);
      this.taskStarts.set(taskId, { name, startedAt: Date.now() });
      logEvent(this.pinoLog, "info", {
        event: "AUDIT_STEP_STARTED",
        step: name,
        jobId,
        taskId,
      });
      return taskId;
    } catch (err) {
      this.logger.error(
        `[task-tracking] create failed for ${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  private completeTask(taskId: string | undefined): void {
    if (!taskId) return;
    try {
      taskRepo.complete(this.db, taskId);
    } catch (err) {
      this.logger.error(
        `[task-tracking] complete failed for ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.emitStepMetric(taskId, "success");
  }

  private failTask(taskId: string | undefined, error: string): void {
    if (!taskId) return;
    try {
      taskRepo.fail(this.db, taskId, error);
    } catch (err) {
      this.logger.error(
        `[task-tracking] fail failed for ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.emitStepMetric(taskId, "failure", error);
  }

  /**
   * Emit per-step metrics + structured info log when a task transitions to a
   * terminal state. Pipeline steps include CRAWL, VISUAL_ANALYSIS,
   * CLASSIFICATION, MANIFEST, DECISION_TREE, VARIATION_GENERATION,
   * COMPETITIVE_RESEARCHER, INSIGHTS_AGGREGATOR, TEST_SYNTHESIZER, and
   * WEBHOOK_DELIVERY — see `TASK_NAMES`.
   */
  private emitStepMetric(taskId: string, outcome: "success" | "failure", error?: string): void {
    const start = this.taskStarts.get(taskId);
    if (!start) return;
    this.taskStarts.delete(taskId);
    const durationMs = Date.now() - start.startedAt;
    metrics.distribution("step.duration_ms", durationMs, {
      step: start.name,
      outcome,
    });
    metrics.count("step.completed", 1, { step: start.name, outcome });
    const event = outcome === "success" ? "AUDIT_STEP_COMPLETED" : "AUDIT_STEP_FAILED";
    logEvent(this.pinoLog, outcome === "success" ? "info" : "error", {
      event,
      step: start.name,
      taskId,
      durationMs,
      ...(error ? { err: error } : {}),
    });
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
        canStart: (s) => s.observations.length >= 3 || s.crawlComplete,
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
        canStart: (s) => s.crawlComplete && s.failedPages.length === 0,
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
        canStart: (s) => s.crawlComplete && s.failedPages.length === 0,
        repeatable: false,
        fired: false,
        run: (s) => {
          this.logger.info(
            `[test-synthesizer] Launching with ${s.observations.length} observations, ` +
            `${s.pages.length} pages, ${s.pendingAnalyses.length} tracked analyses`,
          );
          return testSynthesizer.synthesize(
            [...s.observations],
            s.businessContext,
          );
        },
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
            crawlAreaStats: s.crawlAreaStats,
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
        jobId: state.jobId,
      });
    }
  }

  // ── Private helpers ──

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
   * Persistent retry loop: keeps retrying failed pages with Claude Haiku
   * (batches of up to 6) until all pages are analyzed or 30-minute budget
   * is exhausted. Between rounds, backs off for 60 seconds.
   *
   * Mutates state.failedPages (removes successes) and state.observations
   * (appends new observations).
   */
  private async retryFailedPagesLoop(state: AuditState): Promise<void> {
    const RETRY_BUDGET_MS = 30 * 60 * 1000; // 30 minutes
    const BACKOFF_MS = 60_000; // 60 seconds between rounds
    const BATCH_SIZE = 6;
    const deadline = Date.now() + RETRY_BUDGET_MS;
    let round = 0;

    while (state.failedPages.length > 0 && Date.now() < deadline) {
      round++;
      const remainingMs = deadline - Date.now();
      this.logger.info(
        `[visual-retry] Round ${round}: ${state.failedPages.length} failed pages remaining ` +
          `(${Math.round(remainingMs / 1000)}s budget left)`,
      );

      // Process failed pages in batches of BATCH_SIZE
      const pagesThisRound = [...state.failedPages];
      const recovered: Set<RawPageRecord> = new Set();

      for (let i = 0; i < pagesThisRound.length; i += BATCH_SIZE) {
        if (Date.now() >= deadline) break;
        const batch = pagesThisRound.slice(i, i + BATCH_SIZE);
        const batchRecovered = await this.retryBatchWithClaude(batch, state);
        for (const page of batchRecovered) {
          recovered.add(page);
        }
      }

      // Remove recovered pages from failedPages
      if (recovered.size > 0) {
        const recoveredSet = recovered;
        // Filter in-place: keep only pages NOT in the recovered set
        const remaining = state.failedPages.filter((p) => !recoveredSet.has(p));
        state.failedPages.length = 0;
        state.failedPages.push(...remaining);

        this.logger.info(
          `[visual-retry] Round ${round}: recovered ${recovered.size} pages, ` +
            `${state.failedPages.length} still failed`,
        );
      } else {
        this.logger.info(
          `[visual-retry] Round ${round}: no pages recovered`,
        );
      }

      // All done?
      if (state.failedPages.length === 0) {
        this.logger.info(`[visual-retry] All pages analyzed after ${round} rounds`);
        return;
      }

      // Backoff before next round (unless budget is exhausted)
      if (Date.now() + BACKOFF_MS < deadline) {
        this.logger.info(`[visual-retry] Backing off ${BACKOFF_MS / 1000}s before next round`);
        await new Promise((resolve) => setTimeout(resolve, BACKOFF_MS));
      }
    }

    this.logger.warning(
      `[visual-retry] Budget exhausted: ${state.failedPages.length} pages still failed ` +
        `after ${round} rounds. Total observations: ${state.observations.length}`,
    );
  }

  /**
   * Retry a batch of failed pages using Claude Haiku vision.
   * Returns the pages that were successfully analyzed.
   */
  private async retryBatchWithClaude(
    pages: readonly RawPageRecord[],
    state: AuditState,
  ): Promise<RawPageRecord[]> {
    const imageParts: ImagePart[] = [];
    const pageInfo: string[] = [];
    const readablePages: RawPageRecord[] = [];

    for (const page of pages) {
      try {
        const buf = await fs.readFile(page.fullPageScreenshotAbsolutePath);
        const compressed = await compressForAnalysis(buf);
        imageParts.push({
          inlineData: {
            mimeType: "image/jpeg",
            data: compressed.toString("base64"),
          },
        });
        pageInfo.push(`Page ${page.seq}: "${page.title}" (${page.url}) — ${page.pageType}`);
        readablePages.push(page);
      } catch {
        // Skip pages whose screenshots can't be read
      }
    }

    if (imageParts.length === 0) {
      this.logger.warning(`[visual-retry] No readable screenshots in batch — skipping`);
      return [];
    }

    try {
      const manifestSummary = `FUNNEL PAGES:\n${pageInfo.join("\n")}`;
      const prompt = buildObservationPrompt(manifestSummary, imageParts.length);

      this.logger.info(
        `[visual-retry] Sending ${imageParts.length} screenshots to Claude Haiku`,
      );

      const batch = await generateWithClaude<BatchObservation>(this.anthropic, {
        model: MODELS.claudeHaiku,
        system: OBSERVATION_SYSTEM_INSTRUCTION,
        prompt,
        imageParts,
        maxTokens: 8192,
        schema: batchObservationSchema,
        schemaHint: OBSERVATION_SCHEMA_HINT,
      });

      // Convert batch observations to VisualAnalystObservation[]
      for (const obs of batch.pageObservations) {
        state.observations.push({
          pageUrl: obs.pageUrl,
          pageTitle: obs.pageTitle,
          issues: obs.issues,
          opportunities: obs.opportunities,
          heuristicNotes: obs.heuristicNotes,
          summary: obs.issues[0] ?? "Page analyzed via Claude fallback",
        });
      }

      this.logger.info(
        `[visual-retry] Claude produced ${batch.pageObservations.length} observations`,
      );

      // All readable pages in this batch are considered recovered
      return readablePages;
    } catch (err) {
      this.logger.warning(
        `[visual-retry] Claude batch failed: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return [];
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
