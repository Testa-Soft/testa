/**
 * Funnel-crawl regression harness.
 *
 * Runs the crawler against a fixed set of golden sites, evaluates
 * INVARIANT assertions (tolerant of LLM non-determinism via majority-of-K),
 * diffs the captured "manifest shape" against a stored baseline, and reports
 * per-site pass/fail + timing. Exits non-zero if any hard assertion fails.
 *
 * Usage:
 *   npx tsx scripts/regression-crawl.ts                      # default sweep, 1 run each
 *   npx tsx scripts/regression-crawl.ts --sites ratepunk,perfectbody
 *   npx tsx scripts/regression-crawl.ts --runs 3            # 3 runs/site, majority wins
 *   npx tsx scripts/regression-crawl.ts --update-baseline   # rewrite baselines (review the git diff!)
 *
 * This is NOT a vitest test — it is slow, networked, and costs money. Run it
 * manually before merging any change under src/workflows/funnel-crawl/.
 */
import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeClient } from "../src/ai/claude-client.js";
import { MODELS } from "../src/config.js";
import { createCrawlFunnelStep } from "../src/workflows/funnel-crawl/steps/crawl-funnel-step.js";
import { createAgentContext } from "../src/core/agent-context.js";
import { isAllowedNavigation } from "../src/workflows/funnel-crawl/crawler/url-policy.js";
import type { CrawlerLogger } from "../src/workflows/funnel-crawl/types.js";
import { selectSites, type SiteSpec } from "./regression/sites.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASELINE_DIR = join(HERE, "regression", "baseline");

interface RunResult {
  readonly ok: boolean;
  readonly pageCount: number;
  readonly durationMs: number;
  readonly offOriginUrls: readonly string[];
  readonly hasTerminalOrSignup: boolean;
  readonly reachedPathPattern: boolean;
  readonly shape: readonly string[]; // sorted unique "pageType /path"
  readonly error?: string;
}

interface SiteReport {
  readonly site: string;
  readonly runs: readonly RunResult[];
  readonly pass: boolean;
  readonly failures: readonly string[];
  readonly baselineDiff: { added: readonly string[]; removed: readonly string[] };
}

function quietLogger(prefix: string): CrawlerLogger {
  // Only surface warnings/errors during a sweep; per-run summary is printed
  // by the harness itself.
  return {
    info: () => {},
    warning: (m) => console.warn(`  [${prefix}] WARN ${m}`),
    error: (m) => console.error(`  [${prefix}] ERROR ${m}`),
  };
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname || "/";
  } catch {
    return url;
  }
}

