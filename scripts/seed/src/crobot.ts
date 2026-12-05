/**
 * The crobot half of a staging seed: the manifest `php artisan
 * testa:seed-experiment upsert` takes (crobot `SeedManifest`), and parsing the
 * `SEED_RESULT {json}` lines it prints back into experiment identifiers.
 *
 * In a staging spec, each experiment names a `key` (stable, [a-z0-9-]) and its
 * crobot `goals`; `identifier` is left out and filled from crobot's answer.
 */

export interface GoalSpec {
  /** Preset (`purchase`, `begin_checkout`, …) or `custom` / `page_view` / `click`. */
  readonly type: string;
  readonly rank: 'primary' | 'secondary' | 'guardrail';
  /** Event name (custom), path (page_view) or selector (click). */
  readonly action?: string;
  readonly match_type?: string;
  readonly title?: string;
  readonly count_mode?: 'unique' | 'every';
}

export interface CrobotManifest {
  readonly key: string;
  readonly title: string;
  readonly start: string;
  readonly variations: readonly { identifier: number; name?: string; traffic: number }[];
  readonly goals: readonly GoalSpec[];
}

export interface SeedResult {
  readonly ok: boolean;
  readonly action: string;
  readonly key?: string;
  readonly project_id?: number;
  readonly experiment_id?: number;
  readonly identifier?: number;
  readonly error?: string;
}

/** Raw (pre-validation) experiment as written in a staging spec. */
export interface RawExperiment {
  readonly key?: unknown;
  readonly name?: unknown;
  readonly start?: unknown;
  readonly goals?: unknown;
  readonly identifier?: unknown;
  readonly variations?: readonly { identifier?: unknown; name?: unknown; visitors?: unknown }[];
}

const KEY_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;

/** Integer traffic shares from planned visitors, summing to 100. */
export function trafficShares(visitors: readonly number[]): number[] {
  const total = visitors.reduce((a, b) => a + b, 0);
  if (total <= 0) return visitors.map(() => 0);
  // Largest remainder: floor every share, give the leftover points to the biggest fractions.
  const raw = visitors.map((v) => (v * 100) / total);
  const left = 100 - raw.reduce((s, r) => s + Math.floor(r), 0);
  const bumped = new Set(
    raw
      .map((r, i) => ({ frac: r - Math.floor(r), i }))
      .sort((a, b) => b.frac - a.frac)
      .slice(0, left)
      .map((x) => x.i),
  );
  return raw.map((r, i) => Math.floor(r) + (bumped.has(i) ? 1 : 0));
}

export function manifestFor(exp: RawExperiment, path: string): CrobotManifest {
  if (typeof exp.key !== 'string' || !KEY_RE.test(exp.key)) {
    throw new Error(`${path}.key: required, [a-z0-9-], ≤ 60 chars`);
  }
  if (typeof exp.start !== 'string') throw new Error(`${path}.start: required`);
  const variations = exp.variations ?? [];
  const shares = trafficShares(variations.map((v) => Number(v.visitors ?? 0)));
  return {
    key: exp.key,
    title: typeof exp.name === 'string' && exp.name !== '' ? exp.name : `Seeded ${exp.key}`,
    start: exp.start,
    variations: variations.map((v, i) => ({
      identifier: Number(v.identifier),
      ...(typeof v.name === 'string' ? { name: v.name } : {}),
      traffic: shares[i] ?? 0,
    })),
    goals: Array.isArray(exp.goals) ? (exp.goals as GoalSpec[]) : [],
  };
}

export const encodeManifest = (m: CrobotManifest): string =>
  Buffer.from(JSON.stringify(m), 'utf8').toString('base64');

export function upsertCommand(projectId: number, m: CrobotManifest): string {
  return `php artisan testa:seed-experiment upsert --project=${Math.trunc(projectId)} --manifest=${encodeManifest(m)}`;
}

export const refreshCommand = (experimentId: number): string =>
  `php artisan testa:seed-experiment refresh --experiment=${Math.trunc(experimentId)} --wait=30`;

/** Every `SEED_RESULT {json}` line in crobot command output. */
export function parseSeedResults(output: string): SeedResult[] {
  return output
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('SEED_RESULT '))
    .map((l) => JSON.parse(l.slice('SEED_RESULT '.length)) as SeedResult);
}
