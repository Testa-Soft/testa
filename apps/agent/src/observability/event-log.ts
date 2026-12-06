/**
 * Event logging helper — emits structured pino logs whose `message` field
 * contains every key=value pair, so Datadog free-text search hits work for
 * any ID, URL, or error string without needing `@field:value` syntax.
 *
 * Usage:
 *   logEvent(log, "info", { event: "AUDIT_STARTED", auditId, runId, url });
 *
 * Renders as:
 *   - structured: { event, auditId, runId, url, ... }
 *   - message:    "AUDIT_STARTED auditId=abc123 runId=xyz789 url=https://..."
 */

import type pino from 'pino';

type Level = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

interface EventFields {
  readonly event: string;
  readonly [key: string]: unknown;
}

/**
 * Format an event-style fields object into a flat `EVENT k=v k=v` message
 * string. Used as the `msg` argument to pino so that values are searchable
 * via Datadog's free-text bar (which only indexes `message`, not attributes).
 *
 * Object/array values are JSON-stringified and truncated to keep messages
 * readable. Undefined / null values are skipped.
 */
export function fmtEvent(fields: EventFields): string {
  const { event, ...rest } = fields;
  const parts = Object.entries(rest)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => {
      const raw =
        typeof v === 'string'
          ? v
          : typeof v === 'number' || typeof v === 'boolean'
            ? String(v)
            : JSON.stringify(v);
      // Cap each value at 200 chars so a giant payload doesn't blow up
      // the message line. Full value still lives on the structured field.
      const truncated = raw.length > 200 ? raw.slice(0, 200) + '…' : raw;
      // Quote values containing spaces so logfmt-style parsers stay happy.
      return /\s/.test(truncated) ? `${k}="${truncated}"` : `${k}=${truncated}`;
    });
  return parts.length > 0 ? `${event} ${parts.join(' ')}` : event;
}

/**
 * Emit a structured event log with all fields also rendered into the
 * message string. Prefer this over manual `log.info({...}, "...")` calls
 * for any event that has searchable IDs — auditId, runId, requestId, etc.
 */
export function logEvent(logger: pino.Logger, level: Level, fields: EventFields): void {
  logger[level](fields, fmtEvent(fields));
}
