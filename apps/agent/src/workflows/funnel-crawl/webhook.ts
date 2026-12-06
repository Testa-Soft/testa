import type { FunnelCrawlOutput } from './schemas.js';

/**
 * Webhook payload matching the old testa-funnel-crawler Apify actor.
 *
 * The consumer expects this exact shape:
 * ```json
 * {
 *   "runId": "string",
 *   "startUrl": "string",
 *   "manifestUrl": "string",
 *   "screenshots": [{ "screenshot_url": "...", "page_url": "..." }],
 *   "count": 2,
 *   "timestamp": "2026-03-14T10:30:45.123Z"
 * }
 * ```
 */
export interface CrawlWebhookPayload {
  readonly runId: string;
  readonly startUrl: string;
  readonly manifestUrl: string;
  readonly screenshots: ReadonlyArray<{
    readonly screenshot_url: string;
    readonly page_url: string;
  }>;
  readonly count: number;
  readonly timestamp: string;
}

/**
 * Build the webhook payload from the final crawl output.
 *
 * Each page's full-page screenshot is included. The `screenshot_url` is an
 * absolute URL formed by joining `baseUrl` (e.g. `http://host:3000`) with
 * the `/screenshots/{runId}/` prefix and the page's relative path.
 *
 * `manifestUrl` is the absolute URL to the crawl manifest JSON.
 */
export function buildWebhookPayload(
  output: FunnelCrawlOutput,
  baseUrl: string,
): CrawlWebhookPayload {
  const base = baseUrl.replace(/\/+$/, '');

  const screenshots = output.pages.map((page) => ({
    screenshot_url: `${base}/screenshots/${output.runId}/${page.fullPageScreenshot}`,
    page_url: page.url,
  }));

  return {
    runId: output.runId,
    startUrl: output.startUrl,
    manifestUrl: `${base}${output.manifestUrl}`,
    screenshots,
    count: screenshots.length,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Fire the crawl-complete webhook.
 *
 * Matches the old testa-funnel-crawler contract:
 * - POST to `webhookUrl`
 * - JSON body with `{ runId, startUrl, screenshots, count, timestamp }`
 * - Optional `X-Webhook-Secret` header
 * - Fire once, fail silently (webhook failure ≠ job failure)
 */
export async function fireCrawlWebhook(options: {
  readonly webhookUrl: string;
  readonly webhookSecret?: string;
  readonly payload: CrawlWebhookPayload;
  readonly logger?: { info: (msg: string) => void; error: (msg: string) => void };
}): Promise<boolean> {
  const { webhookUrl, webhookSecret, payload, logger } = options;
  const log = logger ?? { info: console.log, error: console.error };

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (webhookSecret) {
    headers['X-Webhook-Secret'] = webhookSecret;
  }

  try {
    log.info(
      `[webhook] Firing to ${webhookUrl} — ${payload.count} screenshots, runId=${payload.runId}`,
    );

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });

    if (response.ok) {
      log.info(`[webhook] Delivered (${response.status})`);
      return true;
    }

    log.error(
      `[webhook] Endpoint returned ${response.status}: ${await response.text().catch(() => '(no body)')}`,
    );
    return false;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[webhook] Delivery failed: ${msg}`);
    return false;
  }
}
