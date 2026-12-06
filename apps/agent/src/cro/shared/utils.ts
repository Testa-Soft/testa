/**
 * CRO utility functions — ported verbatim from testa-cro-agent server.ts
 */

/**
 * Generate a URL-friendly slug from a test name.
 */
export function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Add unique slugs to an array of test ideas.
 * Deduplicates by appending -2, -3, etc. if needed.
 */
export function addSlugsToTestIdeas<T extends { name: string }>(
  testIdeas: readonly T[],
): (T & { slug: string })[] {
  const seen = new Map<string, number>();
  return testIdeas.map((idea) => {
    let slug = generateSlug(idea.name);
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    if (count > 0) {
      slug = `${slug}-${count + 1}`;
    }
    return { ...idea, slug };
  });
}

/**
 * Helper to parse range strings into a representative number (midpoint or lower bound).
 */
export function parseRangeToNumber(range: string): number {
  if (!range || range === 'Unknown') return 0;

  const clean = range.replace(/,/g, '');

  if (clean.toLowerCase().includes('over')) {
    const match = clean.match(/\d+/);
    return match ? Number.parseInt(match[0], 10) : 0;
  }

  if (clean.toLowerCase().includes('less than')) {
    const match = clean.match(/\d+/);
    return match ? Number.parseInt(match[0], 10) / 2 : 0;
  }

  const parts = clean.split('-').map((p) => Number.parseInt(p.trim(), 10));
  if (parts.length === 2 && !isNaN(parts[0]!) && !isNaN(parts[1]!)) {
    return (parts[0]! + parts[1]!) / 2;
  }

  const singleMatch = clean.match(/\d+/);
  return singleMatch ? Number.parseInt(singleMatch[0], 10) : 0;
}
