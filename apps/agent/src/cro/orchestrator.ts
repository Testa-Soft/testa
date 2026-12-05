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

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import type { GoogleGenAI } from '@google/genai';
import { chromium } from 'playwright';
import { acquireBrowserSlot } from '../ai/browser-gate.js';
import type { ClaudeClient } from '../ai/claude-client.js';
import { buildBrowserContextOptions } from '../workflows/funnel-crawl/browser/context-options.js';
import { applyClassification } from '../workflows/funnel-crawl/classification/apply-classification.js';
import {
  classifyPage,
  isClassifyFallback,
} from '../workflows/funnel-crawl/classification/classify-page.js';
import { SemanticSlugAllocator } from '../workflows/funnel-crawl/classification/semantic-slug.js';
import {
  CrawlSession,
  type CrawlSessionOptions,
} from '../workflows/funnel-crawl/crawler/crawl-session.js';
import { setTestEmail } from '../workflows/funnel-crawl/crawler/field-matcher.js';
import { runHeuristicCrawl } from '../workflows/funnel-crawl/crawler/heuristic-crawl-loop.js';
import { TranscriptCollector } from '../workflows/funnel-crawl/crawler/transcript.js';
import { dedupePages } from '../workflows/funnel-crawl/dedup/dedupe-pages.js';
import {
  type ClassificationStats,
  type FunnelCrawlOutput,
  FunnelCrawlOutputSchema,
  type PageRecord,
  type RawPageRecord,
  type SectionIndexEntry,
} from '../workflows/funnel-crawl/schemas.js';
import { writeManifest } from '../workflows/funnel-crawl/storage/manifest-writer.js';
import {
  SCREENSHOT_ROOT,
  ScreenshotStore,
  resolveRunId,
} from '../workflows/funnel-crawl/storage/screenshot-store.js';
import type { CrawlerLogger } from '../workflows/funnel-crawl/types.js';

import { runWithLlmContext } from '../observability/llm-context.js';
import { pLimit } from '../workflows/funnel-crawl/crawler/async-utils.js';
import { CompetitiveResearcher, type CompetitiveResult } from './agents/competitive-researcher.js';
import { DecisionTreeBuilder, type DecisionTreeResult } from './agents/decision-tree-builder.js';
import { InsightsAggregator, type InsightsResult } from './agents/insights-aggregator.js';
import { TestSynthesizer } from './agents/test-synthesizer.js';
import { VisualAnalyst, type VisualAnalystObservation } from './agents/visual-analyst.js';
import { getPrompt } from './console/prompt-registry.js';
import { competitivePartialSchema } from './roadmap/service.js';
import { BackgroundTaskManager } from './shared/background-tasks.js';
import {
  type BatchObservation,
  OBSERVATION_SCHEMA_HINT,
  batchObservationSchema,
} from './shared/batch-analysis.js';
import { generateWithClaude } from './shared/claude-cro.js';
import { computeCrawlAreaStats } from './shared/crawl-area-stats.js';
import { type Db, analysisRepo, jobRepo, roadmapRepo, taskRepo } from './shared/db.js';
import { compressForAnalysisToTiles } from './shared/image-compress.js';
import { buildObservationPrompt } from './shared/prompts.js';
import { validateRoadmapCompleteness } from './shared/roadmap-validator.js';
import {
  loadImagePartsForRunId,
  loadImagePartsForSynthesis,
  loadSectionScreenshot,
  resolveSectionDiskPath,
} from './shared/screenshot-loader.js';
import {
  type SectionChoice,
  matchNodesToSectionsMultimodal,
} from './shared/section-matcher-llm.js';
import { type SectionMatch, matchTestsToSections } from './shared/section-matcher.js';
import type {
  AnalysisResult,
  CrawlAreaStat,
  CriticalFix,
  ImagePart,
  RoadmapVariation,
  TestIdea,
} from './shared/types.js';
import { TASK_NAMES } from './shared/types.js';
import { addSlugsToTestIdeas, generateSlug, parseRangeToNumber } from './shared/utils.js';
import { computeVariationUrls, generateVariationsForMatches } from './shared/variation-runner.js';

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
  /** Apify-shaped `crawler-complete` webhook fired after the manifest write. */
  readonly screenshotsWebhookUrl?: string;
  /**
   * Webhook fired as soon as the competitive-research agent settles —
   * mid-analysis, ahead of the analysis-complete webhook. Best-effort:
   * a failure here never affects the audit.
   */
  readonly competitorsWebhookUrl?: string;
  /** If provided, task records will be created under this job ID. */
  readonly jobId?: string;
  /**
   * When true, skip the browser crawl and re-run all AI steps on the
   * existing screenshots stored at `runId`. Requires `runId` to be set
   * and a manifest.json to exist at `SCREENSHOT_ROOT/{runId}/manifest.json`.
   * Skips the 5–10 min browser crawl — useful for iterating on prompts.
   */
  readonly skipCrawl?: boolean;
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
  /** Ideas the operator explicitly rejected — never padded into the roadmap. */
  readonly dislikedSlugs?: readonly string[];
  readonly objective?: string;
  readonly trafficVolume?: string;
  readonly monthlyTransactions?: string;
  readonly webhookUrl?: string;
  readonly webhookSecret?: string;
  /** If provided, job status will be updated as roadmap progresses. */
  readonly roadmapJobId?: string;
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
  /**
   * Captured manifest, set right after writeManifest. The test-synthesizer
   * + decision-tree triggers need this to load screenshots and attach them
   * to the multimodal Sonnet call — the load-bearing fix vs. the old POC.
   * Null until manifest is written.
   */
  manifest: FunnelCrawlOutput | null;
  /** Crawl area stats computed from classified pages. */
  crawlAreaStats: readonly CrawlAreaStat[];
  /**
   * Honest baseline math derived from `trafficVolume` and
   * `monthlyTransactions` ranges. Threaded into test-synthesizer and
   * decision-tree-builder so impact estimates anchor to a real number
   * instead of a free-form range string. Undefined fields when inputs
   * are missing or unparseable.
   */
  readonly baseline: {
    readonly monthlyTraffic?: number;
    readonly monthlyTransactions?: number;
    readonly baselineConversionRatePct?: number;
  };
}

/** Declarative rule: when to start an agent, and what to do with the result. */
interface AgentTrigger {
  readonly name: string;
  /** Evaluated after every state change. Return true = fire the agent. */
  readonly canStart: (state: AuditState) => boolean;
  /** Can this trigger fire more than once? */
  readonly repeatable: boolean;
  /**
   * Other agent names this trigger should wait for before its `run` is
   * invoked. The trigger may *fire* (canStart returns true) earlier, but
   * `run` is held until the named agents have settled. Names refer to
   * other triggers in the same buildTriggers() set. Cycles are not
   * checked — keep the dep graph a DAG.
   */
  readonly dependsOn?: readonly string[];
  /** Create and run the agent work. Receives current state (snapshot arrays). */
  readonly run: (state: Readonly<AuditState>) => Promise<unknown>;
  /** Handle result — typically update DB and/or fire webhook. */
  readonly onComplete: (result: unknown, state: AuditState) => void | Promise<void>;
  /** Internal: has this non-repeatable trigger already fired? */
  fired: boolean;
}

// ── Orchestrator ──

