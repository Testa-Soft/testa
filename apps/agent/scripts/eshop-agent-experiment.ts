import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { type Page, chromium, devices } from 'playwright';
import { z } from 'zod';
import { ClaudeClient } from './src/ai/claude-client.js';
import { createPluginTool } from './src/tools/plugin-adapter.js';
import { ToolRegistry } from './src/tools/tool-registry.js';
import { dismissPopups } from './src/workflows/funnel-crawl/browser/page-utils.js';
import {
  SIMILARITY_THRESHOLD,
  computeDHash,
  hammingDistance,
} from './src/workflows/funnel-crawl/dedup/dhash.js';

const INIT = `
  if (typeof globalThis.__name === 'undefined') { globalThis.__name = function(t){ return t; }; }
  if (typeof globalThis.__defProp === 'undefined') { globalThis.__defProp = Object.defineProperty; }
`;
const BUDGET_MS = 4 * 60 * 1000;
const MODEL = 'claude-sonnet-4-5-20250929';

// ── The lean prompt (this is the whole "subagent brain") ──
const SYSTEM = `You are mapping the STRUCTURE of an online shop — its essence, not its full catalog.
Your goal: capture a screenshot of every DISTINCT TYPE of page a shopper encounters, so a
reviewer could understand how the shop is built without visiting it.

Distinct page types worth one screenshot each:
- Home / landing
- A product-category or collection listing
- ONE representative product-detail page (do NOT visit many products — extras are treated as duplicates)
- The cart / basket
- The checkout entry (as far as you can reach without paying)
- Any other clearly-distinct template (search results, account, promo/lookbook)

Rules:
- Start by taking a screenshot of the current (home) page.
- Use goto(url) to move. Prefer links returned by the previous goto/screenshot call.
- After each navigation to a NEW type of page, take a screenshot with a short reason.
- One product page is enough. Do not enumerate products.
- If goto reports the page is unreachable/protected, do not retry it — move on or finish.
- When you have captured the essence (typically 5-8 screenshots), call finish with a
  one-paragraph summary of the shop's structure.
Keep moving deliberately. You have a limited action budget.`;

interface Shot {
  index: number;
  reason: string;
  url: string;
  duplicate: boolean;
}

function collectLinks() {
  const origin = location.origin;
  const seen = new Set<string>();
  const out: { text: string; href: string }[] = [];
  const push = (text: string, href: string) => {
    const t = (text || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (!href || !t) return;
    let abs: string;
    try {
      abs = new URL(href, location.href).href;
    } catch {
      return;
    }
    try {
      if (new URL(abs).origin !== origin) return;
    } catch {
      return;
    }
    const key = t + '|' + abs.split('#')[0];
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ text: t, href: abs });
  };
  document
    .querySelectorAll('a[href]')
    .forEach((a) => push((a as HTMLElement).innerText, (a as HTMLAnchorElement).href));
  document.querySelectorAll('button,[role="button"]').forEach((b) => {
    const h = b.getAttribute('data-href') || b.getAttribute('formaction');
    if (h) push((b as HTMLElement).innerText, h);
  });
  return out.slice(0, 30);
}

