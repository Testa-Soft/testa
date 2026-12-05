/**
 * Variation plan: who reaches which step, what each buyer ordered, who fires
 * the extra events. Everything is allocated up front (exact counts), so the
 * plan doubles as the expected aggregates the loader verifies against.
 */

import { type PlannedOrder, type UpsellPlan, planOrders, planUpsells } from './commerce.ts';
import { type Rand, hashSeed, seededRandom, shuffled } from './rng.ts';
import type { ExperimentSpec, ExtraEventSpec, VariationSpec } from './spec.ts';

export interface StepReach {
  readonly name: string;
  readonly count: number;
  /** Required step: visitors 0..count-1. Optional step: this set. */
  readonly members: ReadonlySet<number> | null;
}

export interface VariationPlan {
  readonly experiment: ExperimentSpec;
  readonly variation: VariationSpec;
  readonly rand: Rand;
  readonly steps: readonly StepReach[];
  /** Visitor index → initial order (buyers only). */
  readonly orders: ReadonlyMap<number, PlannedOrder>;
  /** Visitor index → upsell orders. */
  readonly upsells: ReadonlyMap<number, readonly PlannedOrder[]>;
  /** Extra event name → visitors who fire it. */
  readonly extras: readonly { readonly spec: ExtraEventSpec; readonly who: ReadonlySet<number> }[];
  readonly expected: Expected;
}

/** Expected aggregates for one variation (what verify compares against). */
export interface Expected {
  readonly experiment: number;
  readonly variation: number;
  readonly visitors: number;
  /** Step name → visitors reaching it. */
  readonly steps: Readonly<Record<string, number>>;
  readonly orders: number;
  readonly revenue: number;
  readonly upsell_buyers: number;
  readonly upsell_orders: number;
  readonly upsell_revenue: number;
  readonly extras: Readonly<Record<string, number>>;
}

export const reaches = (step: StepReach, visitor: number): boolean =>
  step.members ? step.members.has(visitor) : visitor < step.count;

function stepReach(rand: Rand, exp: ExperimentSpec, v: VariationSpec): StepReach[] {
  let base = v.visitors;
  return exp.steps.map((s, i) => {
    const rate = v.rates[s.name] ?? (i === 0 ? 1 : 0);
    const count = Math.round(v.visitors * rate);
    if (!s.optional) {
      base = Math.min(base, count);
      return { name: s.name, count: Math.min(count, base), members: null };
    }
    const pool = Array.from({ length: base }, (_, j) => j);
    const members = new Set(shuffled(rand, pool).slice(0, Math.min(count, base)));
    return { name: s.name, count: members.size, members };
  });
}

const sumCents = (orders: Iterable<PlannedOrder>): number => {
  let cents = 0;
  for (const o of orders) cents += Math.round(o.value * 100);
  return cents;
};

export function planVariation(seed: number, exp: ExperimentSpec, v: VariationSpec): VariationPlan {
  const rand = seededRandom(hashSeed(seed, exp.identifier, v.identifier));
  const steps = stepReach(rand, exp, v);
  const purchaseIdx = exp.steps.findIndex((s) => s.event === 'purchase');
  const purchaseStep = purchaseIdx >= 0 ? steps[purchaseIdx] : undefined;
  const buyers = purchaseStep
    ? Array.from({ length: v.visitors }, (_, i) => i).filter((i) => reaches(purchaseStep, i))
    : [];
  const planned = planOrders(rand, buyers.length, v.items ?? exp.items, v.aov, 'order');
  const orders = new Map(buyers.map((visitor, i) => [visitor, planned[i] as PlannedOrder]));
  const byOrdinal: UpsellPlan = planUpsells(rand, buyers.length, v.upsell);
  const upsells = new Map(
    [...byOrdinal].map(([ordinal, list]) => [buyers[ordinal] as number, list] as const),
  );
  const extras = (v.events ?? []).map((spec) => {
    const pop = spec.of === 'purchasers' ? buyers : Array.from({ length: v.visitors }, (_, i) => i);
    const n = Math.round(pop.length * spec.rate);
    return { spec, who: new Set(shuffled(rand, pop).slice(0, n)) };
  });
  const allUpsells = [...upsells.values()].flat();
  const expected: Expected = {
    experiment: exp.identifier,
    variation: v.identifier,
    visitors: v.visitors,
    steps: Object.fromEntries(steps.map((s) => [s.name, s.count])),
    orders: orders.size,
    revenue: sumCents(orders.values()) / 100,
    upsell_buyers: upsells.size,
    upsell_orders: allUpsells.length,
    upsell_revenue: sumCents(allUpsells) / 100,
    extras: Object.fromEntries(extras.map((e) => [e.spec.name, e.who.size])),
  };
  return { experiment: exp, variation: v, rand, steps, orders, upsells, extras, expected };
}
