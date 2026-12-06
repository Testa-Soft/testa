import { describe, expect, it } from 'vitest';
import { isAuthSubresource } from '../../../../src/workflows/funnel-crawl/entry/subresource-safety.js';

const O = 'https://shop.example.com';

describe('isAuthSubresource', () => {
  it.each([
    '/_next/static/css/6d1b5ab1c1fc4c8a.css',
    '/_next/static/chunks/main-app-b7f8c9a0d1e2f3a4.js',
    '/_next/static/aB3dE5gH7jK9mN2pQ4/_buildManifest.js',
    '/main.3f2a1b4c5d6e7f8a.js',
    '/styles.css?dpl=dpl_8Fk2mQ9xLw3NvTz7RbYc',
    '/static/media/hero.8f3a2b1c.webp',
    '/api/products.json',
  ])('allows %s', (path) => {
    expect(isAuthSubresource(O + path)).toBe(false);
  });

  it.each([
    '/login',
    '/logout',
    '/account/avatar.png',
    '/accounts/me',
    '/api/auth/session',
    '/oauth/token',
    '/sign-in',
    '/log_out',
    '/%2561ccount/x',
    '/wp-admin/x.js',
  ])('blocks %s', (path) => {
    expect(isAuthSubresource(O + path)).toBe(true);
  });
});
