import { describe, expect, it } from 'vitest';
import {
  checkUrlEligibility,
  checkUrlSafety,
  looksLikeToken,
} from '../../../../src/workflows/funnel-crawl/entry/url-eligibility.js';

const MIN = 50;

function check(url: string, visitors = 500) {
  return checkUrlEligibility(url, {
    distinctVisitors: { [url]: visitors },
    minDistinctVisitors: MIN,
  });
}

describe('checkUrlEligibility: eligible pages', () => {
  it.each([
    'https://shop.example.com/',
    'https://shop.example.com/pricing',
    'https://shop.example.com/products/blue-widget',
    'https://shop.example.com/blog/how-to-improve-your-conversion-rate',
    'https://shop.example.com/blog/top-10-tools-for-2026',
    'https://shop.example.com/collections/summer?page=2&sort=price',
    'https://shop.example.com/borderless-cards',
  ])('%s', (url) => {
    expect(check(url)).toEqual({ url, eligible: true, reasons: [] });
  });
});

describe('checkUrlEligibility: visitor threshold', () => {
  const url = 'https://shop.example.com/pricing';
  it('accepts exactly the minimum', () => {
    expect(check(url, MIN).eligible).toBe(true);
  });
  it('refuses below the minimum', () => {
    expect(check(url, MIN - 1).reasons).toEqual(['too_few_visitors']);
  });
  it('refuses a URL with no visitor count (fail closed)', () => {
    const r = checkUrlEligibility(url, { distinctVisitors: {}, minDistinctVisitors: MIN });
    expect(r.reasons).toEqual(['unknown_visitors']);
  });
  it('refuses NaN counts', () => {
    expect(check(url, Number.NaN).reasons).toEqual(['unknown_visitors']);
  });
});

describe('checkUrlEligibility: denylist', () => {
  it.each([
    '/account',
    '/my-account/settings',
    '/login',
    '/log-in',
    '/signin',
    '/sign-in',
    '/auth/callback',
    '/password-reset',
    '/reset/abc',
    '/verify-email',
    '/email/verify',
    '/orders/shipped',
    '/order-confirmation',
    '/confirmation',
    '/thank-you',
    '/thankyou',
    '/checkout/thank-you',
    '/unsubscribe',
    '/invoice/latest',
    '/invoices',
    '/token',
    '/ACCOUNT',
    '/%61ccount',
  ])('%s is refused', (path) => {
    const r = check(`https://shop.example.com${path}`);
    expect(r.eligible).toBe(false);
    expect(r.reasons).toContain('denylisted_segment');
  });
});

describe('checkUrlEligibility: token-like segments', () => {
  it.each([
    '/p/3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    '/s/9f86d081884c7d659a2feaa0c55ad015',
    '/share/aB3dE5gH7jK9mN2pQ4',
    '/r/123456789012',
    '/x/AbCdEfGhIjKlMnOpQrSt',
  ])('%s is refused', (path) => {
    expect(check(`https://shop.example.com${path}`).reasons).toContain('token_like_segment');
  });

  it('looksLikeToken ignores long real-word slugs', () => {
    expect(looksLikeToken('how-to-improve-your-conversion-rate')).toBe(false);
    expect(looksLikeToken('internationalization')).toBe(false);
    expect(looksLikeToken('2026')).toBe(false);
  });
});

describe('checkUrlEligibility: other refusals', () => {
  it('refuses sensitive query params', () => {
    expect(check('https://shop.example.com/pricing?token=abc').reasons).toEqual([
      'sensitive_query',
    ]);
    expect(check('https://shop.example.com/pricing?Email=a@b.c').reasons).toContain(
      'sensitive_query',
    );
  });
  it('refuses credentials in the URL', () => {
    expect(check('https://user:pw@shop.example.com/pricing').reasons).toContain('has_credentials');
  });
  it('refuses non-http schemes and garbage', () => {
    expect(check('javascript:alert(1)').reasons).toEqual(['not_http']);
    expect(check('mailto:a@b.c').reasons).toEqual(['not_http']);
    expect(check('not a url').reasons).toEqual(['invalid_url']);
  });
  it('reports every reason at once', () => {
    const r = check('https://shop.example.com/account/3f2504e0-4f89-11d3-9a0c-0305e82c3301', 1);
    expect(r.reasons).toEqual(['denylisted_segment', 'token_like_segment', 'too_few_visitors']);
  });
});

describe('checkUrlSafety (redirect targets)', () => {
  it('ignores visitor counts but keeps the denylist', () => {
    expect(checkUrlSafety('https://shop.example.com/pricing').eligible).toBe(true);
    expect(checkUrlSafety('https://shop.example.com/login?next=/pricing').eligible).toBe(false);
  });
});
