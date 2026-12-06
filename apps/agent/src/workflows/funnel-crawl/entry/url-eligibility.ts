/**
 * URL eligibility for crawling real visitor URLs (PRD 008 §5a / §8).
 *
 * Pure, no I/O. A URL taken from client traffic may be opened by the agent only
 * if enough distinct visitors saw it (so it is a real, shared page and not one
 * person's private URL) and it does not look like an account, auth, order or
 * token-bearing page. The check is deliberately conservative: a false refusal
 * only means one page is not snapshotted, a false accept could open a private
 * page (a password-reset link, an order confirmation).
 */

export type IneligibleReason =
  | 'invalid_url'
  | 'not_http'
  | 'has_credentials'
  | 'denylisted_segment'
  | 'token_like_segment'
  | 'sensitive_query'
  | 'unknown_visitors'
  | 'too_few_visitors';

export interface EligibilityOptions {
  /** Distinct visitors seen on each URL (key: the URL as passed to the check). */
  readonly distinctVisitors: Readonly<Record<string, number>>;
  /** Minimum distinct visitors (inclusive) for a URL to be eligible. */
  readonly minDistinctVisitors: number;
}

export interface EligibilityResult {
  readonly url: string;
  readonly eligible: boolean;
  readonly reasons: readonly IneligibleReason[];
}

/** Word tokens that mark account / auth / transactional pages. */
const DENY_TOKENS: ReadonlySet<string> = new Set([
  'account',
  'accounts',
  'login',
  'logout',
  'signin',
  'signout',
  'reset',
  'token',
  'tokens',
  'verify',
  'verification',
  'order',
  'orders',
  'confirmation',
  'thankyou',
  'unsubscribe',
  'invoice',
  'invoices',
  'password',
  'receipt',
  'auth',
  'oauth',
]);

/** Two-token phrases whose parts are not denied on their own. */
const DENY_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['log', 'in'],
  ['log', 'out'],
  ['sign', 'in'],
  ['sign', 'out'],
  ['thank', 'you'],
];

/** Query parameter names that carry secrets or identity. */
const SENSITIVE_PARAMS = new Set([
  'token',
  'access_token',
  'id_token',
  'key',
  'api_key',
  'apikey',
  'code',
  'session',
  'sessionid',
  'sid',
  'auth',
  'signature',
  'sig',
  'hash',
  'otp',
  'email',
  'password',
  'reset',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function segmentTokens(segment: string): string[] {
  return segment
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

function hasDeniedWord(tokens: readonly string[]): boolean {
  if (tokens.some((t) => DENY_TOKENS.has(t))) return true;
  return DENY_PAIRS.some(([a, b]) => tokens.some((t, i) => t === a && tokens[i + 1] === b));
}

/**
 * True when a path segment looks like a random token / id rather than a
 * human-readable slug: a UUID, or any word-piece of 16+ characters that mixes
 * digits or letter case, or a long run of digits. Long lowercase slugs made of
 * real words (`how-to-improve-your-conversion-rate`) are not token-like.
 */
export function looksLikeToken(segment: string): boolean {
  if (UUID_RE.test(segment)) return true;
  return segment.split(/[-_.]+/).some((piece) => {
    if (/^\d{9,}$/.test(piece)) return true;
    if (piece.length < 16 || !/^[A-Za-z0-9]+$/.test(piece)) return false;
    const hasDigit = /\d/.test(piece);
    const mixedCase = /[a-z]/.test(piece) && /[A-Z]/.test(piece);
    return hasDigit || mixedCase;
  });
}

export function checkUrlEligibility(url: string, options: EligibilityOptions): EligibilityResult {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { url, eligible: false, reasons: ['invalid_url'] };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { url, eligible: false, reasons: ['not_http'] };
  }

  const reasons: IneligibleReason[] = [];

  if (parsed.username !== '' || parsed.password !== '') reasons.push('has_credentials');

  const segments = parsed.pathname
    .split('/')
    .filter((s) => s.length > 0)
    .map(safeDecode);
  if (segments.some((s) => hasDeniedWord(segmentTokens(s)))) reasons.push('denylisted_segment');
  if (segments.some(looksLikeToken)) reasons.push('token_like_segment');

  for (const name of parsed.searchParams.keys()) {
    if (SENSITIVE_PARAMS.has(name.toLowerCase())) {
      reasons.push('sensitive_query');
      break;
    }
  }

  const visitors = options.distinctVisitors[url];
  if (visitors === undefined || !Number.isFinite(visitors)) {
    reasons.push('unknown_visitors');
  } else if (visitors < options.minDistinctVisitors) {
    reasons.push('too_few_visitors');
  }

  return { url, eligible: reasons.length === 0, reasons };
}

/**
 * Same checks without the visitor threshold, for a URL reached by redirect
 * (there is no visitor count for it, but it must still not be an auth or
 * account page).
 */
export function checkUrlSafety(url: string): EligibilityResult {
  return checkUrlEligibility(url, {
    distinctVisitors: { [url]: Number.MAX_SAFE_INTEGER },
    minDistinctVisitors: 0,
  });
}
