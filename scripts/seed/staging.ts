/**
 * Seed a staging experiment end to end: crobot experiment → events through the
 * staging collector → modeler run → results in crobot / the admin.
 *
 *   pnpm seed:staging manifest <spec.json>
 *       Prints one `php artisan testa:seed-experiment upsert …` per experiment.
 *       Run each on the crobot staging site (Forge → Commands, or the Forge MCP)
 *       and save the output (the `SEED_RESULT {…}` lines) to a file.
 *   pnpm seed:staging load <spec.json> --resolved <crobot-output.txt>
 *       Fills each experiment's identifier from crobot's answer, deletes the
 *       experiment's earlier events (seeded experiments are the seeder's), sends the
 *       events to the staging collector's /_ingest, waits for ClickHouse and
 *       verifies every aggregate, then prints the `refresh` command per
 *       experiment (run it on crobot staging like the upsert).
 *       --direct inserts straight into staging ClickHouse instead (bulk or
 *       historical loads the collector pipeline would take hours for).
 *
 * Secrets come from the environment or ~/.config/testa-staging/secrets.env
 * (INGEST_SHARED_SECRET, CLICKHOUSE_PASSWORD). ClickHouse is reached through
 * `fly proxy` to testa-staging-clickhouse unless CLICKHOUSE_URL is set.
 * Production collectors are refused. See scripts/seed/README.md.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  type RawExperiment,
  manifestFor,
  parseSeedResults,
  refreshCommand,
  upsertCommand,
} from './src/crobot.ts';
import { assertNotProduction } from './src/sink.ts';

const COLLECTOR = process.env.STAGING_COLLECTOR_URL ?? 'https://testa-collector-staging.fly.dev';
const CH_APP = 'testa-staging-clickhouse';
const CH_PORT = 18123;
const SECRETS = join(homedir(), '.config/testa-staging/secrets.env');

interface RawSpec {
  readonly project_id?: unknown;
  readonly experiments?: readonly RawExperiment[];
}

const log = (msg: string): void => {
  process.stderr.write(`${msg}\n`);
};

function readSpec(path: string): RawSpec {
  const spec = JSON.parse(readFileSync(path, 'utf8')) as RawSpec;
  if (!Number.isInteger(spec.project_id)) throw new Error('spec.project_id: required integer');
  if (!Array.isArray(spec.experiments) || spec.experiments.length === 0) {
    throw new Error('spec.experiments: non-empty array');
  }
  return spec;
}

/** KEY=VALUE lines of the secrets file, for variables not already set. */
function loadSecrets(): NodeJS.ProcessEnv {
  if (!existsSync(SECRETS)) return process.env;
  const fromFile = Object.fromEntries(
    readFileSync(SECRETS, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#') && l.includes('='))
      .map((l) => {
        const i = l.indexOf('=');
        return [
          l.slice(0, i).replace(/^export\s+/, ''),
          l.slice(i + 1).replace(/^['"]|['"]$/g, ''),
        ];
      }),
  );
  return { ...fromFile, ...process.env };
}

function manifest(specPath: string): void {
  const spec = readSpec(specPath);
  for (const [i, exp] of (spec.experiments ?? []).entries()) {
    const m = manifestFor(exp, `experiments[${i}]`);
    log(`# ${m.key}: ${m.title} (${m.variations.length} variations, ${m.goals.length} goals)`);
    process.stdout.write(`${upsertCommand(spec.project_id as number, m)}\n`);
  }
}

/** The spec with every experiment's identifier filled in from crobot's SEED_RESULT lines. */
function resolveSpec(spec: RawSpec, output: string): RawSpec {
  const results = parseSeedResults(output);
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) throw new Error(`crobot reported errors: ${JSON.stringify(failed)}`);
  const experiments = (spec.experiments ?? []).map((exp, i) => {
    const hit = results.find((r) => r.action === 'upsert' && r.key === exp.key);
    if (!hit?.identifier) throw new Error(`experiments[${i}] (${String(exp.key)}): no SEED_RESULT`);
    if (hit.project_id !== spec.project_id) {
      throw new Error(
        `${String(exp.key)}: crobot project ${hit.project_id} ≠ spec ${spec.project_id}`,
      );
    }
    return { ...exp, identifier: hit.identifier, experiment_id: hit.experiment_id };
  });
  return { ...spec, experiments };
}

async function openTunnel(env: NodeJS.ProcessEnv): Promise<ChildProcess | null> {
  if (env.CLICKHOUSE_URL) return null;
  const proc = spawn('fly', ['proxy', `${CH_PORT}:8123`, '-a', CH_APP], { stdio: 'ignore' });
  for (let i = 0; i < 40; i += 1) {
    const up = await fetch(`http://localhost:${CH_PORT}/ping`).then(
      (r) => r.ok,
      () => false,
    );
    if (up) return proc;
    await new Promise((r) => setTimeout(r, 500));
  }
  proc.kill();
  throw new Error(`fly proxy to ${CH_APP} did not come up on :${CH_PORT}`);
}

function runSeeder(specPath: string, env: NodeJS.ProcessEnv, direct: boolean): Promise<number> {
  const target = direct ? [] : ['--ingest', COLLECTOR];
  const args = [join(import.meta.dir, 'run.ts'), specPath, ...target, '--yes', '--replace'];
  const child = spawn('bun', args, { env, stdio: 'inherit' });
  return new Promise((done) => child.on('exit', (code) => done(code ?? 1)));
}

async function load(specPath: string, resolvedPath: string, direct: boolean): Promise<void> {
  assertNotProduction(COLLECTOR);
  const spec = resolveSpec(readSpec(specPath), readFileSync(resolvedPath, 'utf8'));
  const file = join(mkdtempSync(join(tmpdir(), 'testa-seed-')), 'spec.resolved.json');
  writeFileSync(file, JSON.stringify(spec, null, 2));
  log(`resolved spec: ${file}`);

  const secrets = loadSecrets();
  if (direct) log('direct: inserting into ClickHouse, bypassing the collector pipeline');
  else if (!secrets.INGEST_SHARED_SECRET)
    throw new Error(`INGEST_SHARED_SECRET missing (${SECRETS})`);
  const tunnel = await openTunnel(secrets);
  const env: NodeJS.ProcessEnv = {
    ...secrets,
    CLICKHOUSE_URL: secrets.CLICKHOUSE_URL ?? `http://localhost:${CH_PORT}`,
    CLICKHOUSE_USER: secrets.CLICKHOUSE_USER ?? 'testa',
    CLICKHOUSE_DATABASE: secrets.CLICKHOUSE_DATABASE ?? 'testa',
  };
  try {
    const code = await runSeeder(file, env, direct);
    if (code !== 0) throw new Error(`seeding failed (exit ${code})`);
  } finally {
    tunnel?.kill();
  }

  log('\nnext: on crobot staging, run (forces a modeler run and pulls the results):');
  for (const exp of spec.experiments ?? []) {
    process.stdout.write(
      `${refreshCommand(Number((exp as { experiment_id?: number }).experiment_id))}\n`,
    );
  }
}

async function main(): Promise<void> {
  const [command, specArg, ...rest] = process.argv.slice(2);
  if (!specArg || (command !== 'manifest' && command !== 'load')) {
    throw new Error('usage: staging.ts manifest <spec> | load <spec> --resolved <file>');
  }
  const specPath = resolve(specArg);
  if (command === 'manifest') return manifest(specPath);
  const resolvedIdx = rest.indexOf('--resolved');
  const resolvedPath = resolvedIdx >= 0 ? rest[resolvedIdx + 1] : undefined;
  if (!resolvedPath) throw new Error('load needs --resolved <file with crobot output>');
  await load(specPath, resolve(resolvedPath), rest.includes('--direct'));
}

main().catch((err: unknown) => {
  log(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
