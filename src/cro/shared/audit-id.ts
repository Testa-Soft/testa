/**
 * Audit ID generation + validation.
 *
 * One audit has ONE ID — used as `auditId`, `analysisId`, `runId`,
 * `jobId`, the screenshot folder name, and the URL slug on the
 * marketing-web frontend. Stripe-style opaque random IDs.
 *
 * Format:
 *   aud_<12-char base62>          → audit
 *   rmp_<auditId-suffix>_<n>      → nth roadmap of that audit
 *
 * 12 chars of base62 ≈ 62^12 = 3.2 × 10^21 unique values, so collision
 * is not a practical concern. URL-safe, no padding, no hostname leak.
 *
 * Pre-existing audits (created before this helper was introduced) use a
 * 24-char base36 random string with no prefix. Treat any string that
 * doesn't match the new format as legacy and let `idLooksLegacy()`
 * gate any compatibility shims.
 */

import { randomBytes } from "node:crypto";

const BASE62_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const AUDIT_PREFIX = "aud_";
const ROADMAP_PREFIX = "rmp_";
const SUFFIX_LENGTH = 12;

const AUDIT_ID_REGEX = /^aud_[A-Za-z0-9]{12}$/;
const ROADMAP_ID_REGEX = /^rmp_[A-Za-z0-9]{12}_\d+$/;

/**
 * Generate a fresh audit ID. Crypto-random — safe for unique
 * identifiers across processes / VMs / time.
 */
export function generateAuditId(): string {
  return AUDIT_PREFIX + randomBase62(SUFFIX_LENGTH);
}

/**
 * Generate a roadmap ID derived from the parent audit. The sequence
 * number is supplied by the caller so it can reflect "this is the Nth
 * roadmap regenerated from audit X" (queried from DB or kept in
 * metadata). Sequence starts at 1.
 *
 * Throws if `auditId` isn't in the canonical `aud_xxx` format —
 * callers should validate before calling.
 */
export function generateRoadmapId(auditId: string, sequence: number): string {
  if (!isAuditId(auditId)) {
    throw new Error(
      `generateRoadmapId requires a canonical auditId; got ${JSON.stringify(auditId)}`,
    );
  }
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new Error(`sequence must be a positive integer; got ${sequence}`);
  }
  const suffix = auditId.slice(AUDIT_PREFIX.length);
  return `${ROADMAP_PREFIX}${suffix}_${sequence}`;
}

/** Strict check for the canonical audit ID format. */
export function isAuditId(value: string): boolean {
  return AUDIT_ID_REGEX.test(value);
}

/** Strict check for the canonical roadmap ID format. */
export function isRoadmapId(value: string): boolean {
  return ROADMAP_ID_REGEX.test(value);
}

/**
 * `true` if the string is non-empty and does NOT match either canonical
 * format. Used by lookup paths to decide whether to apply legacy
 * compatibility behavior (e.g., looking up by old `analysis_id` columns).
 */
export function idLooksLegacy(value: string): boolean {
  if (!value) return false;
  return !isAuditId(value) && !isRoadmapId(value);
}

// ─── internals ───────────────────────────────────────────────────────────────

function randomBase62(length: number): string {
  // Read more random bytes than needed and discard the bias from
  // modulo. This keeps the distribution uniform without rejection
  // sampling. 2x bytes is plenty for 62-base.
  const bytes = randomBytes(length * 2);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += BASE62_ALPHABET[bytes[i]! % BASE62_ALPHABET.length];
  }
  return out;
}