export class AuditOrchestrator {
  private readonly anthropic: Anthropic;
  /**
   * Optional Gemini client. After the Gemini exit, the orchestrator only
   * uses it for variation image generation (Imagen / Nano Banana). When
   * unset, the variation step in `runRoadmap` is skipped — everything
   * else (crawl, visual analysis, synthesis, insights, decision tree,
   * competitive research) runs entirely on Claude.
   */
  private readonly gemini?: GoogleGenAI;
  private readonly db: Db;
  private readonly appUrl: string;
  private readonly claude?: ClaudeClient;
  private readonly logger: CrawlerLogger;
  private readonly taskManager: BackgroundTaskManager;

  constructor(options: {
    readonly anthropic: Anthropic;
    readonly gemini?: GoogleGenAI;
    readonly db: Db;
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
    const auditId = generateId();
    const analysisId = generateId();

    const heartbeat = this.startHeartbeat(opts.jobId);
    try {
      // Tag every log line in the run with the generated analysisId (the
      // value returned to callers and logged by crobot as `analysis_id`) so
      // logs join across services. Merges over the outer runner context.
      return await runWithLlmContext({ analysisId }, () =>
        this.runAuditInner(opts, pipelineStart, auditId, analysisId),
      );
    } finally {
      heartbeat.stop();
    }
  }

  private async runAuditInner(
    opts: AuditOptions,
    pipelineStart: number,
    auditId: string,
    analysisId: string,
  ): Promise<AuditAnalysisResult> {
    this.logger.info(`Starting audit ${auditId} for ${opts.startUrl}`);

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

    // Persist the resolved runId AND analysisId on the job's metadata so
    // the operator console can find them while the audit is still running:
    //   - runId   → screenshots directory (resolveRunId may slugify the name
    //               or append a collision suffix; the auditId alone won't
    //               find /screenshots/<runId>/...)
    //   - analysisId → the `analyses` row where intermediate stage results
    //               (competitive, insights) are written via updateAnalysisField
    //               *while* the audit runs. Without this link the console can't
    //               read those rows until the final v1Shape is committed.
    if (opts.jobId) {
      try {
        const existing = await jobRepo.getById(this.db, opts.jobId);
        const meta = existing?.metadata ? JSON.parse(existing.metadata) : {};
        let dirty = false;
        if (meta.runId !== runId) {
          meta.runId = runId;
          dirty = true;
        }
        if (meta.analysisId !== analysisId) {
          meta.analysisId = analysisId;
          dirty = true;
        }
        if (dirty) {
          await jobRepo.updateMetadata(this.db, opts.jobId, meta);
        }
      } catch (err) {
        this.logger.warning(
          `[meta-persist] failed to record runId/analysisId on audit job: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const store = new ScreenshotStore(runId);
    await store.init();

    // Compute honest baseline math up front. parseRangeToNumber returns
    // 0 when input is missing/unparseable; we map those back to
    // undefined so the prompt builder can omit the section cleanly.
    const auditTrafficNum = parseRangeToNumber(opts.trafficVolume ?? '');
    const auditTransNum = parseRangeToNumber(opts.monthlyTransactions ?? '');
    const auditBaselineCR =
      auditTrafficNum > 0 && auditTransNum > 0
        ? (auditTransNum / auditTrafficNum) * 100
        : undefined;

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
      manifest: null,
      crawlAreaStats: [],
      baseline: {
        ...(auditTrafficNum > 0 ? { monthlyTraffic: auditTrafficNum } : {}),
        ...(auditTransNum > 0 ? { monthlyTransactions: auditTransNum } : {}),
        ...(auditBaselineCR !== undefined ? { baselineConversionRatePct: auditBaselineCR } : {}),
      },
    };

    // Define triggers — declarative rules for when agents start
    const triggers = this.buildTriggers(state, runId, opts, auditId);

    // Phase A: Set up visual analyst + onPageCaptured callback
    const visualAnalyst = new VisualAnalyst(this.anthropic);

    const sessionOptions: CrawlSessionOptions = {
      onPageCaptured: (page: RawPageRecord) => {
        state.pages.push(page);
        const analysisPromise = this.analyzePageVisually(visualAnalyst, page).then((obs) => {
          if (obs) {
            state.observations.push(obs);
            this.evaluateTriggers(triggers, state);
          } else {
            state.failedPages.push(page);
          }
        });
        state.pendingAnalyses.push(analysisPromise);
      },
    };

    const session = new CrawlSession(undefined, opts.maxPages ?? 50, sessionOptions);

    // Launch browser and crawl
    const crawlTaskId = this.createAndStartTask(opts.jobId, TASK_NAMES.CRAWL);
    const visualTaskId = this.createAndStartTask(opts.jobId, TASK_NAMES.VISUAL_ANALYSIS);

    if (opts.skipCrawl) {
      // ── Skip-crawl path: load existing manifest from disk ────────────────
      // Re-run all AI steps on the screenshots already captured by the
      // original crawl. Skips browser launch entirely — saves 5–10 min.
      const manifestPath = path.join(SCREENSHOT_ROOT, runId, 'manifest.json');
      let rawManifest: string;
      try {
        rawManifest = await fs.readFile(manifestPath, 'utf8');
      } catch {
        throw new Error(
          `Re-analyse: no manifest found for runId="${runId}". ` +
            `The original crawl screenshots may have been cleaned up.`,
        );
      }
      const existingManifest = FunnelCrawlOutputSchema.parse(JSON.parse(rawManifest));

      // Populate state from manifest — mirrors the normal crawl path.
      state.sectionIndex = Object.values(existingManifest.sectionIndex);
      state.manifest = existingManifest;
      for (const p of existingManifest.pages) {
        state.pages.push(p as unknown as RawPageRecord);
      }

      // Seed crawl area stats from the existing manifest pages. Observations
      // haven't run yet here (they're queued below), so findingsCount starts
      // at 0; the authoritative recompute happens after the observations gate,
      // just before `crawlComplete` flips. This seed only exists so any
      // mid-flight reader sees page/section structure instead of undefined.
      state.crawlAreaStats = computeCrawlAreaStats(
        existingManifest.pages as unknown as PageRecord[],
        [],
      );

      // Queue visual analysis for all pages (mirrors onPageCaptured callback).
      const skipAnalysisPromises = existingManifest.pages.map((p) =>
        this.analyzePageVisually(visualAnalyst, p as unknown as RawPageRecord).then((obs) => {
          if (obs) {
            state.observations.push(obs);
            this.evaluateTriggers(triggers, state);
          } else {
            state.failedPages.push(p as unknown as RawPageRecord);
          }
        }),
      );
      state.pendingAnalyses.push(...skipAnalysisPromises);

      // Mark crawl as instantly complete — no browser was launched.
      this.completeTask(crawlTaskId);
      this.logger.info(
        `Skip-crawl: loaded manifest for runId="${runId}" — ` +
          `${existingManifest.pageCount} pages, ${existingManifest.sectionCount} sections`,
      );
    } else {
      // ── Normal path: launch browser and crawl ────────────────────────────
      this.logger.info(`Launching browser for ${opts.startUrl}`);
      // Hold a global browser slot for the whole crawl (launch → close) so
      // concurrent audits can't spawn unbounded headless Chromium instances.
      const releaseBrowserSlot = await acquireBrowserSlot();
      const browser = await chromium.launch({ headless: true }).catch((err) => {
        releaseBrowserSlot();
        throw err;
      });

      let manifest: FunnelCrawlOutput;
      try {
        const browserContext = await browser.newContext(
          buildBrowserContextOptions({ viewportWidth, viewportHeight }),
        );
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
          maxDurationMs: 10 * 60 * 1000,
          enoughPages: 12,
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

        // Dedup
        const { kept: dedupedPages } = await dedupePages(rawPages);
        this.logger.info(`Dedup: ${rawPages.length} → ${dedupedPages.length} pages`);

        // Classify
        const classifyTaskId = this.createAndStartTask(opts.jobId, TASK_NAMES.CLASSIFICATION);
        const classifyModel = 'claude-haiku-4-5-20251001';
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
          const {
            page: enriched,
            indexEntries,
            fallbackSectionCount,
          } = applyClassification(rawPage, isFallback ? null : llmResult, allocator);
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

        // Fire Apify-shaped `crawler-complete` webhook so crobot's existing
        // DownloadScreenshotsJob → UploadToGoogleDriveJob pipeline can pick
        // up our screenshots unchanged. Best-effort; failure here doesn't
        // break the audit. Runs in parallel with the rest of the pipeline.
        if (opts.screenshotsWebhookUrl) {
          void this.fireCrawlerCompleteWebhook(
            opts.screenshotsWebhookUrl,
            opts.webhookSecret,
            enrichedPages,
          );
        }

        // Compute crawl area stats from classified pages + observations
        state.crawlAreaStats = computeCrawlAreaStats(enrichedPages, state.observations);
        this.logger.info(
          `Crawl area stats: ${state.crawlAreaStats.length} categories ` +
            `(${state.crawlAreaStats.map((s) => `${s.slug}:${s.sectionCount}s/${s.pageCount}p/${s.findingsCount}f`).join(', ')})`,
        );

        // Populate section index on state for triggers to reference
        state.sectionIndex = Object.values(manifest.sectionIndex);
        // Stash the manifest so post-crawl triggers can load screenshots
        // for the multimodal synthesis call.
        state.manifest = manifest;
      } finally {
        await browser.close().catch(() => {});
        releaseBrowserSlot();
      }
    } // end normal crawl path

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

    // Recompute crawl-area stats now that visual analysis has settled.
    // The earlier computation ran before observations were complete — on the
    // normal path it overlapped the multi-minute crawl (so counts were only
    // understated), but on the skip-crawl path it ran against zero observations
    // and findingsCount was always 0. Recompute against the final observation
    // set so the persisted analysis + webhook carry real per-area counts.
    // Safe to run before crawlComplete flips: every post-crawl trigger
    // (competitive/insights/test-synthesizer) gates on `crawlComplete`, so
    // none can read crawlAreaStats until after this line.
    if (state.manifest) {
      state.crawlAreaStats = computeCrawlAreaStats(state.manifest.pages, state.observations);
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
    await this.taskManager.waitForAgent(analysisId, 'test-synthesizer');

    // Read test-synth result from DB
    const storedRaw = await analysisRepo.getById(this.db, analysisId);
    const stored = storedRaw ? JSON.parse(storedRaw) : {};
    const analysisResult: AnalysisResult | undefined = stored.result;

    if (!analysisResult) {
      throw new Error(`Test synthesizer completed but no result found in DB for ${analysisId}`);
    }

    const durationMs = Date.now() - pipelineStart;
    this.logger.info(
      `Audit ${auditId} analysis ready: analysisId=${analysisId}, duration=${durationMs}ms`,
    );

    // Fire webhook with test ideas (insights/competitive may still be running)
    if (opts.webhookUrl) {
      const webhookTaskId = this.createAndStartTask(opts.jobId, TASK_NAMES.WEBHOOK_DELIVERY);
      const outcome = await this.fireAuditWebhook(opts.webhookUrl, opts.webhookSecret, {
        event: 'audit.analysis.complete',
        auditId,
        analysisId,
        runId,
        testIdeas: analysisResult.testIdeas,
        criticalFixes: analysisResult.criticalFixes ?? [],
        crawlAreaStats: state.crawlAreaStats,
        overallAssessment: analysisResult.overallAssessment,
        pageCount: state.manifest?.pageCount ?? 0,
        durationMs,
      });
      this.recordWebhookOutcome(webhookTaskId, 'audit.analysis.complete', opts.webhookUrl, outcome);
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
      pageCount: state.manifest?.pageCount ?? 0,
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
    const heartbeat = this.startHeartbeat(opts.roadmapJobId);
    try {
      return await this.generateRoadmapInner(opts);
    } finally {
      heartbeat.stop();
    }
  }

  private async generateRoadmapInner(
    opts: RoadmapGenerationOptions,
  ): Promise<RoadmapGenerationResult> {
    const pipelineStart = Date.now();

    this.logger.info(
      `Generating roadmap for audit ${opts.auditId}, likedSlugs=${JSON.stringify(opts.likedSlugs)}`,
    );

    // Load stored analysis
    const raw = await analysisRepo.getById(this.db, opts.auditId);
    if (!raw) {
      throw Object.assign(new Error('Audit not found'), { statusCode: 404 });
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
    const selectedTests =
      likedSet.size > 0
        ? allTests.filter((t) => likedSet.has(t.slug!) || likedSet.has(t.id))
        : allTests;

    // When the user explicitly liked some ideas (or autoRoadmap auto-picked
    // a subset), the unpicked ideas should be IGNORED — not used as a
    // filler pool. Operator intent is "deepen these areas, skip the rest."
    // The tree builder will generate new fillers around the liked tests'
    // patterns when more nodes are needed (see buildRoadmapContext).
    // Legacy path (no likes at all) keeps the old "use everything" behavior.
    const treePool = likedSet.size > 0 ? selectedTests : allTests;

    // Ideas the operator explicitly rejected — matched the same way as
    // likedSlugs (by slug OR id) so crobot's ids line up. Passed to the tree
    // builder as a hard negative constraint so a regenerated filler can't
    // reintroduce a rejected idea.
    const dislikedSet = new Set(opts.dislikedSlugs ?? []);
    const dislikedTests =
      dislikedSet.size > 0
        ? allTests.filter((t) => dislikedSet.has(t.slug!) || dislikedSet.has(t.id))
        : [];
    if (dislikedTests.length > 0) {
      this.logger.info(
        `[roadmap] ${dislikedTests.length} disliked idea(s) passed as rejected constraint: ` +
          dislikedTests.map((t) => t.slug ?? t.name).join(', '),
      );
    }

    this.logger.info(
      `Selected ${selectedTests.length}/${allTests.length} tests for roadmap` +
        (likedSet.size > 0
          ? ` (treePool restricted to liked-only — ${allTests.length - selectedTests.length} unpicked ideas dropped)`
          : ''),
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
            `PAGE: "${o.pageTitle}" (${o.pageUrl})\n  Issues: ${o.issues.join('; ')}\n  Opportunities: ${o.opportunities.join('; ')}`,
        )
        .join('\n\n');
    } else {
      observationsText = analysisResult.overallAssessment ?? '';
    }

    // Compute baseline CR
    const trafficNum = parseRangeToNumber(opts.trafficVolume ?? '');
    const transNum = parseRangeToNumber(opts.monthlyTransactions ?? '');
    const baselineCR = trafficNum > 0 && transNum > 0 ? (transNum / trafficNum) * 100 : 0;

    // Build progress callback for job tracking
    const updateJobStep = opts.roadmapJobId
      ? (step: string, detail?: string) => {
          const fullStep = detail ? `${step} (${detail})` : step;
          // Fire-and-forget: status updates are best-effort UI feedback.
          jobRepo
            .updateStatus(this.db, opts.roadmapJobId!, 'running', fullStep)
            .catch((err) =>
              this.logger.error(
                `[job-status] update failed: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
        }
      : undefined;

    // Build decision tree (await this — it's the critical path)
    const decisionTreeTaskId = this.createAndStartTask(opts.roadmapJobId, TASK_NAMES.DECISION_TREE);
    const decisionTreeBuilder = new DecisionTreeBuilder(this.anthropic);
    updateJobStep?.('Building decision tree');

    // Load the same curated screenshot set the synthesizer used, so the
    // decision-tree's structure + per-node branch calls (both of which
    // generate new test ideas) reason about the actual pages instead of
    // a digested text summary. Best-effort: an empty array falls back
    // cleanly to text-only.
    let roadmapScreenshots: readonly ImagePart[] = [];
    if (storedRunId) {
      try {
        roadmapScreenshots = await loadImagePartsForRunId(storedRunId);
      } catch (err) {
        this.logger.warning(
          `[roadmap] screenshot load failed — proceeding text-only: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.logger.info(
      `[roadmap] decision-tree screenshots=${roadmapScreenshots.length}, runId=${storedRunId ?? 'none'}`,
    );

    const decisionTreeResult = await decisionTreeBuilder.build(
      selectedTests,
      observationsText,
      {
        objective: opts.objective ?? 'General conversion optimization',
        trafficVolume: opts.trafficVolume ?? 'Unknown',
        monthlyTransactions: opts.monthlyTransactions ?? 'Unknown',
        baselineCR,
      },
      treePool,
      updateJobStep,
      // Pass through pre-computed insights + competitive from the audit
      // phase so branch interpretations + roadmap copy can reference
      // heuristic gaps and competitor positioning. Both may be undefined
      // for legacy analyses; the builder's prompt omits the sections
      // cleanly when fields are absent.
      {
        ...(storedInsights ? { insights: storedInsights } : {}),
        ...(storedCompetitive ? { competitive: storedCompetitive } : {}),
      },
      roadmapScreenshots,
      dislikedTests,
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
      ...(node.targetPage !== undefined ? { targetPage: node.targetPage } : {}),
      ...(node.targetSectionRole !== undefined
        ? { targetSectionRole: node.targetSectionRole }
        : {}),
      ...(node.targetSectionHook !== undefined
        ? { targetSectionHook: node.targetSectionHook }
        : {}),
    }));
    // Variation generation is a first-class, visible step: create its task
    // up-front (even if nothing matches) so the console always shows it, and
    // record the outcome (matched/skipped/generated) on it.
    const variationTaskId = this.createAndStartTask(
      opts.roadmapJobId,
      TASK_NAMES.VARIATION_GENERATION,
    );

    // Match nodes to section screenshots. PRECISION-FIRST:
    //   1. Trust only DETERMINISTIC matches (exact page/role/hook, score 999).
    //   2. Drop the fragile lexical guess — a coincidental match paints the
    //      WRONG section into a paid variation (refund-worthy).
    //   3. Multimodal LLM fallback (confidence-gated) for the rest: it SEES
    //      the candidate section screenshots and only matches when sure; an
    //      unsure node is SKIPPED, never guessed.
    let matches: SectionMatch[] = [];
    let deterministicCount = 0;
    let llmCount = 0;
    let skippedCount = 0;
    if (storedRunId && storedSectionIndex.length > 0) {
      const deterministic = matchTestsToSections(matchableNodes, storedSectionIndex).filter(
        (m) => m.score >= 999,
      );
      deterministicCount = deterministic.length;
      const placed = new Set(deterministic.map((m) => m.testSlug));
      const unmatched = matchableNodes.filter((n) => !placed.has(n.slug));

      let llmMatches: SectionMatch[] = [];
      if (unmatched.length > 0) {
        const res = await matchNodesToSectionsMultimodal(unmatched, storedSectionIndex, {
          generate: (a) =>
            generateWithClaude<SectionChoice>(this.anthropic, {
              system:
                'You are a precise CRO analyst matching A/B test ideas to the exact page section they target, from section screenshots.',
              prompt: a.prompt,
              imageParts: a.imageParts,
              maxTokens: 1024,
              schema: a.schema,
              observability: {
                auditId: opts.auditId,
                jobId: opts.roadmapJobId,
                taskName: 'section-match',
                promptName: a.promptName,
              },
            }),
          loadImage: loadSectionScreenshot,
          resolvePath: (entry) => resolveSectionDiskPath(entry, storedRunId),
          logger: this.logger,
        });
        llmMatches = res.matches;
        skippedCount = res.skipped.length;
      }
      llmCount = llmMatches.length;
      matches = [...deterministic, ...llmMatches];
    }
    this.logger.info(
      `[section-match] matched ${matches.length}/${matchableNodes.length} nodes ` +
        `(deterministic=${deterministicCount}, llm=${llmCount}, skipped=${skippedCount})`,
    );
    const variations = computeVariationUrls(matches, variationRunId, this.appUrl);

    // Build a short business context string for Gemini variation prompts
    const geminiBusinessContext = [opts.objective, analysisResult.overallAssessment?.slice(0, 300)]
      .filter(Boolean)
      .join('. ');

    const variationSummary = {
      matched: matches.length,
      deterministic: deterministicCount,
      llm: llmCount,
      skipped: skippedCount,
      variationRunId,
    };

    // Fire variation image generation in background; record the real outcome
    // on the (already-visible) variation task.
    if (matches.length > 0 && this.gemini) {
      const gemini = this.gemini;
      generateVariationsForMatches(
        gemini,
        matches,
        variationRunId,
        this.appUrl,
        geminiBusinessContext || undefined,
      )
        .then((results) => {
          this.logger.info(
            `[roadmap:bg-variations] Complete: ${results.length}/${matches.length} generated`,
          );
          this.completeTask(variationTaskId, { ...variationSummary, generated: results.length });
        })
        .catch((err) => {
          this.logger.error(
            `[roadmap:bg-variations] Failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.failTask(
            variationTaskId,
            `variation generation failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    } else {
      const reason = !this.gemini ? 'gemini not configured' : 'no confident section matches';
      this.logger.info(`[roadmap:bg-variations] Skipped — ${reason}`);
      this.completeTask(variationTaskId, { ...variationSummary, generated: 0, reason });
    }

    // Merge variation URLs into decision tree nodes
    let enrichedTree = decisionTreeResult;
    if (variations.length > 0) {
      const slugToUrl = new Map(variations.map((v) => [v.testSlug, v.variationUrl]));
      this.logger.info(
        `[roadmap:merge] ${variations.length} variations available: ${[...slugToUrl.keys()].join(', ')}`,
      );

      const enrichedNodes = decisionTreeResult.decisionTree.nodes.map((node) => {
        const nodeSlug = generateSlug(node.name);
        const variationUrl = slugToUrl.get(nodeSlug);
        if (variationUrl) {
          this.logger.info(
            `[roadmap:merge] Matched node "${node.name}" (slug="${nodeSlug}") → ${variationUrl}`,
          );
        } else {
          this.logger.info(`[roadmap:merge] No match for node "${node.name}" (slug="${nodeSlug}")`);
        }
        return variationUrl ? { ...node, variationUrl } : node;
      });

      const matchCount = enrichedNodes.filter((n) => 'variationUrl' in n).length;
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
      updateJobStep?.('Waiting for insights/competitive data');
      this.logger.info(
        `Roadmap waiting for precomputed data (insights=${!!insights}, competitive=${!!competitive})`,
      );

      // Check if background agents have permanently failed — fast-fail
      if (this.taskManager.hasFailed(opts.auditId)) {
        const failedTasks = this.taskManager
          .getByAnalysisId(opts.auditId)
          .filter((t) => t.status === 'failed');
        this.logger.error(
          `Background agents failed: ${failedTasks.map((t) => t.agentName).join(', ')}`,
        );
      }

      const MAX_WAIT_MS = 30 * 60 * 1000; // 30 minutes
      const deadline = Date.now() + MAX_WAIT_MS;
      let pollInterval = 5_000; // start at 5s, ramp up

      while ((!insights || !competitive) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, pollInterval));
        // Exponential backoff: 5s → 10s → 20s → 40s → cap at 60s
        pollInterval = Math.min(pollInterval * 2, 60_000);
        const freshRaw = await analysisRepo.getById(this.db, opts.auditId);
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
          const researcher = new CompetitiveResearcher(this.anthropic);
          const storedObs = stored.observations;
          const minimalObs: VisualAnalystObservation[] =
            storedObs?.flatMap(
              (b: any) =>
                b.pageObservations?.map((o: any) => ({
                  pageUrl: o.pageUrl ?? '',
                  pageTitle: o.pageTitle ?? '',
                  issues: o.issues ?? [],
                  opportunities: o.opportunities ?? [],
                  heuristicNotes: o.heuristicNotes ?? {},
                  summary: '',
                })) ?? [],
            ) ?? [];

          competitive = await Promise.race([
            researcher.research(minimalObs, opts.objective ?? ''),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('timeout')), 120_000),
            ),
          ]);
          await this.updateAnalysisField(opts.auditId, 'competitive', competitive);
        } catch (err) {
          this.logger.warning(
            `[roadmap] Re-trigger competitive failed: ${err instanceof Error ? err.message : err} — using fallback`,
          );
          competitive = {
            competitivePositioning: {
              description: 'Competitive analysis unavailable.',
              competitors: [],
              insight: 'Unable to generate competitive insights.',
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
            storedObs?.flatMap(
              (b: any) =>
                b.pageObservations?.map((o: any) => ({
                  pageUrl: o.pageUrl ?? '',
                  pageTitle: o.pageTitle ?? '',
                  issues: o.issues ?? [],
                  opportunities: o.opportunities ?? [],
                  heuristicNotes: o.heuristicNotes ?? {},
                  summary: '',
                })) ?? [],
            ) ?? [];

          insights = await Promise.race([
            aggregator.aggregate(minimalObs, opts.objective ?? ''),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('timeout')), 120_000),
            ),
          ]);
          await this.updateAnalysisField(opts.auditId, 'insights', insights);
        } catch (err) {
          this.logger.warning(
            `[roadmap] Re-trigger insights failed: ${err instanceof Error ? err.message : err} — using fallback`,
          );
          insights = {
            heuristicAnalysis: {
              usability: 'Assessment unavailable',
              usabilityScore: 5,
              clarity: 'Assessment unavailable',
              clarityScore: 5,
              friction: 'Assessment unavailable',
              frictionScore: 5,
              trust: 'Assessment unavailable',
              trustScore: 5,
              style: 'Assessment unavailable',
              styleScore: 5,
            },
            designSystemInsights: 'Design system insights unavailable.',
            copywritingInsights: 'Copywriting insights unavailable.',
            businessModelAnalysis: 'Business model analysis unavailable.',
          };
        }
      }

      this.logger.info(`Precomputed data available — proceeding with roadmap`);
    }

    // Save roadmap
    const roadmapId = generateId();
    await roadmapRepo.save(
      this.db,
      roadmapId,
      JSON.stringify({
        ...enrichedTree,
        heuristicAnalysis: insights.heuristicAnalysis,
        designSystemInsights: insights.designSystemInsights,
        copywritingInsights: insights.copywritingInsights,
        businessModelAnalysis: insights.businessModelAnalysis,
        competitivePositioning: competitive.competitivePositioning,
      }),
    );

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
          roadmapValidation.issues.map((i) => `${i.field}: ${i.problem}`).join('; '),
      );
    }

    // Fire webhook
    if (opts.webhookUrl) {
      const webhookTaskId = this.createAndStartTask(opts.roadmapJobId, TASK_NAMES.WEBHOOK_DELIVERY);
      const outcome = await this.fireAuditWebhook(opts.webhookUrl, opts.webhookSecret, {
        event: 'audit.roadmap.complete',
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
      this.recordWebhookOutcome(webhookTaskId, 'audit.roadmap.complete', opts.webhookUrl, outcome);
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

  // ── Heartbeat ──

  /**
   * Tick `jobs.heartbeat_at` every 15 s for the duration of a pipeline run.
   * The recovery sweep at boot uses this column to distinguish a live job
   * from one whose owning process died. Always paired with a `finally` block
   * that calls `stop()` so the interval cannot outlive the pipeline.
   */
  private startHeartbeat(jobId: string | undefined): { stop: () => void } {
    if (!jobId) return { stop: () => {} };

    const tick = () => {
      jobRepo
        .heartbeat(this.db, jobId)
        .catch((err) =>
          this.logger.error(
            `[heartbeat] update failed for ${jobId}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    };

    tick();
    const interval = setInterval(tick, 15_000);
    return {
      stop: () => clearInterval(interval),
    };
  }

  // ── Task tracking helpers ──

  /**
   * Create a task record and immediately mark it as running. Returns the
   * synthesized task ID. DB writes are fire-and-forget — task tracking is
   * best-effort observability, not load-bearing for the audit pipeline.
   */
  /**
   * Per-task promise for the in-flight INSERT/start sequence. completeTask /
   * failTask chain on this so a fast-completing stage (e.g. manifest, which
   * is just disk I/O) can't fire its UPDATE before the row exists. Without
   * this, the UPDATE matches 0 rows and the task is stuck at 'running'
   * forever in the operator console.
   */
  private readonly pendingTaskCreates = new Map<string, Promise<void>>();

  private createAndStartTask(jobId: string | undefined, name: string): string | undefined {
    if (!jobId) return undefined;
    const taskId = `task-${name}-${Date.now()}`;
    const db = this.db;
    const create = (async () => {
      try {
        await taskRepo.create(db, taskId, jobId, name);
        await taskRepo.start(db, taskId);
      } catch (err) {
        this.logger.error(
          `[task-tracking] create failed for ${name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();
    this.pendingTaskCreates.set(taskId, create);
    create.finally(() => this.pendingTaskCreates.delete(taskId));
    return taskId;
  }

  /**
   * Retry a task-status DB write before giving up. Task-close writes
   * (complete/fail) are fire-and-forget, and a single transient Neon blip
   * used to leave the task a zombie `running` forever — worst case the
   * background variation task, whose image gen succeeds but whose status
   * write is lost, so the console reports it running indefinitely. A bounded
   * retry lets a transient failure self-heal.
   */
  private async retryTaskWrite(
    write: () => Promise<void>,
    taskId: string,
    op: string,
  ): Promise<void> {
    const delays = [500, 1500, 4000];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        await write();
        return;
      } catch (err) {
        const last = attempt === delays.length;
        this.logger.error(
          `[task-tracking] ${op} write failed for ${taskId} (attempt ${attempt + 1}/${delays.length + 1})${last ? ' — giving up (task may show as running)' : ''}: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (last) return;
        await new Promise((r) => setTimeout(r, delays[attempt] ?? 1000));
      }
    }
  }

  private completeTask(taskId: string | undefined, metadata?: Record<string, unknown>): void {
    if (!taskId) return;
    const pending = this.pendingTaskCreates.get(taskId) ?? Promise.resolve();
    void pending.then(() =>
      this.retryTaskWrite(() => taskRepo.complete(this.db, taskId, metadata), taskId, 'complete'),
    );
  }

  private failTask(
    taskId: string | undefined,
    error: string,
    metadata?: Record<string, unknown>,
  ): void {
    if (!taskId) return;
    const pending = this.pendingTaskCreates.get(taskId) ?? Promise.resolve();
    void pending.then(() =>
      this.retryTaskWrite(() => taskRepo.fail(this.db, taskId, error, metadata), taskId, 'fail'),
    );
  }

  /**
   * Record a webhook delivery result on its `webhook-delivery` task so the
   * operator console shows the truth: on success the task carries
   * {event, url, httpStatus, durationMs}; on failure the task is marked
   * FAILED with the status/error + target URL. This replaces the old
   * always-"complete" behavior that hid rejected/lost deliveries.
   */
  private recordWebhookOutcome(
    taskId: string | undefined,
    event: string,
    url: string,
    outcome: { ok: boolean; status?: number; error?: string; durationMs: number },
  ): void {
    // Both branches persist the SAME structured shape as metadata so the
    // console can render the outcome uniformly (delivered vs not, HTTP status,
    // target URL, latency) — not just a green/red pill. `delivered` is the
    // single field the UI keys on.
    const meta: Record<string, unknown> = {
      kind: 'webhook',
      event,
      url,
      delivered: outcome.ok,
      httpStatus: outcome.status ?? null,
      durationMs: outcome.durationMs,
      ...(outcome.error ? { error: outcome.error } : {}),
    };
    if (outcome.ok) {
      this.logger.info(
        `[webhook] ✓ recorded ${event} as DELIVERED (HTTP ${outcome.status}) in ${outcome.durationMs}ms → ${url}`,
      );
      this.completeTask(taskId, meta);
    } else {
      this.logger.error(
        `[webhook] ✗ recorded ${event} as NOT DELIVERED${outcome.status ? ` (HTTP ${outcome.status})` : ''} → ${url}: ${outcome.error ?? 'unknown error'}`,
      );
      this.failTask(
        taskId,
        `${event} delivery failed${outcome.status ? ` (HTTP ${outcome.status})` : ''}: ${outcome.error ?? 'unknown error'} → ${url}`,
        meta,
      );
    }
  }

  // ── Trigger system ──

  /**
   * Build declarative agent triggers. Each trigger defines a precondition
   * and an agent to fire when the precondition is met.
   */
  private buildTriggers(
    state: AuditState,
    resolvedRunId: string,
    opts: AuditOptions,
    auditId: string,
  ): AgentTrigger[] {
    const competitiveResearcher = new CompetitiveResearcher(this.anthropic);
    const insightsAggregator = new InsightsAggregator(this.anthropic);
    const testSynthesizer = new TestSynthesizer(this.anthropic);

    return [
      {
        // Holds until the crawl is complete so competitive grounding uses
        // the full observation set, not the first 3 pages. Matches the
        // POC's "wait for all screenshots before any analysis" pattern —
        // the user-facing wall-clock is unchanged because synthesis still
        // gates the webhook via the dependsOn chain.
        name: 'competitive-researcher',
        canStart: (s) => s.crawlComplete && s.observations.length > 0,
        repeatable: false,
        fired: false,
        run: (s) => competitiveResearcher.research([...s.observations], s.businessContext),
        onComplete: async (result) => {
          await this.updateAnalysisField(state.analysisId, 'competitive', result);

          // Notify downstream (crobot -> Klaviyo) the moment competitors
          // are known. Deliberately fired AFTER the DB write so a webhook
          // consumer that immediately re-reads the audit sees the same
          // data. Not awaited and never throws — a marketing side-channel
          // must not delay or fail the analysis pipeline.
          if (opts.competitorsWebhookUrl) {
            void this.fireCompetitorsIdentifiedWebhook(
              opts.competitorsWebhookUrl,
              opts.webhookSecret,
              { auditId, analysisId: state.analysisId, runId: resolvedRunId },
              result,
              opts.jobId,
            );
          }
        },
      },
      {
        // Fires once the crawl is done — the visual-retry loop has already
        // exhausted its budget by the time crawlComplete flips, so any
        // remaining failedPages are abandoned. Running with the partial
        // observation set is better than never firing at all.
        name: 'insights-aggregator',
        canStart: (s) => s.crawlComplete && s.observations.length > 0,
        repeatable: false,
        fired: false,
        run: (s) => insightsAggregator.aggregate([...s.observations], s.businessContext),
        onComplete: async (result) => {
          await this.updateAnalysisField(state.analysisId, 'insights', result);
        },
      },
      {
        // Same partial-observation policy as insights-aggregator: never gate
        // on `failedPages.length === 0` — that left waitForAgent hanging
        // forever in production when the visual-retry budget exhausted with
        // some pages still failed.
        //
        // `dependsOn` makes evaluateTriggers block this run() until the
        // declared sibling agents complete (with a hard 2-minute skip
        // ceiling — see `runTrigger`). This grounds synthesis in
        // heuristic gaps + competitor positioning when those finish first
        // (typical, since insights ~30s and competitive ~50s), while
        // bounding wall-clock when a sibling stalls.
        name: 'test-synthesizer',
        canStart: (s) => s.crawlComplete && s.observations.length > 0,
        repeatable: false,
        fired: false,
        // No dep on insights/competitive: synth runs PARALLEL to them so
        // the creative reasoning isn't shaped by their already-digested
        // narrative. The POC ran one big multimodal call with broad
        // latitude; mimicking that architecture here trades back the
        // wow factor.
        run: async (s) => {
          this.logger.info(
            `[test-synthesizer] Launching with ${s.observations.length} observations, ` +
              `${s.pages.length} pages, ${s.pendingAnalyses.length} tracked analyses`,
          );
          const synthCtx = {
            baseline: s.baseline,
          };
          // Load screenshots so Sonnet can reason about pixels, not just
          // Haiku's text observations. This is the load-bearing fix vs.
          // the old multimodal-Gemini POC. Best effort: if loading fails
          // or no manifest is available, fall back to text-only — better
          // than crashing the audit.
          let synthImages: readonly ImagePart[] = [];
          if (s.manifest) {
            try {
              synthImages = await loadImagePartsForSynthesis(s.manifest);
            } catch (err) {
              this.logger.warning(
                `[test-synthesizer] screenshot load failed — proceeding text-only: ` +
                  `${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          this.logger.info(
            `[test-synthesizer] context: baselineCR=${
              s.baseline.baselineConversionRatePct !== undefined
                ? `${s.baseline.baselineConversionRatePct.toFixed(2)}%`
                : 'unknown'
            }, screenshots=${synthImages.length}`,
          );
          return testSynthesizer.synthesize(
            [...s.observations],
            s.businessContext,
            synthCtx,
            synthImages,
          );
        },
        onComplete: async (result, s) => {
          // Build the core analysis payload
          const observationsData = [
            {
              pageObservations: s.observations.map((o) => ({
                pageUrl: o.pageUrl,
                pageTitle: o.pageTitle,
                issues: o.issues,
                opportunities: o.opportunities,
                heuristicNotes: o.heuristicNotes,
              })),
              crossPagePatterns: [],
              quickWins: [],
            },
          ];

          const coreData: Record<string, unknown> = {
            result,
            runId: resolvedRunId,
            sectionIndex: s.sectionIndex,
            observations: observationsData,
            crawlAreaStats: s.crawlAreaStats,
          };

          // Merge with any partial record (competitive may have landed first)
          const existing = await analysisRepo.getById(this.db, s.analysisId);
          if (existing) {
            const partial = JSON.parse(existing);
            // Preserve fields that background agents already wrote
            if (partial.competitive) coreData.competitive = partial.competitive;
            if (partial.insights) coreData.insights = partial.insights;
            await analysisRepo.update(this.db, s.analysisId, JSON.stringify(coreData));
          } else {
            await analysisRepo.save(this.db, s.analysisId, JSON.stringify(coreData));
          }
          this.logger.info(`[test-synthesizer] saved analysis ${s.analysisId} to DB`);
        },
      },
    ];
  }

  /**
   * Evaluate all triggers against current state. Fires agents via
   * BackgroundTaskManager when preconditions are met.
   *
   * When a trigger declares `dependsOn`, its `run` is held until each
   * named sibling agent settles, OR until the per-dep `DEP_WAIT_DEADLINE_MS`
   * deadline is hit (skip with a warning so a stalled sibling doesn't
   * indefinitely block the audit). The trigger is still ENQUEUED
   * immediately — the wait happens inside the enqueued fn.
   */
  private evaluateTriggers(triggers: readonly AgentTrigger[], state: AuditState): void {
    for (const trigger of triggers) {
      if (trigger.fired && !trigger.repeatable) continue;
      if (!trigger.canStart(state)) continue;

      trigger.fired = true;
      this.logger.info(`[trigger] ${trigger.name} activated (obs=${state.observations.length})`);

      const deps = trigger.dependsOn ?? [];

      this.taskManager.enqueue({
        analysisId: state.analysisId,
        agentName: trigger.name,
        // Tag every nested LLM call with this trigger's name so the
        // operator console can group them under the right stage. Without
        // this wrap the calls inherit only the auditId/jobId set by the
        // audit runner and end up in the `_unscoped` bucket.
        fn: async () => {
          if (deps.length > 0) {
            await this.waitForDeps(state.analysisId, trigger.name, deps);
          }
          return runWithLlmContext({ taskName: trigger.name }, () => trigger.run(state));
        },
        onComplete: (result) => trigger.onComplete(result, state),
        maxRetries: 2,
        jobId: state.jobId,
      });
    }
  }

  /**
   * Wait for each named sibling agent to finish. Per-dep deadline so a
   * stalled sibling never indefinitely blocks the dependent. Logs a
   * skip notice when the deadline fires.
   */
  private async waitForDeps(
    analysisId: string,
    triggerName: string,
    deps: readonly string[],
  ): Promise<void> {
    const DEP_WAIT_DEADLINE_MS = 120_000; // 2 minutes per dep
    await Promise.all(
      deps.map(async (dep) => {
        const start = Date.now();
        const result = await Promise.race([
          this.taskManager
            .waitForAgent(analysisId, dep)
            .then(() => 'ok' as const)
            .catch((err) => {
              this.logger.warning(
                `[deps] ${triggerName}: dependency ${dep} threw — proceeding without it (${err instanceof Error ? err.message : String(err)})`,
              );
              return 'error' as const;
            }),
          new Promise<'timeout'>((resolve) =>
            setTimeout(() => resolve('timeout'), DEP_WAIT_DEADLINE_MS),
          ),
        ]);
        const elapsed = Date.now() - start;
        if (result === 'timeout') {
          this.logger.warning(
            `[deps] ${triggerName}: dep ${dep} not done after ${elapsed}ms (deadline ${DEP_WAIT_DEADLINE_MS}ms) — skipping`,
          );
        } else if (result === 'ok') {
          this.logger.info(`[deps] ${triggerName}: dep ${dep} ready (waited ${elapsed}ms)`);
        }
      }),
    );
  }

  // ── Private helpers ──

  private async analyzePageVisually(
    analyst: VisualAnalyst,
    page: RawPageRecord,
  ): Promise<VisualAnalystObservation | null> {
    // Tag every nested LLM call (Gemini Flash for the per-page analyst,
    // plus any retry call) with taskName so the console groups them under
    // the visual-analysis stage instead of dumping them into _unscoped.
    return runWithLlmContext({ taskName: 'visual-analysis' }, async () => {
      try {
        const screenshotBuffer = await fs.readFile(page.fullPageScreenshotAbsolutePath);
        const tiles = await compressForAnalysisToTiles(screenshotBuffer);
        return await analyst.analyze(
          {
            url: page.url,
            title: page.title,
            pageType: page.pageType,
            seq: page.seq,
          },
          tiles,
        );
      } catch (err) {
        this.logger.warning(
          `Visual analysis failed for page ${page.seq} (${page.url}): ` +
            (err instanceof Error ? err.message : String(err)),
        );
        return null;
      }
    });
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
    const CONCURRENCY = 3;
    const deadline = Date.now() + RETRY_BUDGET_MS;
    let round = 0;

    while (state.failedPages.length > 0 && Date.now() < deadline) {
      round++;
      const remainingMs = deadline - Date.now();
      this.logger.info(
        `[visual-retry] Round ${round}: ${state.failedPages.length} failed pages remaining ` +
          `(${Math.round(remainingMs / 1000)}s budget left)`,
      );

      // Process pages with bounded concurrency. Each call is now per-page
      // with tiles, so the prior 6-page-per-call batching is gone — that
      // simplifies prompt labelling (tiles all belong to one page) and
      // matches the visual-analyst's single-page shape.
      const pagesThisRound = [...state.failedPages];
      const recovered: Set<RawPageRecord> = new Set();

      const tasks = pagesThisRound.map((page) => async () => {
        if (Date.now() >= deadline) return;
        const ok = await this.retryPageWithClaude(page, state);
        if (ok) recovered.add(page);
      });
      await pLimit(CONCURRENCY, tasks);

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
        this.logger.info(`[visual-retry] Round ${round}: no pages recovered`);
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
   * Retry one failed page with Claude Haiku vision, tiling tall pages so
   * the model sees the full content at native width. Returns true on
   * success (observation pushed to state.observations) and false otherwise.
   */
  private async retryPageWithClaude(page: RawPageRecord, state: AuditState): Promise<boolean> {
    let tiles: Buffer[];
    try {
      const buf = await fs.readFile(page.fullPageScreenshotAbsolutePath);
      tiles = await compressForAnalysisToTiles(buf);
    } catch {
      this.logger.warning(
        `[visual-retry] Cannot read screenshot for page ${page.seq} (${page.url})`,
      );
      return false;
    }

    if (tiles.length === 0) {
      return false;
    }

    const imageParts: ImagePart[] = tiles.map((t) => ({
      inlineData: {
        mimeType: 'image/jpeg',
        data: t.toString('base64'),
      },
    }));

    const manifestSummary = `FUNNEL PAGE:\nPage ${page.seq}: "${page.title}" (${page.url}) — ${page.pageType}`;
    const tileNote =
      tiles.length > 1
        ? `\n\nTILES: The ${tiles.length} images above are top-to-bottom slices of ONE page (each consecutive tile shares ~200 px of overlap with the previous one). Treat them as one continuous page.`
        : '';
    const prompt = buildObservationPrompt(manifestSummary, 1) + tileNote;

    try {
      this.logger.info(
        `[visual-retry] Page ${page.seq} (${page.url}) → Claude Haiku, tiles=${tiles.length}`,
      );

      const batch = await generateWithClaude<BatchObservation>(this.anthropic, {
        model: 'claude-haiku-4-5-20251001',
        system: getPrompt('observation.system'),
        prompt,
        imageParts,
        maxTokens: 8192,
        schema: batchObservationSchema,
        schemaHint: OBSERVATION_SCHEMA_HINT,
        observability: { promptName: 'observation.system', taskName: 'visual-analysis' },
      });

      // Schema returns BatchObservation; with one page it should produce
      // exactly one entry, but defensively iterate.
      for (const obs of batch.pageObservations) {
        state.observations.push({
          pageUrl: obs.pageUrl || page.url,
          pageTitle: obs.pageTitle || page.title,
          issues: obs.issues,
          opportunities: obs.opportunities,
          heuristicNotes: obs.heuristicNotes,
          summary: obs.issues[0] ?? 'Page analyzed via Claude fallback',
        });
      }

      this.logger.info(
        `[visual-retry] Page ${page.seq} recovered (${batch.pageObservations.length} observation(s))`,
      );

      return batch.pageObservations.length > 0;
    } catch (err) {
      this.logger.warning(
        `[visual-retry] Page ${page.seq} (${page.url}) failed: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return false;
    }
  }

  /**
   * Update a single field on a stored analysis record.
   * Creates the record if it doesn't exist (race with test-synthesizer).
   */
  private async updateAnalysisField(
    analysisId: string,
    field: string,
    value: unknown,
  ): Promise<void> {
    const raw = await analysisRepo.getById(this.db, analysisId);
    if (!raw) {
      // Analysis not saved yet (test-synth hasn't finished).
      // Save a partial record that test-synth will overwrite.
      this.logger.info(
        `[bg] ${field} ready before analysis saved — storing partial for ${analysisId}`,
      );
      await analysisRepo.save(this.db, analysisId, JSON.stringify({ [field]: value }));
      return;
    }

    const data = JSON.parse(raw);
    data[field] = value;
    await analysisRepo.update(this.db, analysisId, JSON.stringify(data));
    this.logger.info(`[bg] ${field} written to DB for ${analysisId}`);
  }

  /**
   * Fire crobot's Apify-shaped `crawler-complete` webhook so its existing
   * DownloadScreenshotsJob → UploadToGoogleDriveJob pipeline picks up our
   * full-page screenshots unchanged. Each entry carries `screenshot_url`
   * (the absolute URL crobot will HTTP-fetch) and `page_url` (the original
   * page URL we crawled, kept for crobot's `meta.screenshots[].page_url`).
   */
  private async fireCrawlerCompleteWebhook(
    webhookUrl: string,
    webhookSecret: string | undefined,
    pages: readonly PageRecord[],
  ): Promise<void> {
    const screenshots = pages.map((p) => ({
      screenshot_url: `${this.appUrl}${p.fullPageScreenshot}`,
      page_url: p.url,
    }));
    await this.fireAuditWebhook(webhookUrl, webhookSecret, {
      event: 'crawler-complete',
      screenshots,
      count: screenshots.length,
    });
  }

  /**
   * Fire the `competitors-identified` webhook as soon as competitive
   * research settles. Projects each competitor down to the fields a
   * downstream marketing consumer needs — the full benchmark block still
   * ships authoritatively in `audit.roadmap.complete`, so duplicating it
   * here would only add payload weight and a second source of truth.
   *
   * Competitors with no resolvable homepage are sent with `website: null`
   * rather than dropped: the name alone is still segmentable.
   *
   * Takes `unknown` because the trigger contract erases the agent's
   * return type. The payload is re-validated here rather than cast — this
   * is LLM output crossing a service boundary, and a malformed
   * competitive block must produce no webhook, not a corrupt one.
   */
  private async fireCompetitorsIdentifiedWebhook(
    webhookUrl: string,
    webhookSecret: string | undefined,
    ids: { auditId: string; analysisId: string; runId: string },
    competitive: unknown,
    jobId?: string,
  ): Promise<void> {
    const parsed = competitivePartialSchema.safeParse(competitive);

    if (!parsed.success) {
      this.logger.warning(
        '[webhook] Competitive result failed validation — skipping competitors-identified',
      );
      return;
    }

    const competitors = parsed.data.competitivePositioning.competitors
      .filter((c) => c.name.trim() !== '')
      .map((c) => ({
        id: c.id,
        name: c.name.trim(),
        website: c.website.trim() !== '' ? c.website.trim() : null,
      }));

    if (competitors.length === 0) {
      this.logger.info('[webhook] No named competitors — skipping competitors-identified');
      return;
    }

    // Own webhook-delivery task so this mid-analysis delivery is visible in
    // the console with its real outcome (created only once we're actually
    // firing — skipped cases above leave no dangling task).
    const taskId = this.createAndStartTask(jobId, TASK_NAMES.WEBHOOK_DELIVERY);
    const outcome = await this.fireAuditWebhook(webhookUrl, webhookSecret, {
      event: 'audit.competitors.identified',
      ...ids,
      competitors,
      count: competitors.length,
    });
    this.recordWebhookOutcome(taskId, 'audit.competitors.identified', webhookUrl, outcome);
  }

  /**
   * Deliver a webhook and RETURN the real outcome (never throws). Callers
   * record this on the `webhook-delivery` task so the operator console shows
   * exactly what happened — HTTP status, target URL, latency, or the failure
   * reason — instead of a meaningless "complete". A non-2xx or a transport
   * error is a FAILED delivery, and the caller marks the task failed with the
   * reason (so a lost webhook like a 502 during a downstream restart is
   * loud + visible, not silently swallowed).
   */
  private async fireAuditWebhook(
    webhookUrl: string,
    webhookSecret: string | undefined,
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; status?: number; error?: string; durationMs: number }> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (webhookSecret) {
      headers['X-Webhook-Secret'] = webhookSecret;
    }

    const started = Date.now();
    try {
      // Log secret PRESENCE + length (never the value) — a missing/short
      // secret is the usual cause of a crobot 401 on the webhook endpoint.
      const secretInfo = webhookSecret
        ? `secret=present(len ${webhookSecret.length})`
        : 'secret=ABSENT';
      this.logger.info(`[webhook] Firing ${payload.event} → ${webhookUrl} [${secretInfo}]`);
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      });
      const durationMs = Date.now() - started;

      if (response.ok) {
        this.logger.info(
          `[webhook] ${payload.event} delivered → HTTP ${response.status} in ${durationMs}ms`,
        );
        return { ok: true, status: response.status, durationMs };
      }

      const body = (await response.text().catch(() => '(no body)')).slice(0, 300);
      this.logger.error(
        `[webhook] ${payload.event} REJECTED → HTTP ${response.status} in ${durationMs}ms: ${body}`,
      );
      return {
        ok: false,
        status: response.status,
        error: `HTTP ${response.status}: ${body}`,
        durationMs,
      };
    } catch (err) {
      const durationMs = Date.now() - started;
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `[webhook] ${payload.event} FAILED to deliver → ${webhookUrl} after ${durationMs}ms: ${msg}`,
      );
      return { ok: false, error: msg, durationMs };
    }
  }
}

// ── Helpers ──

function generateId(): string {
  return Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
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

  return parts.length > 0 ? parts.join('\n') : 'General conversion optimization audit';
}