async function crawlSite(site: string, mobile: boolean) {
  const slug = site.replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '-');
  const dir = `storage/eshop-experiment/${slug}${mobile ? '-mobile' : ''}`;
  mkdirSync(dir, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext(
    mobile
      ? { ...devices['iPhone 13'], ignoreHTTPSErrors: true }
      : { viewport: { width: 1440, height: 1080 }, ignoreHTTPSErrors: true },
  );
  const page: Page = await ctx.newPage();
  await page.addInitScript(INIT);

  const hashes: bigint[] = [];
  const shots: Shot[] = [];
  const trace: string[] = [];
  const startedAt = Date.now();
  let finished: string | null = null;
  const overBudget = () => Date.now() - startedAt > BUDGET_MS;

  const tools = new ToolRegistry();

  tools.register(
    createPluginTool({
      name: 'goto',
      description:
        'Navigate to a URL on the shop. Returns page title and same-origin links to choose from.',
      inputSchema: z.object({ url: z.string() }),
      async execute({ url }) {
        trace.push(`goto ${url}`);
        if (overBudget()) return { ok: false, reason: 'action budget reached — call finish now' };
        try {
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
          await page.waitForTimeout(2000);
          await dismissPopups(page).catch(() => {});
        } catch (e: any) {
          return {
            ok: false,
            reason: `unreachable/protected: ${(e.message || '').split('\n')[0]}`,
          };
        }
        const title = await page.title().catch(() => '');
        const cur = page.url();
        const links = await page.evaluate(collectLinks).catch(() => []);
        return { ok: true, title, url: cur, links };
      },
    }),
  );

  tools.register(
    createPluginTool({
      name: 'screenshot',
      description:
        'Capture a full-page screenshot of the current page. Near-duplicate pages are flagged as duplicates.',
      inputSchema: z.object({
        reason: z.string().describe("short label, e.g. 'home', 'category: shoes', 'product page'"),
      }),
      async execute({ reason }) {
        if (overBudget())
          return { saved: false, reason: 'action budget reached — call finish now' };
        const buf = await page
          .screenshot({ fullPage: true, type: 'jpeg', quality: 68 })
          .catch(() => null);
        if (!buf) return { saved: false, reason: 'screenshot failed' };
        const h = await computeDHash(buf as Buffer);
        const dup = hashes.some((prev) => hammingDistance(prev, h) <= SIMILARITY_THRESHOLD);
        hashes.push(h);
        const index = shots.length;
        writeFileSync(
          `${dir}/${String(index).padStart(2, '0')}-${reason.replace(/[^a-z0-9]+/gi, '-').slice(0, 30)}${dup ? '-DUP' : ''}.jpg`,
          buf,
        );
        shots.push({ index, reason, url: page.url(), duplicate: dup });
        trace.push(`shot#${index} "${reason}" ${dup ? '(DUPLICATE)' : ''} @ ${page.url()}`);
        return {
          saved: true,
          index,
          duplicate: dup,
          note: dup
            ? 'This looks like a page type you already captured.'
            : 'New distinct page captured.',
        };
      },
    }),
  );

  tools.register(
    createPluginTool({
      name: 'finish',
      description:
        "End the crawl. Provide a one-paragraph summary of the shop's structure/essence.",
      inputSchema: z.object({ summary: z.string() }),
      async execute({ summary }) {
        finished = summary;
        trace.push('finish');
        return { done: true };
      },
    }),
  );

  const claude = new ClaudeClient({ provider: 'bedrock', model: MODEL });
  let error: string | null = null;
  try {
    await claude.complete(
      `Map the shop at ${site}. First goto ${site}, then screenshot the home page, then explore its distinct page types.`,
      { system: SYSTEM, tools, maxRounds: 30, maxTokens: 1200 },
    );
  } catch (e: any) {
    error = (e.message || String(e)).split('\n')[0];
  }

  await browser.close();
  const result = {
    site,
    mobile,
    durationMs: Date.now() - startedAt,
    error,
    shots,
    distinctShots: shots.filter((s) => !s.duplicate).length,
    duplicateShots: shots.filter((s) => s.duplicate).length,
    summary: finished,
    trace,
  };
  writeFileSync(`${dir}/result.json`, JSON.stringify(result, null, 2));
  return result;
}

(async () => {
  const sites = process.argv.slice(2);
  if (sites.length === 0) {
    console.error('usage: tsx .eshop-agent.ts <url...>');
    process.exit(1);
  }
  for (const s of sites) {
    console.log(`\n════════════════ ${s} ════════════════`);
    const r = await crawlSite(s, false).catch((e) => ({
      site: s,
      fatal: (e.message || String(e)).split('\n')[0],
    }));
    console.log(JSON.stringify(r, null, 2));
  }
})();
