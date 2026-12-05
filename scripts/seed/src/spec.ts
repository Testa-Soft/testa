/**
 * Seed spec: what to simulate, project-agnostic. A spec names the platform IDs
 * (project id, experiment `identifier`, variation identifiers; control = 0)
 * and the aggregate targets per variation. The simulator emits raw events
 * whose aggregates hit those targets exactly (counts are allocated, not drawn).
 *
 * Funnel model: an experiment has ordered `steps`. Each step can fire a
 * `page_view` (when it has a `url`) and/or one event (`event`). A variation
 * gives each step a `rate` = share of its visitors that reach the step.
 * Required steps are nested (reaching step k implies reaching every earlier
 * required step), so their rates must not increase. An `optional` step is a
 * subset of the previous required step and does not gate later steps (e.g. a
 * quiz a PDP visitor can skip on the way to checkout).
 */

import type { GoalSpec } from './crobot.ts';

export type Rate = number;

export interface ItemSpec {
  readonly item_id: string;
  readonly item_name?: string;
  readonly product_id?: string;
  readonly item_category?: string;
  readonly item_variant?: string;
  /** Unit price in the spec currency. */
  readonly price: number;
  /** Relative weight in the mix (normalised). */
  readonly share: number;
}

export interface StepSpec {
  readonly name: string;
  /** Path or absolute URL; a `page_view` fires when set. */
  readonly url?: string;
  /** Event fired at this step (`begin_checkout`, `generate_lead`, `purchase`, custom…). */
  readonly event?: string;
  readonly page_type?: string;
  readonly optional?: boolean;
  readonly props?: Readonly<Record<string, string>>;
}

export interface UpsellSpec {
  /** Share of initial buyers who buy at least one upsell. */
  readonly rate: Rate;
  /** Mean upsell order value. Defaults to the item mix's mean price. */
  readonly aov?: number;
  /** Mean upsell orders per upsell buyer (≥ 1). Default 1. */
  readonly orders_per_buyer?: number;
  readonly items?: readonly ItemSpec[];
  /** Upsell offer page; a `page_view` fires before each upsell order when set. */
  readonly url?: string;
}

export interface ExtraEventSpec {
  readonly name: string;
  readonly rate: Rate;
  /** Population the rate applies to. Default `visitors`. */
  readonly of?: 'visitors' | 'purchasers';
  /** Fire this many days after the visit, uniform in [min, max]. Default same visit. */
  readonly delay_days?: readonly [number, number];
  readonly props?: Readonly<Record<string, string>>;
}

export interface VariationSpec {
  /** Platform variation id (crobot `variations.identifier`; control = 0). */
  readonly identifier: number;
  readonly name?: string;
  readonly visitors: number;
  /** Step name → share of visitors reaching it. The first step defaults to 1. */
  readonly rates: Readonly<Record<string, Rate>>;
  /** Mean initial order value. With items, orders are scaled to hit it. */
  readonly aov?: number;
  /** Overrides the experiment item mix (e.g. a plan-mix shift). */
  readonly items?: readonly ItemSpec[];
  readonly upsell?: UpsellSpec;
  readonly events?: readonly ExtraEventSpec[];
}

export interface ChannelSpec {
  readonly channel: string;
  readonly utm_source?: string;
  readonly utm_medium?: string;
  readonly utm_campaign?: string;
  readonly referrer_domain?: string;
  readonly click_id_type?: string;
  readonly share: number;
}

export interface TrafficSpec {
  readonly channels?: readonly ChannelSpec[];
  /** device_type → share. */
  readonly devices?: Readonly<Record<string, number>>;
  readonly countries?: readonly {
    readonly country: string;
    readonly region?: string;
    readonly city?: string;
    readonly share: number;
  }[];
}

export interface ExperimentSpec {
  /** crobot `experiments.id`; carried into the report only. */
  readonly experiment_id?: number;
  /** Platform experiment id (crobot `experiments.identifier`). Filled by staging.ts from `key`. */
  readonly identifier: number;
  /** staging.ts: stable key of the crobot experiment it creates/updates. */
  readonly key?: string;
  /** staging.ts: the crobot experiment's goals (preset, custom, page_view, click). */
  readonly goals?: readonly GoalSpec[];
  readonly name?: string;
  /** Inclusive UTC dates, `YYYY-MM-DD`. */
  readonly start: string;
  readonly end: string;
  readonly steps: readonly StepSpec[];
  readonly items?: readonly ItemSpec[];
  readonly traffic?: TrafficSpec;
  readonly variations: readonly VariationSpec[];
}

export interface SeedSpec {
  /** crobot `projects.id` (integer). */
  readonly project_id: number;
  /** Site origin for page URLs, e.g. `https://shop.example`. */
  readonly origin: string;
  readonly seed?: number;
  readonly currency?: string;
  readonly tracker_version?: string;
  readonly traffic?: TrafficSpec;
  readonly experiments: readonly ExperimentSpec[];
}

export class SpecError extends Error {}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EPS = 1e-9;

function fail(path: string, msg: string): never {
  throw new SpecError(`${path}: ${msg}`);
}

const isPosInt = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0;
const isRate = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;

