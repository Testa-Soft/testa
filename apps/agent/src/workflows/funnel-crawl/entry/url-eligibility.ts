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
  | 'sensitive_fragment'
  | 'session_id_in_path'
  | 'unknown_visitors'
  | 'too_few_visitors';

/**
 * Least number of distinct visitors a page must have had before the agent may
 * open it (PRD 008 section 5a). Enforced by `crawl()` whatever the caller asks
 * for: a smaller or non-finite `minDistinctVisitors` is raised to this.
 */
export const MIN_DISTINCT_VISITORS_FLOOR = 20;

/** `options` with `minDistinctVisitors` raised to the floor (NaN and below-floor values included). */
export function withVisitorFloor(options: EligibilityOptions): EligibilityOptions {
  const requested = options.minDistinctVisitors;
  const effective = Number.isFinite(requested)
    ? Math.max(MIN_DISTINCT_VISITORS_FLOOR, requested)
    : MIN_DISTINCT_VISITORS_FLOOR;
  return { ...options, minDistinctVisitors: effective };
}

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

/** Whole word tokens that mark account / auth / transactional pages. */
const DENY_TOKENS: ReadonlySet<string> = new Set([
  'reset',
  'auth',
  'oauth',
  'admin',
  'receipt',
  'receipts',
  'thankyou',
  'invoices',
  'onepage',
]);

/**
 * Token stems: a path token that starts with one of these is denied
 * (`accounts`, `loginpage`, `confirmation`, `verify-email`, `orderhistory`).
 * `NOT_DENIED_PREFIX` lists real words that share a stem (`accounting`).
 */
const DENY_STEMS: readonly string[] = [
  'account',
  'login',
  'logout',
  'signin',
  'signout',
  'password',
  'verif',
  'confirm',
  'activat',
  'unsubscri',
  'invoice',
  'token',
];

/**
 * Words that are real, harmless words inside a longer slug (`low-profile-sneakers`,
 * `wedding-invitations`, `how-to-order`). Denied only when they are the whole
 * path segment (`/profile`, `/orders`, `/orders.php`, `/invite`) or part of a
 * known compound (`DENY_COMPOUNDS`).
 */
const WHOLE_SEGMENT_STEMS: readonly string[] = ['profile', 'order', 'invit'];
const NOT_DENIED_PREFIX: readonly string[] = ['accounting', 'accountant', 'ordering'];

/** Compounds denied wherever they appear inside a token (`myaccount`, `forgotpassword`). */
const DENY_COMPOUNDS: readonly string[] = [
  'myaccount',
  'forgotpassword',
  'resetpassword',
  'passwordreset',
  'changepassword',
  'newpassword',
  'ordersummary',
  'orderstatus',
  'orderconfirm',
  'orderdetail',
  'ordertracking',
  'trackorder',
  'myorder',
  'yourorder',
  'adminlogin',
  'wplogin',
  'orderhistory',
  'orderreceived',
  'vieworder',
  'ordercomplete',
  'ordersuccess',
  'orderplaced',
  'invitefriend',
  'inviteafriend',
  'myprofile',
  'editprofile',
  'userprofile',
  'yourprofile',
  'profilesettings',
];

/** Two-token phrases whose parts are not denied on their own. */
const DENY_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['log', 'in'],
  ['log', 'out'],
  ['sign', 'in'],
  ['sign', 'out'],
  ['thank', 'you'],
  ['wp', 'admin'],
];

/**
 * Query parameter names denied when one of their word parts equals one of
 * these (names are split on separators and camelCase: `reset_token`,
 * `resetToken`). Whole parts only, so `orderby`, `keyword`, `guide` and
 * `author` are fine while `order_id`, `key`, `uid` and `auth` are not.
 */
const SENSITIVE_PARAM_PARTS: ReadonlySet<string> = new Set([
  'token',
  'email',
  'uid',
  'order',
  'session',
  'auth',
  'key',
  'password',
  'code',
  'signature',
  'otp',
  'reset',
]);
/** Parts that are also denied as the suffix of one word (`apikey`-style compounds are listed exactly). */
const SUFFIX_DENIED_PARTS: readonly string[] = ['token', 'email', 'password', 'session'];
/** Ad-platform click ids: long random-looking values that are not secrets. */
const AD_CLICK_PARAMS: ReadonlySet<string> = new Set(['gclid', 'fbclid']);
/** Whole-name matches: short names and run-together compounds. */
const SENSITIVE_PARAM_EXACT: ReadonlySet<string> = new Set([
  'sid',
  'sig',
  'hash',
  'pwd',
  'sessid',
  'sessionid',
  'jsessionid',
  'phpsessid',
  'apikey',
  'authcode',
  'authkey',
  'secretkey',
]);

/** Fragment fragments that carry credentials (OAuth implicit flow, recovery links). */
const SENSITIVE_FRAGMENT_PARTS: readonly string[] = ['token', 'code=', 'key=', 'type=recovery'];

/** Session ids in path params or the path itself (`;jsessionid=…`). */
const SESSION_PATH_RE = /(^|[;/?&])(jsessionid|phpsessid|sessionid|sid)(=|$)/i;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DECODE_ROUNDS = 6;

