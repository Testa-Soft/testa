/**
 * One-off sweep of the 4 task sites with the exact URLs from the brief.
 * Prints pages / terminals / shape per site. NOT a vitest test — networked,
 * costs money. Delete after use.
 */
import 'dotenv/config';
import { ClaudeClient } from '../src/ai/claude-client.js';
import { MODELS } from '../src/config.js';
import { createAgentContext } from '../src/core/agent-context.js';
import { createCrawlFunnelStep } from '../src/workflows/funnel-crawl/steps/crawl-funnel-step.js';
import type { CrawlerLogger } from '../src/workflows/funnel-crawl/types.js';

const SITES = [
  { name: 'bioma', url: 'https://bioma.health/weight-loss' },
  { name: 'perfectbody', url: 'https://perfectbody.me/v2' },
  { name: 'ratepunk', url: 'https://flights.ratepunk.com' },
  { name: 'noreo', url: 'https://noreo.lt' },
];

const onlyArg = process.argv.indexOf('--only');
const only = onlyArg >= 0 ? process.argv[onlyArg + 1]?.split(',') : undefined;

function pathOf(u: string): string {
  try {
    return new URL(u).pathname.replace(/\/checkouts\/[^/]+\/[^/]+.*$/i, '/checkouts/') || '/';
  } catch {
    return u;
  }
}

function quiet(prefix: string): CrawlerLogger {
  const verbose = process.env.VERBOSE === '1';
  return {
    info: (m) => {
      if (
        verbose ||
        /subagent|terminal|Promoted|Funnel entered|psp:|Dispatching|iter \d+\]/i.test(m)
      ) {
        console.log(`  [${prefix}] ${m}`);
      }
    },
    warning: (m) => console.warn(`  [${prefix}] WARN ${m}`),
    error: (m) => console.error(`  [${prefix}] ERR ${m}`),
  };
}

async function main(): Promise<void> {
  const claude = new ClaudeClient({ model: MODELS.funnelCrawl });
  console.log(`\nmodel=${MODELS.funnelCrawl}\n`);

  for (const site of SITES) {
    if (only && !only.includes(site.name)) continue;
    const runId = `crawl4-${site.name}-${process.pid}`;
    const input = {
      startUrl: site.url,
      runId,
      maxPages: 40,
      enoughPages: 25,
      maxDurationMs: 480_000,
      testEmail: 'qa+12344@kilo.health',
    };
    const step = createCrawlFunnelStep({ claude, logger: quiet(site.name) });
    const ctx = createAgentContext({ runId, workflowName: 'crawl4', params: input });

    console.log(`\n▶ ${site.name} (${site.url})`);
    const t0 = Date.now();
    try {
      const out = (await step.execute(input as never, ctx)) as {
        pages: ReadonlyArray<{ url: string; pageType: string; isTerminal: boolean }>;
      };
      const terms = out.pages.filter((p) => p.isTerminal);
      console.log(
        `  → ${out.pages.length} pages, ${terms.length} terminal(s), ${Math.round((Date.now() - t0) / 1000)}s`,
      );
      const shape = [
        ...new Set(
          out.pages.map((p) => `${p.isTerminal ? '★' : ' '} ${p.pageType} ${pathOf(p.url)}`),
        ),
      ].sort();
      for (const s of shape) console.log(`     ${s}`);
    } catch (err) {
      console.error(
        `  ✗ ${site.name} errored: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

main().catch((e) => {
  console.error('crashed:', e);
  process.exit(2);
});
