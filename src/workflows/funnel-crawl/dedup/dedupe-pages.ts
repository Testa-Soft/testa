/**
 * Core visual dedup logic — pure function, no framework dependency.
 *
 * Reads full-page JPEG files from disk, computes dHash for each, and removes
 * pages whose hash is within {@link SIMILARITY_THRESHOLD} Hamming distance
 * of an already-kept page. First occurrence wins.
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
}

/**
 * Deduplicate pages by visual similarity of their full-page screenshots.
 *
 * @param pages - Raw pages from the crawl step (must have `fullPageScreenshotAbsolutePath`)
 * @param threshold - Max Hamming distance to consider "duplicate" (default: {@link SIMILARITY_THRESHOLD})
 * @returns Kept pages (re-sequenced) and removed pages with match info
 */
export async function dedupePages(
  pages: readonly RawPageRecord[],
  threshold: number = SIMILARITY_THRESHOLD,
): Promise<DedupeResult> {
  if (pages.length === 0) {
    return { kept: [], removed: [] };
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
  const removed: { page: RawPageRecord; duplicateOf: number }[] = [];

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i]!;
    const hash = hashes[i]!;

    let isDuplicate = false;
    for (let k = 0; k < keptHashes.length; k++) {
      if (hammingDistance(hash, keptHashes[k]!) <= threshold) {
        removed.push({ page, duplicateOf: kept[k]!.seq });
        isDuplicate = true;
        break;
      }
    }

    if (!isDuplicate) {
      kept.push(page);
      keptHashes.push(hash);
    }
  }

  // Re-sequence kept pages starting from 1
  const resequenced: RawPageRecord[] = kept.map((page, idx) => ({
    ...page,
    seq: idx + 1,
  }));

  return { kept: resequenced, removed };
}
