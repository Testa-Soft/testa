import { describe, expect, test } from 'bun:test';
import type { EnrichedEvent } from '@testa-platform/shared-types';
import { variationEvents } from '../src/journey.ts';
import { planVariation } from '../src/plan.ts';
import { allocate, amountsWithMean, seededRandom } from '../src/rng.ts';
import { type ExperimentSpec, type SeedSpec, SpecError, validateSpec } from '../src/spec.ts';

const EXP: ExperimentSpec = {
  identifier: 77,
  start: '2026-10-01',
  end: '2026-10-07',
  steps: [
    { name: 'landing', url: '/lp' },
    { name: 'quiz', url: '/quiz', optional: true },
    { name: 'checkout', url: '/checkout', event: 'begin_checkout' },
    { name: 'purchase', url: '/thank-you', event: 'purchase' },
  ],
  items: [
    { item_id: 'a', price: 50, share: 0.25 },
    { item_id: 'b', price: 100, share: 0.75 },
  ],
  variations: [
    {
      identifier: 0,
      visitors: 2000,
      rates: { quiz: 0.3, checkout: 0.2, purchase: 0.05 },
      aov: 90,
      upsell: { rate: 0.5, aov: 20, orders_per_buyer: 1.5 },
      events: [{ name: 'refund', rate: 0.1, of: 'purchasers' }],
    },
    { identifier: 1, visitors: 2000, rates: { quiz: 0.3, checkout: 0.25, purchase: 0.06 } },
  ],
};
const SPEC: SeedSpec = { project_id: 5, origin: 'https://shop.example', experiments: [EXP] };

const eventsOf = (variation: number): EnrichedEvent[] => {
  const v = EXP.variations[variation];
  if (!v) throw new Error('no variation');
  return [...variationEvents(SPEC, planVariation(1, EXP, v), 500)].flat();
};
const uniqVisitors = (evs: readonly EnrichedEvent[]): number =>
  new Set(evs.map((e) => e.visitor_id)).size;

describe('rng helpers', () => {
  test('allocate sums exactly and follows weights', () => {
    expect(allocate(10, [1, 1, 1])).toEqual([4, 3, 3]);
    expect(allocate(101, [0.25, 0.75]).reduce((a, b) => a + b, 0)).toBe(101);
  });
  test('amountsWithMean hits the mean to the cent', () => {
    const xs = amountsWithMean(seededRandom(3), 333, 52.17);
    expect(Math.round(xs.reduce((a, b) => a + b, 0) * 100)).toBe(Math.round(333 * 52.17 * 100));
    expect(xs.every((x) => x > 0)).toBe(true);
  });
});

describe('validateSpec', () => {
  test('accepts a valid spec', () => {
    expect(validateSpec(SPEC).project_id).toBe(5);
  });
  test('rejects increasing required-step rates', () => {
    const bad = {
      ...SPEC,
      experiments: [
        {
          ...EXP,
          variations: [
            { identifier: 0, visitors: 10, rates: { quiz: 0.1, checkout: 0.1, purchase: 0.2 } },
            { identifier: 1, visitors: 10, rates: { quiz: 0.1, checkout: 0.1, purchase: 0.1 } },
          ],
        },
      ],
    };
    expect(() => validateSpec(bad)).toThrow(SpecError);
  });
  test('rejects unknown step names', () => {
    const v = {
      identifier: 0,
      visitors: 10,
      rates: { nope: 0.1, checkout: 0, purchase: 0, quiz: 0 },
    };
    const bad = { ...SPEC, experiments: [{ ...EXP, variations: [v, { ...v, identifier: 1 }] }] };
    expect(() => validateSpec(bad)).toThrow(/unknown step/);
  });
});

describe('simulated events hit the plan exactly', () => {
  const evs = eventsOf(0);
  const plan = planVariation(1, EXP, EXP.variations[0] as NonNullable<(typeof EXP.variations)[0]>);
  const initial = evs.filter((e) => e.event_name === 'purchase' && e.purchase_type === 'initial');
  const upsell = evs.filter((e) => e.event_name === 'purchase' && e.purchase_type === 'upsell');

  test('visitors, steps and orders', () => {
    expect(uniqVisitors(evs.filter((e) => e.event_name === 'experiment_view'))).toBe(2000);
    expect(uniqVisitors(evs.filter((e) => e.url.endsWith('/quiz')))).toBe(600);
    expect(uniqVisitors(evs.filter((e) => e.event_name === 'begin_checkout'))).toBe(400);
    expect(initial.length).toBe(100);
    expect(plan.expected.orders).toBe(100);
  });

  test('AOV and item mix', () => {
    const revenue = initial.reduce((s, e) => s + (e.value_native ?? 0), 0);
    expect(Math.round((revenue / initial.length) * 100) / 100).toBe(90);
    const b = initial.filter((e) => e.items?.[0]?.item_id === 'b').length;
    expect(b).toBe(75);
  });

  test('upsells and extras', () => {
    expect(new Set(upsell.map((e) => e.visitor_id)).size).toBe(50);
    expect(upsell.length).toBe(75);
    const upRev = upsell.reduce((s, e) => s + (e.value_native ?? 0), 0);
    expect(Math.round(upRev * 100)).toBe(75 * 2000);
    expect(upsell.every((e) => e.parent_order_id?.startsWith('77-0-'))).toBe(true);
    expect(uniqVisitors(evs.filter((e) => e.event_name === 'refund'))).toBe(10);
  });

  test('attribution fields', () => {
    expect(evs.every((e) => e.exp[0]?.[0] === 77 && e.exp[0]?.[1] === 0)).toBe(true);
    expect(evs.every((e) => e.in_experiment === 1 && e.project_id === 5)).toBe(true);
    const view = evs.find((e) => e.event_name === 'experiment_view');
    expect(view?.experiment_id).toBe(77);
    expect(view?.variation_id).toBe(0);
  });

  test('without aov, AOV equals the item mix price', () => {
    const v1 = eventsOf(1).filter((e) => e.event_name === 'purchase');
    expect(v1.length).toBe(120);
    const rev = v1.reduce((s, e) => s + (e.value_native ?? 0), 0);
    expect(rev).toBe(30 * 50 + 90 * 100);
  });

  test('deterministic for a seed', () => {
    expect(eventsOf(0).map((e) => e.event_id)).toEqual(evs.map((e) => e.event_id));
  });
});
