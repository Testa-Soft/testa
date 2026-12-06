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
    '/r/1234567890123',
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

describe('checkUrlEligibility: reviewer examples (must be refused)', () => {
  it.each([
    'https://shop.com/%6C%6F%67%69%6E',
    'https://shop.com/%252Flogin',
    'https://shop.com/%25252Flogin',
    'https://shop.com/LOGIN',
    'https://shop.com/myaccount',
    'https://shop.com/MyAccount',
    'https://shop.com/forgotpassword',
    'https://shop.com/resetpassword',
    'https://shop.com/passwordreset',
    'https://shop.com/ordersummary',
    'https://shop.com/orderstatus',
    'https://shop.com/product;jsessionid=A1B2C3D4E5F6A7B8C9D0',
    'https://shop.com/product;JSESSIONID=1',
    'https://shop.com/p?jsessionid=abc',
    'https://shop.com/p?SID=1',
    'https://shop.com/p?sessionid=1',
    'https://shop.com./login',
    'https://user:pw@shop.com/',
    'https://shop.com@evil.com/',
    'https://shop.com/#access_token=abc&type=recovery',
    'https://shop.com/welcome#token=abcdef',
    'https://shop.com/welcome#code=1',
    'https://shop.com/welcome#key=1',
    'https://shop.com/welcome#type=recovery',
    'https://shop.com/?reset_token=abc',
    'https://shop.com/?resetToken=abc',
    'https://shop.com/?t=Zx8kP2qLm9Rt4Vb7',
    'https://shop.com/?customer_email=a%40b.c',
    'https://shop.com/?uid=123',
    'https://shop.com/?order_id=123',
    'https://shop.com/?key%3D=1',
    'https://shop.com/?PHPSESSION=1',
    'https://shop.com/magic/k3j4h5g6f7d8s9a0',
    'https://shop.com/signin.aspx',
    'https://shop.com/thank_you',
    'https://shop.com/order-received/123?key=wc_order_x',
    'https://shop.com/confirm',
    'https://shop.com/confirm-email',
    'https://shop.com/activate',
    'https://shop.com/activate-account',
    'https://shop.com/invite/x',
    'https://shop.com/en-US/Login',
    'HTTPS://SHOP.COM/Account',
    'https://shop.com/wp-admin/',
    'https://shop.com/profile',
  ])('%s', (url) => {
    expect(check(url).eligible).toBe(false);
  });
});

describe('checkUrlEligibility: reviewer examples (must stay eligible)', () => {
  it.each([
    'https://shop.com:8443/pricing',
    'https://xn--bcher-kva.de/b%C3%BCcher',
    'https://shop.com/checkout',
    'https://shop.com/cart',
    'https://shop.com/register',
    'https://shop.com/signup',
    'https://shop.com/designing-better-pages',
    'https://shop.com/accounting-software',
    'https://shop.com/blog/ordering-pizza-online',
    'https://shop.com/how-to-improve-your-conversion-rate-in-2026',
    'https://shop.com/?utm_campaign=black-friday-2026&page=2',
    'https://shop.com/?sort=price&inside=1',
  ])('%s', (url) => {
    expect(check(url)).toEqual({ url, eligible: true, reasons: [] });
  });
});

describe('checkUrlEligibility: round-4 false positives (must stay eligible)', () => {
  it.each([
    'https://shop.com/low-profile-sneakers',
    'https://shop.com/wedding-invitations',
    'https://shop.com/pages/how-to-order',
    'https://shop.com/p/312345678',
    'https://shop.com/listing/1234567890/blue-widget',
    'https://shop.com/p/123456789012',
    'https://shop.com/?utm_source=email&utm_medium=cpc&utm_campaign=bf',
    'https://shop.com/?utm_content=Zx8kP2qLm9Rt4Vb7',
    'https://shop.com/?utm_term=key&utm_id=Ab12Cd34Ef56Gh78',
    'https://shop.com/?orderby=price',
    'https://shop.com/?keyword=shoes',
    'https://shop.com/?guide=1',
    'https://shop.com/?author=jane',
  ])('%s', (url) => {
    expect(check(url)).toEqual({ url, eligible: true, reasons: [] });
  });
});

describe('checkUrlEligibility: round-4 whole-word matching keeps real hits refused', () => {
  it.each([
    'https://shop.com/profile',
    'https://shop.com/en/profile',
    'https://shop.com/profile.php',
    'https://shop.com/my-profile',
    'https://shop.com/orders',
    'https://shop.com/order-history',
    'https://shop.com/orders.php',
    'https://shop.com/invite',
    'https://shop.com/invitations',
    'https://shop.com/p/1234567890123',
    'https://shop.com/?order=1',
    'https://shop.com/?key=1',
    'https://shop.com/?Key=1',
    'https://shop.com/?user_email=a%40b.c',
    'https://shop.com/?apiKey=1',
    'https://shop.com/?access_token=1',
    'https://shop.com/?accesstoken=1',
    'https://shop.com/?authcode=1',
    'https://shop.com/?jsessionid=1',
  ])('%s', (url) => {
    expect(check(url).eligible).toBe(false);
  });
});

describe('checkUrlEligibility: order and invite flows stay refused (PRD 5a)', () => {
  it.each([
    // WooCommerce
    'https://shop.com/checkout/order-received/4821/',
    'https://shop.com/checkout/order-received/4821/?key=wc_order_abc',
    'https://shop.com/order-received/4821',
    'https://shop.com/my-account/view-order/12345/',
    'https://shop.com/view-order/12345',
    // Magento
    'https://shop.com/sales/order/view/order_id/123/',
    'https://shop.com/sales/order/history/',
    'https://shop.com/checkout/onepage/success/',
    // Shopify
    'https://shop.com/account/orders',
    'https://shop.com/account/orders/8f3a1c9e0b7d4e2a9c1d5f6a7b8c9d0e',
    'https://shop.com/orders/8f3a1c9e0b7d4e2a9c1d5f6a7b8c9d0e',
    'https://shop.com/12345/orders/8f3a1c9e0b7d4e2a9c1d5f6a7b8c9d0e/authenticate',
    // generic
    'https://shop.com/order-confirmation/99',
    'https://shop.com/order-status',
    'https://shop.com/order-details/99',
    'https://shop.com/orders/4821',
    'https://shop.com/thank-you/4821',
    'https://shop.com/thankyou?order=4821',
    'https://shop.com/invite-friends',
    'https://shop.com/invite-a-friend',
  ])('%s is refused', (url) => {
    expect(check(url).eligible).toBe(false);
  });

  it.each([
    'https://shop.com/pages/how-to-order',
    'https://shop.com/collections/all?orderby=price',
    'https://shop.com/collections/all?gclid=Cj0KCQiAx9a8BhCeARIsAIXsZpYkQ7mT1n2o3p4q5r6s',
    'https://shop.com/?fbclid=IwAR2fE5gH7jK9mN2pQ4rS6tU8vW0xY1zA3bC5dE7fG9hI1jK3lM5nO7pQ9',
    'https://shop.com/blog/how-to-invite-guests',
  ])('%s stays eligible', (url) => {
    expect(check(url)).toEqual({ url, eligible: true, reasons: [] });
  });
});
