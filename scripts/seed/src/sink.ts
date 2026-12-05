/**
 * Where simulated events go:
 *  - `clickhouse`: straight INSERTs (local dev; no ingest pipeline involved);
 *  - `ingest`: the collector's HMAC `/_ingest`, i.e. the real pipeline (Redis
 *    stream → consumer → ClickHouse), as the edge worker would send them.
 */

import type { EnrichedEvent } from '@testa-platform/shared-types';
import { itemRowsFromEvent, rowFromEvent } from '../../../apps/collector/src/db/row-mapper.ts';
import type { WireEvent } from '../../e2e/cross/shared/f1-wire.ts';
import { ingestEvents } from '../../e2e/cross/shared/ingest-client.ts';
import { type ChConfig, insertJsonRows, queryRows } from './clickhouse.ts';

export type Sink = (batch: readonly EnrichedEvent[]) => Promise<void>;

/** Live customer collectors: the seeder never sends to them. */
export const PRODUCTION_HOSTS: readonly string[] = [
  'config.testa-soft.tech',
  'testa-collector.fly.dev',
];

export function assertNotProduction(url: string): void {
  const host = new URL(url).hostname;
  if (PRODUCTION_HOSTS.includes(host)) {
    throw new Error(`refusing to seed the production collector (${host})`);
  }
}

export const clickhouseSink =
  (cfg: ChConfig): Sink =>
  async (batch) => {
    await insertJsonRows(cfg, 'events', batch.map(rowFromEvent));
    await insertJsonRows(cfg, 'event_items', batch.flatMap(itemRowsFromEvent));
  };

/** Events allowed in the Redis stream before the sink waits for the consumer. */
export const MAX_IN_FLIGHT = 5_000;

/**
 * Purchases are deduplicated by event_id for 10 minutes, so re-ingesting the
 * same spec right after `--replace` would silently lose orders: fail instead.
 *
 * `drain(sent)` is awaited after every batch with the running total sent: it
 * must wait until ClickHouse holds at least `sent - MAX_IN_FLIGHT` rows. Without
 * it the seeder outruns the consumer and the stream backlog fills Redis (a
 * 512 MB staging Redis was OOM-killed this way).
 */
export function ingestSink(
  collectorUrl: string,
  secret: string,
  drain: (sent: number) => Promise<void>,
): Sink {
  assertNotProduction(collectorUrl);
  let sent = 0;
  return async (batch) => {
    const res = await ingestEvents(collectorUrl, secret, batch as unknown as WireEvent[]);
    sent += batch.length;
    if (res.deduplicated > 0) {
      throw new Error(
        `collector deduplicated ${res.deduplicated} events (same event ids within 10 min): wait 10 minutes or change the spec seed`,
      );
    }
    await drain(sent);
  };
}

/** Ingest is asynchronous: wait until the experiment's rows are all in ClickHouse. */
export async function waitForRows(
  cfg: ChConfig,
  projectId: number,
  experimentId: number,
  expected: number,
  timeoutMs = 300_000,
): Promise<void> {
  if (expected <= 0) return;
  const deadline = Date.now() + timeoutMs;
  const sql = `SELECT count() AS n FROM events
    WHERE project_id = ${Math.trunc(projectId)} AND has(exp_ids, ${Math.trunc(experimentId)})`;
  let seen = 0;
  while (Date.now() < deadline) {
    const [row] = await queryRows<{ n: string }>(cfg, sql);
    seen = Number(row?.n ?? 0);
    if (seen >= expected) return;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error(`timed out: ${seen}/${expected} events of experiment ${experimentId} landed`);
}
