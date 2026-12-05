/**
 * Navigation origin policy for the funnel crawler.
 *
 * The crawler's job is to walk ONE site's funnel. Following links to
 * unrelated third parties (Chrome Web Store, Google support/sign-in,
 * social networks, app stores) wastes budget and pollutes the capture
 * set — observed on ratepunk.com, where a "Download Now" link led the
 * crawl off into chromewebstore.google.com → accounts.google.com.
 *
 * Policy: a navigation is allowed iff the target is on the SAME
 * registrable domain as the crawl's start URL (so app./checkout./www.
 * subdomains are fine), OR the target host is a known payment processor
 * (a legitimate conversion endpoint a real checkout may redirect to).
 * Everything else is blocked.
 *
 * Pure functions — no I/O. Exported for unit testing and reuse by both
 * the crawl loop (enforcement) and the regression harness (assertion).
 */

/**
 * Second-level public suffixes where the registrable domain is the last
 * THREE labels (e.g. `example.co.uk`). Small, pragmatic list — covers the
 * common multi-part TLDs without pulling in the full Public Suffix List.
 * For everything else we use the last two labels.
 */
const MULTI_PART_TLDS = new Set([
  'co.uk',
  'org.uk',
  'gov.uk',
  'ac.uk',
  'me.uk',
  'com.au',
  'net.au',
  'org.au',
  'gov.au',
  'edu.au',
  'co.nz',
  'org.nz',
  'govt.nz',
  'com.br',
  'com.mx',
  'com.ar',
  'com.sg',
  'com.hk',
  'co.jp',
  'co.kr',
  'co.in',
  'co.za',
  'co.il',
]);

/** Payment processors / checkout hosts that are legitimate conversion
 *  endpoints even though they're off the start domain. */
const PAYMENT_HOST_RE =
  /(^|\.)(stripe\.com|checkout\.stripe\.com|js\.stripe\.com|paypal\.com|paypalobjects\.com|braintreegateway\.com|adyen\.com|checkout\.com|squareup\.com|fastspring\.com|paddle\.com|chargebee\.com|recurly\.com)$/i;

/**
 * Compute the registrable domain (eTLD+1, approximated) for a hostname.
 * `app.checkout.example.co.uk` → `example.co.uk`; `www.example.com` →
 * `example.com`. Returns the input lower-cased if it has too few labels.
 */
export function registrableDomain(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const labels = host.split('.');
  if (labels.length <= 2) return host;

  const lastTwo = labels.slice(-2).join('.');
  if (MULTI_PART_TLDS.has(lastTwo)) {
    return labels.slice(-3).join('.');
  }
  return lastTwo;
}

/** True when `host` is (or is a subdomain of) the same registrable
 *  domain as `baseHost`. */
export function isSameSite(host: string, baseHost: string): boolean {
  return registrableDomain(host) === registrableDomain(baseHost);
}

/**
 * Decide whether the crawler may navigate to `targetUrl` given the crawl
 * started at `startUrl`. Same registrable domain → yes. Known payment
 * host → yes. Malformed URLs or anything else → no.
 */
export function isAllowedNavigation(targetUrl: string, startUrl: string): boolean {
  let target: URL;
  let start: URL;
  try {
    target = new URL(targetUrl);
    start = new URL(startUrl);
  } catch {
    return false;
  }

  // Only http(s) — block mailto:, tel:, chrome-extension:, etc.
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return false;
  }

  if (isSameSite(target.hostname, start.hostname)) return true;
  if (PAYMENT_HOST_RE.test(target.hostname)) return true;
  return false;
}
