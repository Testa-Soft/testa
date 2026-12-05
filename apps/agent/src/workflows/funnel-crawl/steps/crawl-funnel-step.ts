import { chromium } from "playwright";
import { acquireBrowserSlot } from "../../../ai/browser-gate.js";
import type { WorkflowStep } from "../../../core/types.js";
import type { ClaudeClient } from "../../../ai/claude-client.js";
import { StepError } from "../../../core/errors.js";
import {
  CrawlStepOutputSchema,
  FunnelCrawlInputSchema,
  type CrawlStepOutput,
  type FunnelCrawlInput,
} from "../schemas.js";
import { CrawlSession } from "../crawler/crawl-session.js";
import { ScreenshotStore, resolveRunId } from "../storage/screenshot-store.js";
import { runHeuristicCrawl } from "../crawler/heuristic-crawl-loop.js";
import { TranscriptCollector } from "../crawler/transcript.js";
import { setTestEmail } from "../crawler/field-matcher.js";
import { resolveExplicitMode } from "../mode/detect-mode.js";
import { buildBrowserContextOptions } from "../browser/context-options.js";
import type { CrawlerLogger } from "../types.js";

/**
 * Creates the crawl-funnel step.
 *
 * Uses a hybrid approach: local heuristics handle pages that can be
 * classified deterministically (quizzes, forms, landing pages, pricing,
 * interstitials). Pages that heuristics can't classify or navigate get
 * automatic single-shot LLM fallback. Also escalates to LLM when
 * heuristic actions fail to produce a page change.
 *
 * This is transparent to the caller — no mode selection needed. The
 * crawler always tries the fast path first and escalates as needed.
 *
 * Same step ID ("crawl-funnel"), same input/output schemas — fully
 * backward-compatible with downstream steps (classify-sections,
 * write-manifest).
 */
export function createCrawlFunnelStep(options?: {
  readonly apiKey?: string;
  readonly logger?: CrawlerLogger;
  readonly claude?: ClaudeClient;
}): WorkflowStep<FunnelCrawlInput, CrawlStepOutput> {
  const logger: CrawlerLogger = options?.logger ?? {
    info: (msg: string) => console.log(`[crawl-agent] ${msg}`),
    warning: (msg: string) => console.warn(`[crawl-agent] ${msg}`),
    error: (msg: string) => console.error(`[crawl-agent] ${msg}`),
  };

  return {
    id: "crawl-funnel",
    name: "Crawl Funnel",
    description:
      "Drives a headless browser through the funnel, captures full-page screenshots of every distinct state",
    dependencies: [],
    inputSchema: FunnelCrawlInputSchema,
    outputSchema: CrawlStepOutputSchema,

    async execute(input, context) {
      const claude = options?.claude;
      if (!claude) {
        throw new StepError(
          "crawl-funnel",
          "crawl-funnel step requires a ClaudeClient instance via options.claude",
        );
      }

      const startTime = Date.now();

      // Configure test email for this crawl run
      if (input.testEmail) {
        setTestEmail(input.testEmail);
      }

      const session = new CrawlSession(undefined, input.maxPages);
      const runId = await resolveRunId({
        name: input.name,
        runId: input.runId,
        fallbackId: context.runId,
      });
      const viewportWidth = input.viewportWidth ?? 1440;
      const viewportHeight = input.viewportHeight ?? 1080;

      const store = new ScreenshotStore(runId);
      await store.init();

      logger.info(`Launching browser for ${input.startUrl}`);
      // Hold a global browser slot for the whole crawl (launch → close) so
      // concurrent crawl runs can't spawn unbounded headless Chromium.
      const releaseBrowserSlot = await acquireBrowserSlot();
      const browser = await chromium.launch({ headless: true }).catch((err) => {
        releaseBrowserSlot();
        throw err;
      });

      try {
        const browserContext = await browser.newContext(
          buildBrowserContextOptions({ viewportWidth, viewportHeight }),
        );
        const page = await browserContext.newPage();

        // Polyfill esbuild's __name and __defProp helpers in the browser
        // context. When running via tsx (esbuild with keepNames: true),
        // arrow functions inside page.evaluate() callbacks get wrapped
        // with __name(...) calls. The helper is defined at module scope
        // in Node but doesn't exist in the browser. This init script
        // injects no-op stubs so the serialized evaluate code works.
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

        await runHeuristicCrawl(input.startUrl, {
          page,
          store,
          session,
          logger,
          config: {
            waitAfterClick: input.waitAfterClick ?? 1000,
            viewportWidth,
            viewportHeight,
          },
          claude,
          maxIterations: input.maxIterations,
          maxDurationMs: input.maxDurationMs,
          enoughPages: input.enoughPages,
          transcript,
          modeOverride: resolveExplicitMode(input.mode),
        });

        // Save transcript alongside manifest
        const transcriptEntries = transcript.toJSON();
        if (transcriptEntries.length > 0) {
          await store.writeTranscript(transcriptEntries);
          logger.info(`Saved transcript with ${transcriptEntries.length} entries`);
        }

        // Build output from session state
        const pages = [...session.getPages()];
        const durationMs = Date.now() - startTime;

        logger.info(
          `Crawl complete: ${pages.length} pages captured in ${durationMs}ms`,
        );

        return {
          runId,
          startUrl: input.startUrl,
          pages,
          cacheStats: {
            cacheHits: 0,
            cacheMisses: pages.length,
            cacheSize: 0,
          },
          durationMs,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new StepError(
          "crawl-funnel",
          `Crawl failed: ${msg}`,
          err instanceof Error ? err : undefined,
        );
      } finally {
        logger.info("Closing browser");
        await browser.close().catch(() => {});
        releaseBrowserSlot();
      }
    },
  };
}
