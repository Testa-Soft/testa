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
import { evaluateSite, type SiteEvaluation } from "./regression/evaluate.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASELINE_DIR = join(HERE, "regression", "baseline");
// Stable, predictable path so an unattended/remote run can read the verdict
// back deterministically. Under storage/ (gitignored) — not committed.
const VERDICT_PATH = join(HERE, "..", "storage", "regression-verdict.json");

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

interface SiteReport extends SiteEvaluation {
  readonly site: string;
  readonly runs: readonly RunResult[];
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
    const pathname = new URL(url).pathname || "/";
    // Collapse Shopify's run-volatile checkout token (`/checkouts/cn/<token>/lt-lt`)
    // to a stable prefix so the shape tuple is comparable across runs.
    return pathname.replace(/\/checkouts\/[^/]+\/[^/]+.*$/i, "/checkouts/");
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
  let anyRegression = false;
  for (const r of reports) {
    if (!r.pass) anyRegression = true;
    // PASS = no new regression. FAIL = a non-quarantined check failed.
    const status = r.pass ? "PASS" : "FAIL";
    console.log(`\n${status}  ${r.site}`);
    for (const f of r.regressions) console.log(`   ✗ REGRESSION: ${f}`);
    for (const f of r.knownFails) console.log(`   ~ known-fail (quarantined): ${f}`);
    for (const f of r.fixed) console.log(`   ✓ FIXED — remove "${f}" from knownFailing`);
    for (const run of r.runs) {
      if (run.error) console.log(`   · run errored: ${run.error}`);
    }
    for (const a of r.baselineAdded) console.log(`   + new state (advisory): ${a}`);
  }

  // ─── Machine-readable verdict (for unattended / remote self-verification) ───
  const verdict = {
    generatedAt: new Date().toISOString(),
    model: MODELS.funnelCrawl,
    runsPerSite: runs,
    updateBaseline,
    // The single source of truth. Mirrors the process exit code.
    regression: anyRegression && !updateBaseline,
    sitesEvaluated: reports.length,
    sitesWithRegression: reports.filter((r) => !r.pass).map((r) => r.site),
    sites: reports.map((r) => ({
      site: r.site,
      pass: r.pass,
      pageCounts: r.runs.map((run) => run.pageCount),
      durationsMs: r.runs.map((run) => run.durationMs),
      regressions: r.regressions,
      knownFails: r.knownFails,
      fixed: r.fixed,
      baselineAdded: r.baselineAdded,
      errors: r.runs.map((run) => run.error).filter((e): e is string => Boolean(e)),
    })),
  };
  await mkdir(dirname(VERDICT_PATH), { recursive: true });
  await writeFile(VERDICT_PATH, JSON.stringify(verdict, null, 2) + "\n", "utf8");

  // ─── Definitive verdict line (grep-able; mirrors exit code) ───
  const regressed = anyRegression && !updateBaseline;
  console.log(`\n${updateBaseline ? "Baselines updated.\n" : ""}REGRESSION: ${regressed ? "YES" : "NO"}`);
  console.log(
    regressed
      ? `Gate FAILED — ${verdict.sitesWithRegression.join(", ")} regressed. Verdict: ${VERDICT_PATH}`
      : `Gate PASSED — no new regressions across ${reports.length} site(s). Verdict: ${VERDICT_PATH}`,
  );
  console.log("");
  process.exit(regressed ? 1 : 0);
}

main().catch((err) => {
  console.error("Harness crashed:", err);
  process.exit(2);
});
