/**
 * Turn a variation plan into wire-shaped `EnrichedEvent`s, one visitor at a
 * time: experiment_view → step page_views/events → upsells → extra events.
 * Each visitor has one session that starts at a random time in the window.
 */

import type {
  ClickIdType,
  EnrichedEvent,
  ExpSession,
  Item,
  PageType,
} from '@testa-platform/shared-types';
import { uuidFor } from '../../e2e/cross/shared/ids.ts';
import { type PlannedOrder, browseItem } from './commerce.ts';
import { type VisitorDims, drawVisitorDims, resolveTraffic } from './dimensions.ts';
import { type VariationPlan, reaches } from './plan.ts';
import { type Rand, pickWeighted, uniformInt } from './rng.ts';
import type { SeedSpec, StepSpec } from './spec.ts';

const DAY_MS = 86_400_000;
/** UTC hour weights (US-evening heavy). */
const HOURS = Array.from({ length: 24 }, (_, h) => [h, h >= 13 || h <= 4 ? 3 : 1] as const);
const PAYMENT_TYPES = [
  ['card', 0.62],
  ['paypal', 0.2],
  ['apple_pay', 0.15],
  ['google_pay', 0.03],
] as const;
const CART_EVENTS = new Set(['add_to_cart', 'begin_checkout', 'view_item', 'view_cart']);

interface Ctx {
  readonly spec: SeedSpec;
  readonly plan: VariationPlan;
  readonly currency: string;
  readonly seed: number;
}

interface Visit {
  readonly n: number;
  readonly vid: string;
  readonly sid: string;
  readonly dims: VisitorDims;
  readonly exp: ExpSession[];
  readonly entryUrl: string;
}

const absolute = (origin: string, url: string): string =>
  /^https?:\/\//.test(url) ? url : `${origin}${url.startsWith('/') ? '' : '/'}${url}`;

function withUtm(url: string, d: VisitorDims): string {
  const q = [
    ['utm_source', d.utm_source],
    ['utm_medium', d.utm_medium],
    ['utm_campaign', d.utm_campaign],
  ].filter(([, v]) => v);
  if (q.length === 0) return url;
  const qs = q.map(([k, v]) => `${k}=${encodeURIComponent(v ?? '')}`).join('&');
  return `${url}${url.includes('?') ? '&' : '?'}${qs}`;
}

function sessionStart(rand: Rand, start: string, end: string): number {
  const from = Date.parse(`${start}T00:00:00Z`);
  const days = Math.round((Date.parse(`${end}T00:00:00Z`) - from) / DAY_MS) + 1;
  const hour = pickWeighted(rand, HOURS);
  return (
    from +
    uniformInt(rand, 0, days - 1) * DAY_MS +
    hour * 3_600_000 +
    uniformInt(rand, 0, 3_599_999)
  );
}

function makeEvent(
  ctx: Ctx,
  v: Visit,
  at: number,
  name: string,
  url: string,
  extra: Partial<EnrichedEvent> = {},
): EnrichedEvent {
  const { dims } = v;
  const onEntry = url === v.entryUrl;
  const seq = `${ctx.seed}|${ctx.plan.experiment.identifier}|${ctx.plan.variation.identifier}`;
  return {
    event_id: uuidFor(`seed|${seq}|${v.n}|${name}|${at}|${extra.order_id ?? ''}`),
    event_name: name,
    client_ts: at,
    server_ts: at + 150,
    project_id: ctx.spec.project_id,
    visitor_id: v.vid,
    session_id: v.sid,
    url,
    referrer: onEntry ? dims.entry_referrer : v.entryUrl,
    consent_state: 'granted',
    tracker_version: ctx.spec.tracker_version ?? '4.2.0',
    viewport_w: dims.viewport_w,
    viewport_h: dims.viewport_h,
    screen_w: dims.screen_w,
    screen_h: dims.screen_h,
    exp: v.exp,
    in_experiment: 1,
    visit_number: 1,
    utm_source: onEntry ? dims.utm_source : '',
    utm_medium: onEntry ? dims.utm_medium : '',
    utm_campaign: onEntry ? dims.utm_campaign : '',
    country: dims.country,
    region: dims.region,
    region_subdivision: dims.region_subdivision,
    city: dims.city,
    device_type: dims.device_type,
    browser: dims.browser,
    os: dims.os,
    os_name: dims.os_name,
    os_version: dims.os_version,
    browser_name: dims.browser_name,
    browser_version: dims.browser_version,
    referrer_domain: dims.referrer_domain,
    channel: dims.channel,
    is_bot: 0,
    ...extra,
  };
}

const commerce = (ctx: Ctx, items: readonly Item[], value: number): Partial<EnrichedEvent> => ({
  items: [...items],
  items_count: items.reduce((s, i) => s + (i.quantity ?? 1), 0),
  value_native: value,
  currency: ctx.currency,
});

