/**
 * Response headers a `pages`-mode response must not pass on to the browser.
 *
 * - `Set-Cookie`: the jar stays empty.
 * - `Speculation-Rules`: makes Chromium fetch a rules file and then prefetch
 *   or prerender URLs on its own, outside Playwright's routing.
 * - `Link` entries with `rel=prefetch|prerender|preload|modulepreload`: the
 *   same, for resource hints. Other `Link` entries (stylesheet, canonical, …)
 *   are kept.
 */

const DROPPED_HEADERS: ReadonlySet<string> = new Set(['set-cookie', 'speculation-rules']);
const DROPPED_LINK_RELS: ReadonlySet<string> = new Set([
  'prefetch',
  'prerender',
  'preload',
  'modulepreload',
]);

function linkEntryRels(entry: string): string[] {
  const match = /;\s*rel\s*=\s*(?:"([^"]*)"|([^;,\s]+))/i.exec(entry);
  const value = (match?.[1] ?? match?.[2] ?? '').toLowerCase();
  return value.split(/\s+/).filter((rel) => rel.length > 0);
}

/** `Link` header value without its resource-hint entries, or undefined if none remain. */
function filteredLinkHeader(value: string): string | undefined {
  const entries = value.split(/,\s*(?=<)/);
  const kept = entries.filter(
    (entry) => !linkEntryRels(entry).some((rel) => DROPPED_LINK_RELS.has(rel)),
  );
  return kept.length > 0 ? kept.join(', ') : undefined;
}

export function sanitizedResponseHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (DROPPED_HEADERS.has(lower)) continue;
    if (lower === 'link') {
      const kept = filteredLinkHeader(value);
      if (kept !== undefined) out[name] = kept;
      continue;
    }
    out[name] = value;
  }
  return out;
}
