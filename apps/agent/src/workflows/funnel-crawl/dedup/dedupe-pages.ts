/**
 * Core visual dedup logic — pure function, no framework dependency.
 *
 * Reads full-page JPEG files from disk, computes dHash for each, and removes
 * pages whose hash is within the active Hamming-distance threshold of an
 * already-kept page. First occurrence wins.
 *
 * The threshold is **dynamic by default** — when the caller passes
 * `maxPages` (the page-cap budget the crawl was allowed), dedup stays
 * loose while we have headroom and only ramps up as the budget fills.
 * This mirrors the existing quiz-thinning policy in heuristic-crawl-loop
 * (see crawler-invariants R16): aggressive collapse is a last-resort
 * tradeoff to free slots, not the default.
 *
 * Without `maxPages`, the legacy fixed threshold is used so existing
 * callers and tests behave unchanged.
 */
import { readFile } from "node:fs/promises";
import type { RawPageRecord } from "../schemas.js";
import {
  computeDHash,
  hammingDistance,
  SIMILARITY_THRESHOLD,
} from "./dhash.js";

export interface DedupeResult {
  /** Pages that survived dedup, re-sequenced starting from 1. */
  readonly kept: readonly RawPageRecord[];
  /** Pages removed as visual duplicates, with the seq of the page they matched. */
  readonly removed: readonly {
    readonly page: RawPageRecord;
    readonly duplicateOf: number;
  }[];
  /** The Hamming threshold actually used — useful for logging / diagnostics. */
  readonly thresholdUsed: number;
}

export interface DedupeOptions {
  /** Hard override — when provided, ramping logic is skipped. */
  readonly threshold?: number;
  /**
   * Page-cap budget the crawl was allowed (e.g. 50). When provided,
   * threshold ramps based on how full the crawl ended up:
   *   <50% full → 4   (only near-identical collapses)
   *   <70%      → 7
   *   <90%      → 10  (legacy default)
   *   ≥90%      → 14  (aggressive — free slots near the cap)
   */
  readonly maxPages?: number;
}

/**
 * Tier table for budget-aware deduplication. Kept as data so it's easy
 * to tune without re-reading the function.
 *
 * Each entry: `[upperBoundFraction, hammingThreshold]`. The first entry
 * whose fraction the crawl falls under wins. The last entry is the floor.
 */
const DEDUP_TIERS: ReadonlyArray<readonly [number, number]> = [
  [0.5, 4],
  [0.7, 7],
  [0.9, 10],
  [Infinity, 14],
];

/**
 * Pick the Hamming threshold for a given (kept-pages, budget) pair.
 * Exported so callers / tests can interrogate the same logic dedupePages
 * applies internally.
 */
export function chooseDedupThreshold(
  pageCount: number,
  maxPages: number,
): number {
  if (maxPages <= 0 || !Number.isFinite(maxPages)) {
    return SIMILARITY_THRESHOLD;
  }
  const fraction = pageCount / maxPages;
  for (const [upper, threshold] of DEDUP_TIERS) {
    if (fraction < upper) return threshold;
  }
  return SIMILARITY_THRESHOLD;
}

/**
 * Deduplicate pages by visual similarity of their full-page screenshots.
 *
 * @param pages - Raw pages from the crawl step (must have `fullPageScreenshotAbsolutePath`)
 * @param options - Either an explicit `threshold`, a `maxPages` budget for
 *   dynamic ramping, or both. When neither is provided, falls back to the
 *   legacy {@link SIMILARITY_THRESHOLD} constant.
 *
 *   For backwards compatibility, the second arg can also be a plain number
 *   (legacy threshold-only signature) — older call sites and tests don't
 *   need to change.
 * @returns Kept pages (re-sequenced) and removed pages with match info
 */
export async function dedupePages(
  pages: readonly RawPageRecord[],
  options: DedupeOptions | number = {},
): Promise<DedupeResult> {
  const opts: DedupeOptions =
    typeof options === "number" ? { threshold: options } : options;

  const threshold =
    opts.threshold ??
    (opts.maxPages !== undefined
      ? chooseDedupThreshold(pages.length, opts.maxPages)
      : SIMILARITY_THRESHOLD);

  if (pages.length === 0) {
    return { kept: [], removed: [], thresholdUsed: threshold };
  }

  // Compute dHash for every page in parallel
  const hashes = await Promise.all(
    pages.map(async (page) => {
      const buf = await readFile(page.fullPageScreenshotAbsolutePath);
      return computeDHash(buf);
    }),
  );

  const kept: RawPageRecord[] = [];
  const keptHashes: bigint[] = [];
  const keptUrls: string[] = [];
  const removed: { page: RawPageRecord; duplicateOf: number }[] = [];

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i]!;
    const hash = hashes[i]!;

    let isDuplicate = false;
    for (let k = 0; k < keptHashes.length; k++) {
      // URL guard: pages with distinct URLs are NEVER deduped against
      // each other, even when their screenshots look near-identical.
      // Quiz funnels (`?question=2` vs `?question=4`) and SPA-route
      // changes are valuable separate states even when the layout is
      // visually identical — the dHash check is a fallback for cases
      // where the same URL is captured twice (rare).
      if (keptUrls[k] !== page.url) continue;
      if (hammingDistance(hash, keptHashes[k]!) <= threshold) {
        removed.push({ page, duplicateOf: kept[k]!.seq });
        isDuplicate = true;
        break;
      }
    }

    if (!isDuplicate) {
      kept.push(page);
      keptHashes.push(hash);
      keptUrls.push(page.url);
    }
  }

  // Re-sequence kept pages starting from 1
  const resequenced: RawPageRecord[] = kept.map((page, idx) => ({
    ...page,
    seq: idx + 1,
  }));

  return { kept: resequenced, removed, thresholdUsed: threshold };
}