function stepEvent(
  ctx: Ctx,
  v: Visit,
  step: StepSpec,
  order: PlannedOrder | undefined,
  payment: string,
): Partial<EnrichedEvent> {
  const cart_id = `cart-${v.vid.slice(0, 8)}`;
  const props = { ...(step.props ?? {}) };
  const name = step.event ?? '';
  if (name === 'purchase' && order) {
    return {
      ...commerce(ctx, order.items, order.value),
      order_id: `${ctx.plan.experiment.identifier}-${ctx.plan.variation.identifier}-${v.n}`,
      purchase_type: 'initial',
      cart_id,
      props: { ...props, payment_type: payment },
    };
  }
  if (CART_EVENTS.has(name)) {
    const { rand, experiment, variation } = ctx.plan;
    const items = order?.items ?? [
      browseItem(rand, variation.items ?? experiment.items, variation.aov),
    ];
    const value = order?.value ?? items.reduce((s, i) => s + (i.price ?? 0), 0);
    return { ...commerce(ctx, items, value), cart_id, props };
  }
  if (name === 'add_payment_info') return { cart_id, props: { ...props, payment_type: payment } };
  return Object.keys(props).length > 0 ? { props } : {};
}

function* visitorEvents(ctx: Ctx, n: number): Generator<EnrichedEvent> {
  const { plan, spec } = ctx;
  const { experiment: exp, variation, rand } = plan;
  const dims = drawVisitorDims(rand, resolveTraffic(spec.traffic, exp.traffic));
  let t = sessionStart(rand, exp.start, exp.end);
  const firstUrl = exp.steps.find((s) => s.url)?.url ?? '/';
  const vid = uuidFor(`seed|${ctx.seed}|visitor|${exp.identifier}|${variation.identifier}|${n}`);
  const visit: Visit = {
    n,
    vid,
    sid: uuidFor(`seed|session|${vid}`),
    dims,
    exp: [[exp.identifier, variation.identifier, Math.floor(t / 1000), 1]],
    entryUrl: withUtm(absolute(spec.origin, firstUrl), dims),
  };
  const order = plan.orders.get(n);
  const payment = pickWeighted(rand, PAYMENT_TYPES);
  yield makeEvent(ctx, visit, t, 'experiment_view', visit.entryUrl, {
    experiment_id: exp.identifier,
    variation_id: variation.identifier,
    entry_url: visit.entryUrl,
    entry_referrer: dims.entry_referrer,
    entry_utm_source: dims.utm_source,
    entry_utm_medium: dims.utm_medium,
    entry_utm_campaign: dims.utm_campaign,
    ...(dims.click_id_type ? { click_id_type: dims.click_id_type as ClickIdType } : {}),
  });
  let page = visit.entryUrl;
  for (const [i, step] of exp.steps.entries()) {
    const reach = plan.steps[i];
    if (!reach || !reaches(reach, n)) continue;
    if (i > 0) t += uniformInt(rand, 8_000, 150_000);
    if (step.url) {
      page = i === 0 ? visit.entryUrl : absolute(spec.origin, step.url);
      yield makeEvent(ctx, visit, t, 'page_view', page, {
        ...(step.page_type ? { page_type: step.page_type as PageType } : {}),
      });
    }
    if (step.event) {
      t += uniformInt(rand, 500, 4_000);
      yield makeEvent(ctx, visit, t, step.event, page, stepEvent(ctx, visit, step, order, payment));
    }
  }
  yield* upsellEvents(ctx, visit, t);
  for (const { spec: extra, who } of plan.extras) {
    if (!who.has(n)) continue;
    const [lo, hi] = extra.delay_days ?? [0, 0];
    const at = t + uniformInt(rand, 30_000, 600_000) + uniformInt(rand, lo, hi) * DAY_MS;
    yield makeEvent(
      ctx,
      visit,
      at,
      extra.name,
      page,
      extra.props ? { props: { ...extra.props } } : {},
    );
  }
}

function* upsellEvents(ctx: Ctx, v: Visit, after: number): Generator<EnrichedEvent> {
  const { plan, spec } = ctx;
  const list = plan.upsells.get(v.n) ?? [];
  const parent = `${plan.experiment.identifier}-${plan.variation.identifier}-${v.n}`;
  const url = plan.variation.upsell?.url;
  let t = after;
  for (const [i, order] of list.entries()) {
    t += uniformInt(ctx.plan.rand, 20_000, 90_000);
    const page = url ? absolute(spec.origin, url) : v.entryUrl;
    if (url) yield makeEvent(ctx, v, t - 5_000, 'page_view', page);
    yield makeEvent(ctx, v, t, 'purchase', page, {
      ...commerce(ctx, order.items, order.value),
      order_id: `${parent}-U${i + 1}`,
      parent_order_id: parent,
      purchase_type: 'upsell',
    });
  }
}

/** All events of one variation, in batches of about `batchSize`. */
export function* variationEvents(
  spec: SeedSpec,
  plan: VariationPlan,
  batchSize = 20_000,
): Generator<EnrichedEvent[]> {
  const ctx: Ctx = { spec, plan, currency: spec.currency ?? 'USD', seed: spec.seed ?? 1 };
  let batch: EnrichedEvent[] = [];
  for (let n = 0; n < plan.variation.visitors; n++) {
    for (const ev of visitorEvents(ctx, n)) batch.push(ev);
    if (batch.length >= batchSize) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}
