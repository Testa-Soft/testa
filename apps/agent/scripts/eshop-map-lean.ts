/**
 * Lean driver for the REAL ecommerce structure-mapper (runEcommerceCrawl),
 * skipping the full funnel-crawl workflow's heavy per-page section
 * classification. Exercises the exact production mapper + shared legal-page
 * filter, then prints the captured page-type map and what the filter pruned.
 *
 *   CRAWLER_ECOMMERCE_SUBAGENT=true CRAWLER_EXCLUDE_LEGAL_PAGES=true \
 *     npx tsx scripts/eshop-map-lean.ts https://trainingnets.com https://darntough.com
 */
import 'dotenv/config';
import { chromium } from 'playwright';
import { ClaudeClient } from '../src/ai/claude-client.js';
import { MODELS } from '../src/config.js';
import { buildBrowserContextOptions } from '../src/workflows/funnel-crawl/browser/context-options.js';
import { CrawlSession } from '../src/workflows/funnel-crawl/crawler/crawl-session.js';
import { runEcommerceCrawl } from '../src/workflows/funnel-crawl/ecommerce/run-ecommerce-crawl.js';
import {
  classifyPageValue,
  filterOutLegalPages,
} from '../src/workflows/funnel-crawl/page-classification.js';
import { ScreenshotStore } from '../src/workflows/funnel-crawl/storage/screenshot-store.js';
import type { CrawlerLogger } from '../src/workflows/funnel-crawl/types.js';

const slug = (u: string) =>
  u
    .replace(/^https?:\/\//, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .slice(0, 40);

async function mapShop(startUrl: string): Promise<void> {
  const runId = `leanmap-${slug(startUrl)}`;
  const logger: CrawlerLogger = {
    info: (m) => console.log(`  · ${m}`),
    warning: (m) => console.warn(`  ! ${m}`),
    error: (m) => console.error(`  ✗ ${m}`),
  };
  const session = new CrawlSession(undefined, 22);
  const store = new ScreenshotStore(runId);
  await store.init();
  const claude = new ClaudeClient({ model: MODELS.funnelCrawl });
  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext(
      buildBrowserContextOptions({ viewportWidth: 1440, viewportHeight: 1080 }),
    );
    const page = await ctx.newPage();
    // R6: polyfill esbuild's __name stub for page.evaluate under tsx.
    await page.addInitScript(
      `if(typeof globalThis.__name==='undefined'){globalThis.__name=function(t,v){return Object.defineProperty(t,'name',{value:v,configurable:true})}}`,
    );
    await runEcommerceCrawl(startUrl, {
      page,
      store,
      session,
      logger,
      config: { waitAfterClick: 1000, viewportWidth: 1440, viewportHeight: 1080 },
      claude,
      enoughPages: 16,
    });
  } finally {
    await browser.close().catch(() => {});
  }

  const all = session.getPages();
  const kept = filterOutLegalPages(all, logger);
  const pruned = all.filter((p) => classifyPageValue(p.url) === 'legal');
  console.log(`\n  MAP (${kept.length} kept, ${pruned.length} legal pruned):`);
  for (const p of kept) console.log(`    ✓ ${p.pageType.padEnd(24)} ${p.url}`);
  if (pruned.length) {
    console.log(`  PRUNED (legal/policy):`);
    for (const p of pruned) console.log(`    ✗ ${p.pageType.padEnd(24)} ${p.url}`);
  }
}

(async () => {
  const sites = process.argv.slice(2);
  if (sites.length === 0) {
    console.error('usage: tsx scripts/eshop-map-lean.ts <url...>');
    process.exit(1);
  }
  for (const s of sites) {
    console.log(`\n════════════════ ${s} ════════════════`);
    await mapShop(s).catch((e) =>
      console.error(`  FATAL: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]}`),
    );
  }
  console.log('\nDONE');
})();