async function runOnce(
  site: SiteSpec,
  claude: ClaudeClient,
  runIndex: number,
): Promise<RunResult> {
  const runId = `regression-${site.name}-${runIndex}-${process.pid}`;
  const input = { startUrl: site.startUrl, runId, ...site.params } as Record<string, unknown>;
  const step = createCrawlFunnelStep({ claude, logger: quietLogger(site.name) });
  const context = createAgentContext({
    runId,
    workflowName: "funnel-crawl-regression",
    params: input,
  });

  try {
    const out = (await step.execute(input as never, context)) as {
      pages: ReadonlyArray<{ url: string; pageType: string; isTerminal: boolean }>;
      durationMs: number;
    };

    const offOriginUrls = out.pages
      .map((p) => p.url)
      .filter((u) => !isAllowedNavigation(u, site.startUrl));

    const hasTerminalOrSignup = out.pages.some(
      (p) =>
        p.isTerminal ||
        p.pageType === "checkout" ||
        p.pageType === "signup" ||
        p.pageType === "login",
    );

    const pat = site.expect.mustReachPathPattern
      ? new RegExp(site.expect.mustReachPathPattern, "i")
      : null;
    const reachedPathPattern = pat
      ? out.pages.some((p) => pat.test(pathOf(p.url)))
      : true;

    const shape = [
      ...new Set(out.pages.map((p) => `${p.pageType} ${pathOf(p.url)}`)),
    ].sort();

    return {
      ok: true,
      pageCount: out.pages.length,
      durationMs: out.durationMs,
      offOriginUrls,
      hasTerminalOrSignup,
      reachedPathPattern,
      shape,
    };
  } catch (err) {
    return {
      ok: false,
      pageCount: 0,
      durationMs: 0,
      offOriginUrls: [],
      hasTerminalOrSignup: false,
      reachedPathPattern: false,
      shape: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** A site assertion passes if a MAJORITY of runs satisfy it. */
function majority(runs: readonly boolean[]): boolean {
  const yes = runs.filter(Boolean).length;
  return yes * 2 > runs.length;
}

async function loadBaseline(site: string): Promise<readonly string[] | null> {
  try {
    const raw = await readFile(join(BASELINE_DIR, `${site}.json`), "utf8");
    return JSON.parse(raw) as string[];
  } catch {
    return null;
  }
}

async function saveBaseline(site: string, shape: readonly string[]): Promise<void> {
  await mkdir(BASELINE_DIR, { recursive: true });
  await writeFile(
    join(BASELINE_DIR, `${site}.json`),
    JSON.stringify(shape, null, 2) + "\n",
    "utf8",
  );
}

function evaluateSite(
  site: SiteSpec,
  runs: readonly RunResult[],
  baseline: readonly string[] | null,
): Omit<SiteReport, "site" | "runs"> {
  const failures: string[] = [];
  const e = site.expect;

  if (!majority(runs.map((r) => r.ok))) {
    failures.push("majority of runs errored");
  }
  if (!majority(runs.map((r) => r.pageCount >= e.minPages))) {
    failures.push(`minPages >= ${e.minPages} (got ${runs.map((r) => r.pageCount).join("/")})`);
  }
  if (e.sameOriginOnly && !majority(runs.map((r) => r.offOriginUrls.length === 0))) {
    const sample = runs.flatMap((r) => r.offOriginUrls).slice(0, 3);
    failures.push(`sameOriginOnly (off-origin e.g. ${sample.join(", ")})`);
  }
  if (e.reachesTerminalOrSignup && !majority(runs.map((r) => r.hasTerminalOrSignup))) {
    failures.push("reachesTerminalOrSignup");
  }
  if (e.mustReachPathPattern && !majority(runs.map((r) => r.reachedPathPattern))) {
    failures.push(`mustReachPathPattern /${e.mustReachPathPattern}/`);
  }
  if (!majority(runs.map((r) => r.durationMs <= e.maxDurationMs))) {
    failures.push(`maxDurationMs <= ${e.maxDurationMs} (got ${runs.map((r) => r.durationMs).join("/")})`);
  }

  // Manifest-shape diff: union of states across runs vs baseline (advisory).
  const observed = [...new Set(runs.flatMap((r) => r.shape))].sort();
  const baseSet = new Set(baseline ?? []);
  const obsSet = new Set(observed);
  const added = observed.filter((s) => !baseSet.has(s));
  const removed = (baseline ?? []).filter((s) => !obsSet.has(s));

  return { pass: failures.length === 0, failures, baselineDiff: { added, removed } };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const getArg = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const sitesArg = getArg("--sites")?.split(",").map((s) => s.trim());
  const runs = Math.max(1, Number(getArg("--runs") ?? "1"));
  const updateBaseline = args.includes("--update-baseline");

  const sites = selectSites(sitesArg);
  if (sites.length === 0) {
    console.error("No sites selected.");
    process.exit(2);
  }

  const claude = new ClaudeClient({ model: MODELS.funnelCrawl });

  console.log(
    `\nFunnel-crawl regression — ${sites.length} site(s), ${runs} run(s) each, model=${MODELS.funnelCrawl}\n`,
  );

  const reports: SiteReport[] = [];
  for (const site of sites) {
    process.stdout.write(`▶ ${site.name} (${site.startUrl}) `);
    const siteRuns: RunResult[] = [];
    for (let k = 0; k < runs; k++) {
      const r = await runOnce(site, claude, k);
      siteRuns.push(r);
      process.stdout.write(
        r.ok ? `[${r.pageCount}p/${Math.round(r.durationMs / 1000)}s] ` : "[ERR] ",
      );
    }
    process.stdout.write("\n");

    const baseline = await loadBaseline(site.name);
    const evald = evaluateSite(site, siteRuns, baseline);
    reports.push({ site: site.name, runs: siteRuns, ...evald });

    if (updateBaseline) {
      const shape = [...new Set(siteRuns.flatMap((r) => r.shape))].sort();
      await saveBaseline(site.name, shape);
    }
  }

  // ─── Report ───
  console.log("\n──────── RESULTS ────────");
  let anyFail = false;
  for (const r of reports) {
    const status = r.pass ? "PASS" : "FAIL";
    if (!r.pass) anyFail = true;
    console.log(`\n${status}  ${r.site}`);
    for (const f of r.failures) console.log(`   ✗ ${f}`);
    for (const run of r.runs) {
      if (run.error) console.log(`   · run errored: ${run.error}`);
    }
    if (r.baselineDiff.added.length || r.baselineDiff.removed.length) {
      console.log(`   ~ manifest diff vs baseline:`);
      for (const a of r.baselineDiff.added) console.log(`       + ${a}`);
      for (const d of r.baselineDiff.removed) console.log(`       - ${d}`);
    }
  }
  console.log(
    `\n${updateBaseline ? "Baselines updated. " : ""}${anyFail ? "REGRESSION DETECTED" : "All assertions passed"}\n`,
  );
  process.exit(anyFail && !updateBaseline ? 1 : 0);
}

main().catch((err) => {
  console.error("Harness crashed:", err);
  process.exit(2);
});
