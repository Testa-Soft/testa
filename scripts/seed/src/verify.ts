/**
 * Compare what landed in ClickHouse with the plan's expected aggregates, per
 * variation: visitors, every step, orders/revenue, upsells, extra events.
 */

import { type ChConfig, queryRows } from './clickhouse.ts';
import type { Expected } from './plan.ts';
import type { ExperimentSpec } from './spec.ts';

interface AggRow {
  readonly var: number;
  readonly event_name: string;
  readonly purchase_type: string;
  readonly path: string;
  readonly visitors: string;
  readonly events: string;
  readonly value: number;
}

export interface Mismatch {
  readonly experiment: number;
  readonly variation: number;
  readonly metric: string;
  readonly expected: number;
  readonly actual: number;
}

const pathOf = (url: string): string => {
  try {
    return new URL(url, 'https://x.invalid').pathname;
  } catch {
    return url;
  }
};

async function aggregates(cfg: ChConfig, projectId: number, expId: number): Promise<AggRow[]> {
  const e = Math.trunc(expId);
  return queryRows<AggRow>(
    cfg,
    `SELECT exp_var_ids[indexOf(exp_ids, ${e})] AS var, event_name, purchase_type,
            if(event_name = 'page_view', path(url), '') AS path, uniqExact(visitor_id) AS visitors, count() AS events,
            toFloat64(sum(value_native)) AS value
     FROM events
     WHERE project_id = ${Math.trunc(projectId)} AND has(exp_ids, ${e})
     GROUP BY var, event_name, purchase_type, path`,
  );
}

/** Rows are unique per (event, purchase_type) outside page_view, per path for page_view. */
const pick = (rows: readonly AggRow[], f: (r: AggRow) => boolean) => rows.filter(f);
const sumOf = (rows: readonly AggRow[], k: 'visitors' | 'events'): number =>
  rows.reduce((s, r) => s + Number(r[k]), 0);
const sumValue = (rows: readonly AggRow[]): number =>
  Math.round(rows.reduce((s, r) => s + r.value, 0) * 100) / 100;

function actuals(exp: ExperimentSpec, rows: readonly AggRow[]): Record<string, number> {
  const ev = (name: string, pt = '') =>
    pick(rows, (r) => r.event_name === name && (pt === '' || r.purchase_type === pt));
  const out: Record<string, number> = {
    visitors: sumOf(ev('experiment_view'), 'visitors'),
    orders: sumOf(ev('purchase', 'initial'), 'events'),
    revenue: sumValue(ev('purchase', 'initial')),
    upsell_orders: sumOf(ev('purchase', 'upsell'), 'events'),
    upsell_revenue: sumValue(ev('purchase', 'upsell')),
  };
  for (const v of exp.variations.flatMap((x) => x.events ?? [])) {
    out[`extra:${v.name}`] = sumOf(ev(v.name), 'visitors');
  }
  for (const s of exp.steps) {
    const matching = s.event
      ? ev(s.event, s.event === 'purchase' ? 'initial' : '')
      : pick(rows, (r) => r.event_name === 'page_view' && r.path === pathOf(s.url ?? ''));
    out[`step:${s.name}`] = Math.max(0, ...matching.map((r) => Number(r.visitors)));
  }
  return out;
}

function expectedFlat(x: Expected): Record<string, number> {
  return {
    visitors: x.visitors,
    orders: x.orders,
    revenue: x.revenue,
    upsell_orders: x.upsell_orders,
    upsell_revenue: x.upsell_revenue,
    ...Object.fromEntries(Object.entries(x.steps).map(([k, v]) => [`step:${k}`, v])),
    ...Object.fromEntries(Object.entries(x.extras).map(([k, v]) => [`extra:${k}`, v])),
  };
}

export async function verifyExperiment(
  cfg: ChConfig,
  projectId: number,
  exp: ExperimentSpec,
  expected: readonly Expected[],
): Promise<Mismatch[]> {
  const rows = await aggregates(cfg, projectId, exp.identifier);
  return expected.flatMap((x) => {
    const got = actuals(
      exp,
      rows.filter((r) => Number(r.var) === x.variation),
    );
    return Object.entries(expectedFlat(x))
      .filter(([k, want]) => Math.abs((got[k] ?? 0) - want) > 0.011)
      .map(([metric, want]) => ({
        experiment: x.experiment,
        variation: x.variation,
        metric,
        expected: want,
        actual: got[metric] ?? 0,
      }));
  });
}