/** Decode percent-escapes repeatedly until stable (`%252F` -> `%2F` -> `/`). */
export function decodeUntilStable(value: string): string {
  let current = value;
  for (let i = 0; i < MAX_DECODE_ROUNDS; i++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return current;
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

function segmentTokens(segment: string): string[] {
  return segment
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

function tokenDenied(token: string): boolean {
  if (DENY_TOKENS.has(token)) return true;
  if (NOT_DENIED_PREFIX.some((p) => token.startsWith(p))) return false;
  return DENY_STEMS.some((stem) => token.startsWith(stem));
}

/** `profile.php` -> `profile`: a file extension does not make a segment a compound slug. */
function withoutExtension(segment: string): string {
  return segment.replace(/\.[a-z0-9]{1,5}$/i, '');
}

function isWholeSegmentWord(segment: string): boolean {
  const tokens = segmentTokens(withoutExtension(segment));
  const only = tokens.length === 1 ? tokens[0] : undefined;
  if (only === undefined) return false;
  if (NOT_DENIED_PREFIX.some((p) => only.startsWith(p))) return false;
  return WHOLE_SEGMENT_STEMS.some((stem) => only.startsWith(stem));
}

function segmentDenied(segment: string): boolean {
  const tokens = segmentTokens(segment);
  const joined = tokens.join('');
  if (DENY_COMPOUNDS.some((c) => joined.includes(c))) return true;
  if (tokens.some(tokenDenied)) return true;
  // Invite flows (`invite-friends`) start with the verb; `how-to-invite-guests` does not.
  if (tokens[0] === 'invite') return true;
  if (isWholeSegmentWord(segment)) return true;
  return DENY_PAIRS.some(([a, b]) => tokens.some((t, i) => t === a && tokens[i + 1] === b));
}

/** A piece of 12+ letters+digits (or 16+ with mixed case) looks like a secret, not a word. */
function mixedPiece(piece: string, minLength: number): boolean {
  if (piece.length < minLength || !/^[A-Za-z0-9]+$/.test(piece)) return false;
  return /[A-Za-z]/.test(piece) && /\d/.test(piece);
}

/**
 * True when a path segment looks like a random token / id rather than a
 * human-readable slug: a UUID, or any word-piece of 16+ characters that mixes
 * digits or letter case, or a very long run of digits (13+; shorter numeric ids such as product and
 * listing ids are ordinary page URLs). Long lowercase slugs made of
 * real words (`how-to-improve-your-conversion-rate`) are not token-like.
 */
export function looksLikeToken(segment: string): boolean {
  if (UUID_RE.test(segment)) return true;
  return segment.split(/[-_.]+/).some((piece) => {
    if (/^\d{13,}$/.test(piece)) return true;
    if (piece.length < 16 || !/^[A-Za-z0-9]+$/.test(piece)) return false;
    const hasDigit = /\d/.test(piece);
    const mixedCase = /[a-z]/.test(piece) && /[A-Z]/.test(piece);
    return hasDigit || mixedCase;
  });
}

/** Query values (12+ characters mixing letters and digits) are treated as secrets. */
export function looksLikeTokenValue(value: string): boolean {
  return value.split(/[-_.\s]+/).some((piece) => mixedPiece(piece, 12));
}

function paramParts(name: string): string[] {
  return name
    .split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/)
    .map((p) => p.toLowerCase())
    .filter((p) => p.length > 0);
}

function sensitiveParamName(name: string): boolean {
  if (SENSITIVE_PARAM_EXACT.has(name.toLowerCase())) return true;
  return paramParts(name).some(
    (part) =>
      SENSITIVE_PARAM_PARTS.has(part) ||
      SENSITIVE_PARAM_EXACT.has(part) ||
      SUFFIX_DENIED_PARTS.some((s) => part.endsWith(s)),
  );
}

function sensitiveQuery(parsed: URL): boolean {
  for (const [rawName, rawValue] of parsed.searchParams) {
    const name = decodeUntilStable(rawName);
    // Campaign and ad-click ids are public marketing labels whatever their value looks like.
    const lowered = name.toLowerCase();
    if (lowered.startsWith('utm_') || AD_CLICK_PARAMS.has(lowered)) continue;
    if (sensitiveParamName(name)) return true;
    if (looksLikeTokenValue(decodeUntilStable(rawValue))) return true;
  }
  return false;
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

  const decodedPath = decodeUntilStable(parsed.pathname);
  const segments = decodedPath.split(/[/;]/).filter((seg) => seg.length > 0);
  if (SESSION_PATH_RE.test(decodedPath)) reasons.push('session_id_in_path');
  if (segments.some(segmentDenied)) reasons.push('denylisted_segment');
  if (segments.some(looksLikeToken)) reasons.push('token_like_segment');

  if (sensitiveQuery(parsed)) reasons.push('sensitive_query');

  const fragment = decodeUntilStable(parsed.hash.replace(/^#/, '')).toLowerCase();
  if (SENSITIVE_FRAGMENT_PARTS.some((part) => fragment.includes(part))) {
    reasons.push('sensitive_fragment');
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
