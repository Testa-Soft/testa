/**
 * Order planning: which items each order contains and what it is worth, so a
 * variation's order count, AOV, plan mix and upsell numbers come out exact.
 */

import type { Item } from '@testa-platform/shared-types';
import { type Rand, allocate, amountsWithMean, exactMix, shuffled } from './rng.ts';
import { type ItemSpec, SpecError, type UpsellSpec } from './spec.ts';

export interface PlannedOrder {
  /** Order value net of discounts (what `value_native` carries). */
  readonly value: number;
  readonly items: readonly Item[];
}

const toCents = (x: number): number => Math.round(x * 100);

function itemFrom(spec: ItemSpec, unitValue: number): Item {
  const discount = Math.round((spec.price - unitValue) * 100) / 100;
  return {
    item_id: spec.item_id,
    product_id: spec.product_id ?? spec.item_id,
    ...(spec.item_name ? { item_name: spec.item_name } : {}),
    ...(spec.item_category ? { item_category: spec.item_category } : {}),
    ...(spec.item_variant ? { item_variant: spec.item_variant } : {}),
    price: unitValue,
    quantity: 1,
    ...(discount > 0 ? { discount } : {}),
  };
}

/** Orders drawn from an item mix; with `aov`, each order is scaled so the mean is exact. */
function ordersFromMix(
  rand: Rand,
  n: number,
  mix: readonly ItemSpec[],
  aov: number | undefined,
): PlannedOrder[] {
  const counts = allocate(
    n,
    mix.map((m) => m.share),
  );
  const assigned = exactMix(rand, mix, counts);
  const listTotal = assigned.reduce((s, m) => s + toCents(m.price), 0);
  if (aov === undefined || listTotal === 0) {
    return assigned.map((m) => ({ value: m.price, items: [itemFrom(m, m.price)] }));
  }
  const target = toCents(aov * n);
  const scaled = assigned.map((m) => Math.round((toCents(m.price) * target) / listTotal));
  const drift = target - scaled.reduce((s, c) => s + c, 0);
  return assigned.map((m, i) => {
    const cents = i === n - 1 ? Math.max(1, (scaled[i] ?? 0) + drift) : (scaled[i] ?? 0);
    const value = cents / 100;
    return { value, items: [itemFrom(m, value)] };
  });
}

/** Orders with no catalogue: one generic line each, values noisy around `aov`. */
function genericOrders(rand: Rand, n: number, aov: number, itemId: string): PlannedOrder[] {
  return amountsWithMean(rand, n, aov).map((value) => ({
    value,
    items: [{ item_id: itemId, product_id: itemId, item_name: itemId, price: value, quantity: 1 }],
  }));
}

export function planOrders(
  rand: Rand,
  n: number,
  mix: readonly ItemSpec[] | undefined,
  aov: number | undefined,
  genericId: string,
): PlannedOrder[] {
  if (n === 0) return [];
  if (mix && mix.length > 0) return ordersFromMix(rand, n, mix, aov);
  if (aov === undefined) {
    throw new SpecError(`${genericId}: need items or aov to price ${n} orders`);
  }
  return genericOrders(rand, n, aov, genericId);
}

/** Purchaser index (0-based, among initial buyers) → that buyer's upsell orders. */
export type UpsellPlan = ReadonlyMap<number, readonly PlannedOrder[]>;

export function planUpsells(
  rand: Rand,
  purchasers: number,
  upsell: UpsellSpec | undefined,
): UpsellPlan {
  if (!upsell || purchasers === 0) return new Map();
  const buyers = Math.round(purchasers * upsell.rate);
  if (buyers === 0) return new Map();
  const orders = Math.max(buyers, Math.round(buyers * (upsell.orders_per_buyer ?? 1)));
  const mix = upsell.items;
  const aov =
    upsell.aov ??
    (mix
      ? mix.reduce((s, m) => s + m.price * m.share, 0) / mix.reduce((s, m) => s + m.share, 0)
      : undefined);
  const planned = planOrders(rand, orders, mix, aov, 'upsell');
  const who = shuffled(
    rand,
    Array.from({ length: purchasers }, (_, i) => i),
  ).slice(0, buyers);
  // Every buyer gets one order; the extra orders go to random buyers.
  const owners = [
    ...who,
    ...Array.from({ length: orders - buyers }, () => who[Math.floor(rand() * buyers)] as number),
  ];
  return owners.reduce((plan, owner, i) => {
    const order = planned[i];
    if (!order) return plan;
    plan.set(owner, [...(plan.get(owner) ?? []), order]);
    return plan;
  }, new Map<number, PlannedOrder[]>());
}

/** A random item for non-buyers who reach a cart/checkout step (no exact mix needed). */
export function browseItem(
  rand: Rand,
  mix: readonly ItemSpec[] | undefined,
  aov: number | undefined,
): Item {
  if (!mix || mix.length === 0) {
    const price = Math.round((aov ?? 50) * 100) / 100;
    return { item_id: 'order', product_id: 'order', item_name: 'order', price, quantity: 1 };
  }
  const total = mix.reduce((s, m) => s + m.share, 0);
  let r = rand() * total;
  const chosen = mix.find((m) => {
    r -= m.share;
    return r <= 0;
  });
  const spec = chosen ?? (mix.at(-1) as ItemSpec);
  return itemFrom(spec, spec.price);
}
