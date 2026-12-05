/**
 * Seed raw v2 analytics events into ClickHouse from a metric spec.
 *
 *   bun scripts/seed/run.ts <spec.json> [--dry-run] [--out <dir>] [--replace] [--verify-only]
 *                           [--ingest <collector-url>] [--yes]
 *
 * The spec names platform ids (project id, experiment identifier, variation
 * identifiers) and per-variation targets (visitors, step rates, AOV, item mix,
 * upsells, extra events); see src/spec.ts and examples/. Counts are allocated
 * exactly, so the seeded aggregates equal the plan (checked after insert).
 *
 * Target: CLICKHOUSE_URL / CLICKHOUSE_USER / CLICKHOUSE_PASSWORD / CLICKHOUSE_DATABASE
 * (collector names). A non-localhost target needs --yes. --replace first deletes
 * the spec's experiments from events, event_items and exposures.
 * --dry-run prints the plan only; --out writes JSONEachRow files instead.
 * --ingest sends the events through the collector's `/_ingest` (needs
 * INGEST_SHARED_SECRET) instead of inserting them; ClickHouse is then only read
 * (wait + verify) and written by --replace. Production collectors are refused.
 * For staging end to end (crobot experiment + events + results), use staging.ts.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EnrichedEvent } from '@testa-platform/shared-types';
import { itemRowsFromEvent, rowFromEvent } from '../../apps/collector/src/db/row-mapper.ts';
import { type ChConfig, chConfigFromEnv, deleteExperiments, isLocal } from './src/clickhouse.ts';
import { variationEvents } from './src/journey.ts';
import { type Expected, planVariation } from './src/plan.ts';
import { MAX_IN_FLIGHT, type Sink, clickhouseSink, ingestSink, waitForRows } from './src/sink.ts';
import { type SeedSpec, validateSpec } from './src/spec.ts';
import { type Mismatch, verifyExperiment } from './src/verify.ts';

interface Args {
  readonly specPath: string;
  readonly dryRun: boolean;
  readonly out: string | null;
  readonly replace: boolean;
  readonly verifyOnly: boolean;
  readonly ingest: string | null;
  readonly yes: boolean;
}

function parseArgs(argv: readonly string[]): Args {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const flagValue = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    return i >= 0 ? (argv[i + 1] ?? null) : null;
  };
  const specPath = argv.find(
    (a, i) => !a.startsWith('--') && argv[i - 1] !== '--out' && argv[i - 1] !== '--ingest',
  );
  if (!specPath) throw new Error('usage: bun scripts/seed/run.ts <spec.json> [flags]');
  return {
    specPath,
    dryRun: flags.has('--dry-run'),
    out: flagValue('--out'),
    replace: flags.has('--replace'),
    verifyOnly: flags.has('--verify-only'),
    ingest: flagValue('--ingest'),
    yes: flags.has('--yes'),
  };
}

const log = (msg: string): void => {
  process.stderr.write(`${msg}\n`);
};

function appendRows(dir: string, tag: number, batch: readonly EnrichedEvent[]): void {
  const lines = (rows: readonly object[]): string =>
    `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
  writeFileSync(join(dir, `events-${tag}.jsonl`), lines(batch.map(rowFromEvent)), { flag: 'a' });
  writeFileSync(join(dir, `items-${tag}.jsonl`), lines(batch.flatMap(itemRowsFromEvent)), {
    flag: 'a',
  });
}

async function seedExperiment(
  spec: SeedSpec,
  expIdx: number,
  args: Args,
  sink: Sink,
): Promise<{ expected: Expected[]; events: number }> {
  const exp = spec.experiments[expIdx];
  if (!exp) return { expected: [], events: 0 };
  const seed = spec.seed ?? 1;
  const expected: Expected[] = [];
  let total = 0;
  if (args.out && !args.dryRun) {
    writeFileSync(join(args.out, `events-${exp.identifier}.jsonl`), '');
    writeFileSync(join(args.out, `items-${exp.identifier}.jsonl`), '');
  }
  for (const variation of exp.variations) {
    const plan = planVariation(seed, exp, variation);
    expected.push(plan.expected);
    if (args.dryRun || args.verifyOnly) continue;
    let events = 0;
    for (const batch of variationEvents(spec, plan)) {
      events += batch.length;
      if (args.out) appendRows(args.out, exp.identifier, batch);
      else await sink(batch);
    }
    total += events;
    log(
      `  ${exp.identifier}/${variation.identifier}: ${variation.visitors} visitors, ${events} events`,
    );
  }
  return { expected, events: total };
}

/** One sink per experiment: ingest backpressure counts that experiment's rows. */
function sinkFor(args: Args, cfg: ChConfig, projectId: number, experimentId: number): Sink {
  if (!args.ingest) return clickhouseSink(cfg);
  const secret = process.env.INGEST_SHARED_SECRET;
  if (!secret) throw new Error('--ingest needs INGEST_SHARED_SECRET');
  return ingestSink(args.ingest.replace(/\/$/, ''), secret, (sent) =>
    waitForRows(cfg, projectId, experimentId, sent - MAX_IN_FLIGHT, 600_000),
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const spec = validateSpec(JSON.parse(readFileSync(args.specPath, 'utf8')));
  const cfg = chConfigFromEnv();
  const writes = !args.dryRun && !args.out;
  if (writes) {
    log(`target: ${cfg.url} db=${cfg.database} project=${spec.project_id}`);
    if (args.ingest) log(`ingest: ${args.ingest}`);
    if ((!isLocal(cfg) || args.ingest) && !args.yes) {
      throw new Error('non-local target: re-run with --yes');
    }
  }
  if (args.out) mkdirSync(args.out, { recursive: true });
  const ids = spec.experiments.map((e) => e.identifier);
  if (writes && args.replace && !args.verifyOnly) {
    log(`deleting earlier rows for experiments ${ids.join(', ')}`);
    await deleteExperiments(cfg, spec.project_id, ids);
  }
  const report: { experiment_id?: number; identifier: number; expected: Expected[] }[] = [];
  const mismatches: Mismatch[] = [];
  for (const [i, exp] of spec.experiments.entries()) {
    log(`experiment ${exp.identifier}${exp.name ? ` (${exp.name})` : ''}`);
    const sink = sinkFor(args, cfg, spec.project_id, exp.identifier);
    const { expected, events } = await seedExperiment(spec, i, args, sink);
    if (writes && args.ingest && !args.verifyOnly) {
      log(`  waiting for ${events} events to reach ClickHouse…`);
      await waitForRows(cfg, spec.project_id, exp.identifier, events);
    }
    report.push({
      ...(exp.experiment_id !== undefined ? { experiment_id: exp.experiment_id } : {}),
      identifier: exp.identifier,
      expected,
    });
    if (writes) mismatches.push(...(await verifyExperiment(cfg, spec.project_id, exp, expected)));
  }
  process.stdout.write(
    `${JSON.stringify({ project_id: spec.project_id, experiments: report }, null, 2)}\n`,
  );
  if (mismatches.length > 0) {
    log(`VERIFY FAILED (${mismatches.length}):`);
    for (const m of mismatches.slice(0, 50)) {
      log(`  ${m.experiment}/${m.variation} ${m.metric}: expected ${m.expected}, got ${m.actual}`);
    }
    process.exitCode = 1;
  } else if (writes) {
    log('verify: all aggregates match the plan');
  }
}

main().catch((err: unknown) => {
  log(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
