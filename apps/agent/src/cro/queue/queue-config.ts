/**
 * Queue topology for the durable inbox worker.
 *
 * Each queue owns a disjoint set of job `type`s and its own concurrency cap.
 * Keeping crawl and analysis separate means a burst of browser-heavy crawls
 * can't starve LLM-heavy analysis jobs (and vice versa), and each cap can be
 * tuned to its own bottleneck — Chromium memory for crawl, provider token
 * limits for analysis.
 */

import { QUEUE } from '../../config.js';

export interface QueueDef {
  /** Human-readable queue name (logs, advisory-lock key). */
  readonly name: string;
  /** Job `type` values routed to this queue. */
  readonly types: readonly string[];
  /** Max jobs of these types allowed in `running` at once. */
  readonly cap: number;
}

/**
 * Build the queue list from current config. A function (not a constant) so
 * the caps reflect env at construction time and tests can read fresh values.
 *
 * The `crawl` queue is defined ahead of its producers: standalone crawls are
 * still fire-and-forget today, so it stays empty until crawl jobs are enqueued
 * as `type: "crawl"`. Concurrent Chromium is meanwhile bounded by the browser
 * gate (see src/ai/browser-gate.ts).
 */
export function getQueues(): QueueDef[] {
  return [
    { name: 'analysis', types: ['audit', 'roadmap'], cap: QUEUE.analysisConcurrency },
    { name: 'crawl', types: ['crawl'], cap: QUEUE.crawlConcurrency },
  ];
}
