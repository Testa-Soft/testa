/**
 * Pure candidate-link selection for the ecommerce structure-mapping
 * subagent.
 *
 * The DOM query that produces raw anchors runs inside `page.evaluate`
 * (browser context); this module is the jsdom-testable pure mirror of the
 * *filtering* logic, per funnel-crawl invariant #9 (page.evaluate logic
 * must have a pure, tested counterpart). The browser side only resolves
 * `{ text, href }` (href already absolute); all same-origin filtering,
 * de-duplication, and capping happen here where they can be unit-tested.
 */

export interface RawAnchor {
  readonly text: string;
  readonly href: string;
}

/** Max candidate links handed to the model per `goto`. Keeps the prompt lean. */
export const DEFAULT_LINK_CAP = 30;

const collapseWhitespace = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Strip the `#fragment` so `/x` and `/x#foo` dedupe to one candidate. */
const stripHash = (href: string): string => {
  const i = href.indexOf('#');
  return i === -1 ? href : href.slice(0, i);
};

const sameOrigin = (href: string, origin: string): boolean => {
  try {
    return new URL(href).origin === origin;
  } catch {
    return false;
  }
};

/**
 * Filter, de-duplicate and cap raw anchors into the candidate list shown
 * to the model. Rules:
 *   - keep only same-origin links (cross-origin = off the shop)
 *   - require non-empty visible text (collapsed, capped to 60 chars)
 *   - de-duplicate by `text|href-without-fragment`
 *   - preserve first-seen order, cap the result
 */
export function selectCandidateLinks(
  anchors: readonly RawAnchor[],
  currentUrl: string,
  cap: number = DEFAULT_LINK_CAP,
): RawAnchor[] {
  let origin: string;
  try {
    origin = new URL(currentUrl).origin;
  } catch {
    return [];
  }

  const seen = new Set<string>();
  const out: RawAnchor[] = [];
  for (const a of anchors) {
    const text = collapseWhitespace(a.text).slice(0, 60);
    const href = a.href;
    if (!text || !href) continue;
    if (!sameOrigin(href, origin)) continue;
    const key = `${text}|${stripHash(href)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ text, href });
    if (out.length >= cap) break;
  }
  return out;
}