function checkItems(items: readonly ItemSpec[] | undefined, path: string): void {
  if (items === undefined) return;
  if (!Array.isArray(items) || items.length === 0) fail(path, 'must be a non-empty array');
  items.forEach((it, i) => {
    if (typeof it.item_id !== 'string' || it.item_id === '') fail(`${path}[${i}]`, 'item_id');
    if (!(it.price >= 0)) fail(`${path}[${i}]`, 'price must be ≥ 0');
    if (!(it.share > 0)) fail(`${path}[${i}]`, 'share must be > 0');
  });
}

function checkVariation(v: VariationSpec, exp: ExperimentSpec, path: string): void {
  if (!Number.isInteger(v.identifier) || v.identifier < 0) fail(path, 'identifier must be ≥ 0');
  if (!isPosInt(v.visitors)) fail(path, 'visitors must be a positive integer');
  if (typeof v.rates !== 'object' || v.rates === null) fail(path, 'rates is required');
  for (const name of Object.keys(v.rates)) {
    if (!exp.steps.some((s) => s.name === name)) fail(`${path}.rates.${name}`, 'unknown step');
  }
  let prev = 1;
  exp.steps.forEach((step, i) => {
    const rate = v.rates[step.name] ?? (i === 0 ? 1 : undefined);
    if (!isRate(rate)) fail(`${path}.rates.${step.name}`, 'missing or not in [0, 1]');
    if (step.optional) {
      if (rate > prev + EPS) fail(`${path}.rates.${step.name}`, `exceeds previous step (${prev})`);
      return;
    }
    if (rate > prev + EPS) {
      fail(`${path}.rates.${step.name}`, `required steps must not increase (${rate} > ${prev})`);
    }
    prev = rate;
  });
  if (v.aov !== undefined && !(v.aov > 0)) fail(path, 'aov must be > 0');
  checkItems(v.items, `${path}.items`);
  if (v.upsell) {
    if (!isRate(v.upsell.rate)) fail(`${path}.upsell.rate`, 'not in [0, 1]');
    if ((v.upsell.orders_per_buyer ?? 1) < 1) fail(`${path}.upsell`, 'orders_per_buyer ≥ 1');
    checkItems(v.upsell.items, `${path}.upsell.items`);
  }
  for (const [i, e] of (v.events ?? []).entries()) {
    if (!e.name) fail(`${path}.events[${i}]`, 'name');
    if (!isRate(e.rate)) fail(`${path}.events[${i}].rate`, 'not in [0, 1]');
  }
}

function checkExperiment(exp: ExperimentSpec, path: string): void {
  if (!isPosInt(exp.identifier)) fail(path, 'identifier must be a positive integer');
  if (!DATE_RE.test(exp.start) || !DATE_RE.test(exp.end)) fail(path, 'start/end YYYY-MM-DD');
  if (exp.end < exp.start) fail(path, 'end before start');
  if (!Array.isArray(exp.steps) || exp.steps.length === 0) fail(path, 'steps required');
  const names = new Set<string>();
  exp.steps.forEach((s, i) => {
    if (!s.name) fail(`${path}.steps[${i}]`, 'name');
    if (names.has(s.name)) fail(`${path}.steps[${i}]`, `duplicate name ${s.name}`);
    names.add(s.name);
    if (!s.url && !s.event) fail(`${path}.steps[${i}]`, 'needs url and/or event');
  });
  if (exp.steps[0]?.optional) fail(`${path}.steps[0]`, 'the entry step cannot be optional');
  if (exp.steps.filter((s) => s.event === 'purchase').length > 1) {
    fail(path, 'at most one purchase step');
  }
  checkItems(exp.items, `${path}.items`);
  if (!Array.isArray(exp.variations) || exp.variations.length < 2) fail(path, '≥ 2 variations');
  const ids = new Set<number>();
  exp.variations.forEach((v, i) => {
    if (ids.has(v.identifier)) fail(`${path}.variations[${i}]`, 'duplicate identifier');
    ids.add(v.identifier);
    checkVariation(v, exp, `${path}.variations[${i}]`);
  });
}

/** Validate an untrusted spec (fail fast with a path-qualified message). */
export function validateSpec(raw: unknown): SeedSpec {
  if (typeof raw !== 'object' || raw === null) fail('spec', 'must be an object');
  const spec = raw as SeedSpec;
  if (!isPosInt(spec.project_id)) fail('project_id', 'positive integer');
  if (typeof spec.origin !== 'string' || !/^https?:\/\/[^/]+$/.test(spec.origin)) {
    fail('origin', 'like https://shop.example (no trailing slash)');
  }
  if (spec.currency !== undefined && !/^[A-Z]{3}$/.test(spec.currency)) fail('currency', 'ISO');
  if (!Array.isArray(spec.experiments) || spec.experiments.length === 0) {
    fail('experiments', 'non-empty array');
  }
  const seen = new Set<number>();
  spec.experiments.forEach((e, i) => {
    checkExperiment(e, `experiments[${i}]`);
    if (seen.has(e.identifier)) fail(`experiments[${i}]`, 'duplicate identifier');
    seen.add(e.identifier);
  });
  return spec;
}
