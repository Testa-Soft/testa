/**
 * Pino transport that ships log lines to the Datadog HTTP intake.
 *
 * Runs in a worker thread (started by pino's transport plumbing). Reads
 * NDJSON pino lines from stdin, buffers them, and POSTs batches to:
 *
 *   POST https://http-intake.logs.{site}/api/v2/logs
 *   Headers: DD-API-KEY, Content-Type: application/json
 *
 * Batches flush on whichever comes first:
 *   - {DD_LOG_BATCH_SIZE} log lines (default 50)
 *   - {DD_LOG_FLUSH_INTERVAL_MS} elapsed (default 5000)
 *   - process exit (best-effort drain)
 *
 * Each log line is enriched with `service`, `ddsource`, `hostname`, `ddtags`
 * so Datadog log search facets work out of the box.
 *
 * Failures are swallowed (logging the logger pipeline would loop). Drop
 * counts are surfaced via stderr — visible in Fly's `fly logs`.
 */

import build from "pino-abstract-transport";
import os from "node:os";

interface Options {
  readonly apiKey: string;
  readonly site: string;
  readonly service: string;
  readonly env: string;
  readonly version: string;
  readonly batchSize?: number;
  readonly flushIntervalMs?: number;
}

interface PinoLogLine {
  readonly level?: number;
  readonly time?: number;
  readonly msg?: string;
  readonly module?: string;
  readonly [key: string]: unknown;
}

const PINO_LEVEL_TO_DD: Record<number, string> = {
  10: "trace",
  20: "debug",
  30: "info",
  40: "warning",
  50: "error",
  60: "critical",
};

export default async function (opts: Options) {
  const batchSize = opts.batchSize ?? 50;
  const flushIntervalMs = opts.flushIntervalMs ?? 5000;
  const intakeUrl = `https://http-intake.logs.${opts.site}/api/v2/logs`;
  const hostname = os.hostname();
  const ddtags = `env:${opts.env},service:${opts.service},version:${opts.version}`;

  let buffer: Record<string, unknown>[] = [];
  let dropped = 0;
  let timer: NodeJS.Timeout | null = null;

  async function flush() {
    if (buffer.length === 0) return;
    const batch = buffer;
    buffer = [];

    try {
      const res = await fetch(intakeUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "DD-API-KEY": opts.apiKey,
        },
        body: JSON.stringify(batch),
      });
      if (!res.ok) {
        dropped += batch.length;
        process.stderr.write(
          `[dd-log-transport] intake responded ${res.status} — dropped ${batch.length} (total dropped: ${dropped})\n`,
        );
      }
    } catch (err) {
      dropped += batch.length;
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[dd-log-transport] intake POST failed: ${msg} — dropped ${batch.length} (total dropped: ${dropped})\n`,
      );
    }
  }

  function scheduleFlush() {
    if (timer) return;
    timer = setTimeout(async () => {
      timer = null;
      await flush();
    }, flushIntervalMs);
    // Don't keep the worker alive for the timer alone.
    timer.unref?.();
  }

  return build(
    async (source) => {
      for await (const line of source) {
        const log = line as PinoLogLine;

        // Datadog expects ISO timestamps; pino emits epoch ms.
        const isoTime = log.time
          ? new Date(log.time).toISOString()
          : new Date().toISOString();
        const ddLevel = PINO_LEVEL_TO_DD[log.level ?? 30] ?? "info";

        const enriched: Record<string, unknown> = {
          ...log,
          timestamp: isoTime,
          status: ddLevel,
          message: log.msg ?? "",
          ddsource: "nodejs",
          service: opts.service,
          hostname,
          ddtags: log.module ? `${ddtags},module:${log.module}` : ddtags,
        };

        buffer.push(enriched);
        if (buffer.length >= batchSize) {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          await flush();
        } else {
          scheduleFlush();
        }
      }
    },
    {
      async close() {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        await flush();
      },
    },
  );
}
