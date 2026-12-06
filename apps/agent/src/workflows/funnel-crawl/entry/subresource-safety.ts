/**
 * Safety rule for same-site subresources (CSS, JS, images, XHR) in pages mode.
 *
 * Page URLs get the strict eligibility heuristics (token-like segments etc.),
 * but those would block every hashed build asset (`/_next/static/css/6d1b….css`,
 * `main.3f2a….js`, `?dpl=dpl_…`) and leave the captured page unstyled. A
 * subresource is only refused when its path names an obvious auth or account
 * endpoint, as whole word tokens.
 */
import { decodeUntilStable } from './url-eligibility.js';

const AUTH_PATH_TOKENS: ReadonlySet<string> = new Set([
  'login',
  'logout',
  'signin',
  'signout',
  'signup',
  'account',
  'accounts',
  'myaccount',
  'oauth',
  'auth',
  'password',
  'admin',
]);

/** Adjacent-token phrases (`log-in`, `sign-out`). */
const AUTH_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['log', 'in'],
  ['log', 'out'],
  ['sign', 'in'],
  ['sign', 'out'],
  ['sign', 'up'],
];

/** True when a subresource URL must not be fetched (auth/account/logout path). */
export function isAuthSubresource(url: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return true;
  }
  const tokens = decodeUntilStable(pathname)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
  if (tokens.some((t) => AUTH_PATH_TOKENS.has(t))) return true;
  return tokens.some((t, i) => AUTH_PAIRS.some(([a, b]) => t === a && tokens[i + 1] === b));
}
