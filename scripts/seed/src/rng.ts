/** Seeded randomness + exact allocation helpers (deterministic for a given seed). */

export type Rand = () => number;

/** mulberry32: small, seeded, deterministic. */
export function seededRandom(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Stable 32-bit hash so each experiment/variation gets its own stream. */
export function hashSeed(...parts: readonly (string | number)[]): number {
  let h = 2166136261;
  for (const ch of parts.join('|')) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Fisher–Yates on a copy. */
export function shuffled<T>(rand: Rand, xs: readonly T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}

export function pickWeighted<T>(rand: Rand, options: readonly (readonly [T, number])[]): T {
  const total = options.reduce((s, [, w]) => s + w, 0);
  let r = rand() * total;
  for (const [value, w] of options) {
    r -= w;
    if (r <= 0) return value;
  }
  const last = options.at(-1);
  if (!last) throw new Error('pickWeighted: no options');
  return last[0];
}

export const uniformInt = (rand: Rand, min: number, max: number): number =>
  min + Math.floor(rand() * (max - min + 1));

/**
 * Split `n` into integer counts proportional to `weights` (largest
 * remainder), so the counts sum to exactly `n`.
 */
export function allocate(n: number, weights: readonly number[]): number[] {
  const total = weights.reduce((s, w) => s + w, 0);
  if (total <= 0) throw new Error('allocate: weights must sum > 0');
  const raw = weights.map((w) => (n * w) / total);
  const counts = raw.map(Math.floor);
  const order = raw
    .map((r, i) => [r - Math.floor(r), i] as const)
    .sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  const left = n - counts.reduce((s, c) => s + c, 0);
  return counts.map((c, i) => {
    const rank = order.findIndex(([, j]) => j === i);
    if (rank < left) return c + 1;
    return c;
  });
}

/** A shuffled list with `counts[i]` copies of `values[i]`. */
export function exactMix<T>(rand: Rand, values: readonly T[], counts: readonly number[]): T[] {
  const flat = values.flatMap((v, i) => Array.from({ length: counts[i] ?? 0 }, () => v));
  return shuffled(rand, flat);
}

/**
 * `n` positive amounts with mean exactly `mean` (to the cent): log-normal
 * noise (`sigma`), rescaled, rounding drift put on the last amount.
 */
export function amountsWithMean(rand: Rand, n: number, mean: number, sigma = 0.25): number[] {
  if (n === 0) return [];
  const noise = Array.from({ length: n }, () => {
    const u = Math.max(rand(), 1e-12);
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
    return Math.exp(sigma * z);
  });
  const avg = noise.reduce((s, x) => s + x, 0) / n;
  const cents = noise.map((x) => Math.max(1, Math.round((x / avg) * mean * 100)));
  const target = Math.round(mean * n * 100);
  const drift = target - cents.reduce((s, c) => s + c, 0);
  const fixed = cents.map((c, i) => (i === n - 1 ? Math.max(1, c + drift) : c));
  return fixed.map((c) => c / 100);
}
