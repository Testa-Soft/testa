import 'dotenv/config';
// Use Anthropic DIRECT (the key is live again). Honors .env's
// LLM_PROVIDER=direct; override to bedrock via the env var if ever needed.

import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { ClaudeClient } from '../src/ai/claude-client.js';
import { CrawlSession } from '../src/workflows/funnel-crawl/crawler/crawl-session.js';
import { runHeuristicCrawl } from '../src/workflows/funnel-crawl/crawler/heuristic-crawl-loop.js';
import { TranscriptCollector } from '../src/workflows/funnel-crawl/crawler/transcript.js';
import { ScreenshotStore } from '../src/workflows/funnel-crawl/storage/screenshot-store.js';

const INIT = `
  if (typeof globalThis.__name === 'undefined') { globalThis.__name = function(t){ return t; }; }
  if (typeof globalThis.__defProp === 'undefined') { globalThis.__defProp = Object.defineProperty; }
`;

async function run(site: string) {
  const slug = site.replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '-');
  const runId = `bench-${slug}`;
  const session = new CrawlSession(undefined, 30);
  const store = new ScreenshotStore(runId);
  await store.init();
  const logger = {
    info: (m: string) => console.log(`[inc] ${m}`),
    warning: (m: string) => console.warn(`[inc] ${m}`),
    error: (m: string) => console.error(`[inc] ${m}`),
  };
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 1080 },
    ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  await page.addInitScript(INIT);
  const claude = new ClaudeClient({
    provider: 'direct',
    model: process.env['FUNNEL_CRAWL_MODEL'] ?? 'claude-haiku-4-5-20251001',
  });

  const startedAt = Date.now();
  let error: string | null = null;
  try {
    await runHeuristicCrawl(site, {
      page,
      store,
      session,
      logger,
      config: { waitAfterClick: 1000, viewportWidth: 1440, viewportHeight: 1080 },
      claude,
      maxIterations: 80,
      maxDurationMs: 300_000,
      enoughPages: 15,
      transcript: new TranscriptCollector(),
      modeOverride: 'ecommerce',
    });
  } catch (e: any) {
    error = (e.message || String(e)).split('\n')[0];
  }
  await browser.close();

  const pages = session
    .getPages()
    .map((p) => ({ seq: p.seq, pageType: p.pageType, isTerminal: p.isTerminal, url: p.url }));
  const byType: Record<string, number> = {};
  for (const p of pages) byType[p.pageType] = (byType[p.pageType] ?? 0) + 1;
  const result = {
    site,
    durationMs: Date.now() - startedAt,
    error,
    pageCount: pages.length,
    byType,
    pages,
  };
  mkdirSync('storage/eshop-experiment', { recursive: true });
  writeFileSync(`storage/eshop-experiment/INCUMBENT-${slug}.json`, JSON.stringify(result, null, 2));
  console.log(`\n════════ INCUMBENT ${site} ════════`);
  console.log(JSON.stringify(result, null, 2));
  return result;
}

(async () => {
  for (const s of process.argv.slice(2)) {
    await run(s).catch((e) => console.log('FATAL', s, e?.message?.split('\n')[0]));
  }
})();
