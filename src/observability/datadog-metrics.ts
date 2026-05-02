/**
 * Agentless Datadog metrics client.
 *
 * Buffers metric points in-process and POSTs them in batches to Datadog's
 * v2 metrics intake on a fixed interval. No agent or DogStatsD socket
 * required — works directly from a Fly VM with just DD_API_KEY set.
 *
 *   POST https://api.{site}/api/v2/series
 *
 * Use `distribution()` for latencies — Datadog computes p50/p90/p95/p99
 * server-side, which is what we want for crawl + per-step timings. Use
 * `count()` for event counters and `gauge()` for point-in-time values.
 *
 * Tags are key:value pairs (e.g. `step:crawl`, `provider:claude`); pass
 * a flat record and we'll format them. Long-cardinality tags (auditId,
 * url) should be avoided — log them instead.
 *
 * Failures don't throw — metric submission is best-effort. Drop count is
 * logged to stderr periodically.
 */

const FLUSH_INTERVAL_MS = 10_000;

type MetricType = "count" | "gauge" | "distribution";

interface MetricPoint {
  readonly type: MetricType;
  readonly metric: string;
  readonly value: number;
  readonly tags: readonly string[];
  readonly timestamp: number; // unix seconds
}

interface MetricsClientOptions {
  readonly apiKey: string;
  readonly site: string;
  readonly service: string;
  readonly env: string;
  readonly version: string;
  readonly globalTags?: readonly string[];
}

const METRIC_PREFIX = "testa_agent.";

class MetricsClient {
  private readonly opts: MetricsClientOptions;
  private buffer: MetricPoint[] = [];
  private timer: NodeJS.Timeout | null = null;
  private dropped = 0;
  private readonly seriesUrl: string;
  private readonly baseTags: readonly string[];

  constructor(opts: MetricsClientOptions) {
    this.opts = opts;
    this.seriesUrl = `https://api.${opts.site}/api/v2/series`;
    this.baseTags = [
      `service:${opts.service}`,
      `env:${opts.env}`,
      `version:${opts.version}`,
      ...(opts.globalTags ?? []),
    ];

    this.scheduleFlush();
    // Best-effort drain on graceful shutdown.
    process.once("beforeExit", () => {
      void this.flush();
    });
    process.once("SIGTERM", () => {
      void this.flush();
    });
  }

  private formatTags(tags: Record<string, string | number | boolean> = {}): string[] {
    return [
      ...this.baseTags,
      ...Object.entries(tags).map(([k, v]) => `${k}:${String(v)}`),
    ];
  }

  count(metric: string, value = 1, tags: Record<string, string | number | boolean> = {}): void {
    this.buffer.push({
      type: "count",
      metric: METRIC_PREFIX + metric,
      value,
      tags: this.formatTags(tags),
      timestamp: Math.floor(Date.now() / 1000),
    });
  }

  gauge(metric: string, value: number, tags: Record<string, string | number | boolean> = {}): void {
    this.buffer.push({
      type: "gauge",
      metric: METRIC_PREFIX + metric,
      value,
      tags: this.formatTags(tags),
      timestamp: Math.floor(Date.now() / 1000),
    });
  }

  distribution(
    metric: string,
    value: number,
    tags: Record<string, string | number | boolean> = {},
  ): void {
    this.buffer.push({
      type: "distribution",
      metric: METRIC_PREFIX + metric,
      value,
      tags: this.formatTags(tags),
      timestamp: Math.floor(Date.now() / 1000),
    });
  }

  private scheduleFlush(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, FLUSH_INTERVAL_MS);
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    if (this.buffer.length === 0) return;

    const points = this.buffer;
    this.buffer = [];

    // Datadog v2 series format. We submit count/gauge/distribution all
    // through the v2 series endpoint — distribution gets type=7.
    const series = points.map((p) => ({
      metric: p.metric,
      type: typeForDatadog(p.type),
      points: [{ timestamp: p.timestamp, value: p.value }],
      tags: [...p.tags],
    }));

    try {
      const res = await fetch(this.seriesUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "DD-API-KEY": this.opts.apiKey,
        },
        body: JSON.stringify({ series }),
      });
      if (!res.ok) {
        this.dropped += points.length;
        const body = await res.text().catch(() => "");
        process.stderr.write(
          `[dd-metrics] intake responded ${res.status}: ${body.slice(0, 200)} — dropped ${points.length} (total dropped: ${this.dropped})\n`,
        );
      }
    } catch (err) {
      this.dropped += points.length;
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[dd-metrics] POST failed: ${msg} — dropped ${points.length} (total dropped: ${this.dropped})\n`,
      );
    }
  }
}

// Datadog v2 series metric type codes.
//   0 = unspecified, 1 = count, 2 = rate, 3 = gauge, 7 = distribution
function typeForDatadog(t: MetricType): number {
  switch (t) {
    case "count":
      return 1;
    case "gauge":
      return 3;
    case "distribution":
      return 7;
  }
}

// ── Singleton + null-object ──────────────────────────────────────────────────

interface MetricsApi {
  count(metric: string, value?: number, tags?: Record<string, string | number | boolean>): void;
  gauge(metric: string, value: number, tags?: Record<string, string | number | boolean>): void;
  distribution(metric: string, value: number, tags?: Record<string, string | number | boolean>): void;
}

const noopMetrics: MetricsApi = {
  count() {},
  gauge() {},
  distribution() {},
};

let instance: MetricsApi = noopMetrics;

/**
 * Initialize the metrics client. No-op when DD_API_KEY is absent — the
 * exported `metrics` object falls back to a noop, so call sites don't
 * need feature flags.
 */
export function initMetrics(): MetricsApi {
  const apiKey = process.env["DD_API_KEY"];
  if (!apiKey) {
    return noopMetrics;
  }
  instance = new MetricsClient({
    apiKey,
    site: process.env["DD_SITE"] ?? "datadoghq.com",
    service: process.env["DD_SERVICE"] ?? "testa-agent",
    env: process.env["DD_ENV"] ?? process.env["NODE_ENV"] ?? "development",
    version: process.env["DD_VERSION"] ?? "0.0.0",
  });
  return instance;
}

/** Module-level facade. Always safe to call — noop until `initMetrics()`. */
export const metrics: MetricsApi = {
  count: (metric, value, tags) => instance.count(metric, value, tags),
  gauge: (metric, value, tags) => instance.gauge(metric, value, tags),
  distribution: (metric, value, tags) => instance.distribution(metric, value, tags),
};
