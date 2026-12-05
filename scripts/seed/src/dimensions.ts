/**
 * Visitor dimensions (geo, device, channel, UTMs) drawn from a traffic mix.
 * Defaults model a paid-social-heavy US DTC shop; a spec can override any part.
 */

import { type Rand, pickWeighted } from './rng.ts';
import type { ChannelSpec, TrafficSpec } from './spec.ts';

export interface VisitorDims {
  readonly country: string;
  readonly region: string;
  readonly region_subdivision: string;
  readonly city: string;
  readonly device_type: 'desktop' | 'mobile' | 'tablet';
  readonly browser: string;
  readonly os: string;
  readonly os_name: string;
  readonly os_version: string;
  readonly browser_name: string;
  readonly browser_version: string;
  readonly viewport_w: number;
  readonly viewport_h: number;
  readonly screen_w: number;
  readonly screen_h: number;
  readonly channel: string;
  readonly referrer_domain: string;
  readonly click_id_type?: string;
  readonly entry_referrer: string;
  readonly utm_source: string;
  readonly utm_medium: string;
  readonly utm_campaign: string;
}

const DEFAULT_CHANNELS: readonly ChannelSpec[] = [
  {
    channel: 'Paid Social',
    utm_source: 'facebook',
    utm_medium: 'paid_social',
    utm_campaign: 'prospecting',
    referrer_domain: 'facebook.com',
    click_id_type: 'fbclid',
    share: 0.55,
  },
  {
    channel: 'Paid Social',
    utm_source: 'instagram',
    utm_medium: 'paid_social',
    utm_campaign: 'prospecting',
    referrer_domain: 'instagram.com',
    click_id_type: 'fbclid',
    share: 0.15,
  },
  {
    channel: 'Paid Search',
    utm_source: 'google',
    utm_medium: 'cpc',
    utm_campaign: 'brand',
    referrer_domain: 'google.com',
    click_id_type: 'gclid',
    share: 0.12,
  },
  { channel: 'Organic Search', referrer_domain: 'google.com', share: 0.08 },
  { channel: 'Direct', referrer_domain: '(direct)', share: 0.06 },
  {
    channel: 'Email',
    utm_source: 'klaviyo',
    utm_medium: 'email',
    utm_campaign: 'flow',
    referrer_domain: '(direct)',
    share: 0.04,
  },
];

const DEFAULT_DEVICES: Readonly<Record<string, number>> = {
  mobile: 0.78,
  desktop: 0.18,
  tablet: 0.04,
};

const DEFAULT_COUNTRIES: NonNullable<TrafficSpec['countries']> = [
  { country: 'US', region: 'California', city: 'Los Angeles', share: 0.14 },
  { country: 'US', region: 'Texas', city: 'Houston', share: 0.11 },
  { country: 'US', region: 'Florida', city: 'Miami', share: 0.1 },
  { country: 'US', region: 'New York', city: 'New York', share: 0.1 },
  { country: 'US', region: 'Illinois', city: 'Chicago', share: 0.07 },
  { country: 'US', region: 'Georgia', city: 'Atlanta', share: 0.06 },
  { country: 'US', region: 'Ohio', city: 'Columbus', share: 0.06 },
  { country: 'US', region: 'Arizona', city: 'Phoenix', share: 0.06 },
  { country: 'US', region: 'Pennsylvania', city: 'Philadelphia', share: 0.06 },
  { country: 'US', region: 'North Carolina', city: 'Charlotte', share: 0.06 },
  { country: 'US', region: 'Washington', city: 'Seattle', share: 0.05 },
  { country: 'US', region: 'Michigan', city: 'Detroit', share: 0.05 },
  { country: 'US', region: 'Colorado', city: 'Denver', share: 0.04 },
  { country: 'US', region: 'Tennessee', city: 'Nashville', share: 0.04 },
];

/** Merge spec-level and experiment-level overrides onto the defaults. */
export function resolveTraffic(
  ...layers: readonly (TrafficSpec | undefined)[]
): Required<TrafficSpec> {
  const pickLayer = <K extends keyof TrafficSpec>(key: K) =>
    layers.reduce<TrafficSpec[K] | undefined>((acc, l) => l?.[key] ?? acc, undefined);
  return {
    channels: pickLayer('channels') ?? DEFAULT_CHANNELS,
    devices: pickLayer('devices') ?? DEFAULT_DEVICES,
    countries: pickLayer('countries') ?? DEFAULT_COUNTRIES,
  };
}

type Platform = readonly [os: string, osVer: string, browser: string, browserVer: string];

function platformFor(rand: Rand, device: string): Platform {
  if (device === 'desktop') {
    return rand() < 0.6 ? ['Windows', '11', 'Chrome', '131'] : ['macOS', '15.1', 'Safari', '18.1'];
  }
  if (rand() < 0.62) return ['iOS', '18.1', rand() < 0.7 ? 'Mobile Safari' : 'Facebook', '18.1'];
  return ['Android', '15', rand() < 0.8 ? 'Chrome' : 'Samsung Internet', '131'];
}

const SIZES: Readonly<Record<string, readonly [number, number, number, number]>> = {
  desktop: [1440, 821, 1920, 1080],
  mobile: [390, 664, 390, 844],
  tablet: [820, 1080, 820, 1180],
};

export function drawVisitorDims(rand: Rand, traffic: Required<TrafficSpec>): VisitorDims {
  const geo = pickWeighted(
    rand,
    traffic.countries.map((c) => [c, c.share] as const),
  );
  const device = pickWeighted(rand, Object.entries(traffic.devices)) as VisitorDims['device_type'];
  const [osName, osVer, browserName, browserVer] = platformFor(rand, device);
  const ch = pickWeighted(
    rand,
    traffic.channels.map((c) => [c, c.share] as const),
  );
  const [vw, vh, sw, sh] = SIZES[device] ?? SIZES.mobile ?? [390, 664, 390, 844];
  const refDomain = ch.referrer_domain ?? '(direct)';
  return {
    country: geo.country,
    region: geo.region ?? '',
    region_subdivision: geo.region ?? '',
    city: geo.city ?? '',
    device_type: device,
    browser: `${browserName} ${browserVer}`,
    os: `${osName} ${osVer}`,
    os_name: osName,
    os_version: osVer,
    browser_name: browserName,
    browser_version: browserVer,
    viewport_w: vw,
    viewport_h: vh,
    screen_w: sw,
    screen_h: sh,
    channel: ch.channel,
    referrer_domain: refDomain,
    ...(ch.click_id_type ? { click_id_type: ch.click_id_type } : {}),
    entry_referrer: refDomain === '(direct)' ? '' : `https://${refDomain}/`,
    utm_source: ch.utm_source ?? '',
    utm_medium: ch.utm_medium ?? '',
    utm_campaign: ch.utm_campaign ?? '',
  };
}
