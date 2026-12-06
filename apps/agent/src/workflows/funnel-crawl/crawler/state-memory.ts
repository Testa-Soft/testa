/**
 * Bounded state awareness for the crawl loop.
 *
 * The loop was memoryless: it judged "progress" by a shallow diff against
 * the previous snapshot, so a re-appearing modal read as progress and the
 * same CTA got re-clicked forever (the ratepunk "Get Flight Deals" fixation).
 *
 * The fix does NOT need full history (that would grow unbounded). It needs
 * two bounded things:
 *   1. a rolling window of the last few `stateKey`s, to tell whether the
 *      action we just took actually changed the state (or looped back);
 *   2. the existing deduplicated branch stack, for what's left to explore.
 * When an action doesn't change the state, the current branch is exhausted
 * — pop the next branch (branch 1 dies, branch 2 gets its turn).
 */

export interface StateSignals {
  readonly url: string;
  /** Visible interactive labels (buttons/links). */
  readonly labels: readonly string[];
  /** Overlay/modal signature: `${type}:${first ~80 chars of text}` or "". */
  readonly overlay: string;
  /** Form-field signature: `tag:type:name` per field. */
  readonly formFields: readonly string[];
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Deterministic, modal-aware state identity. "home" and "home + email-modal"
 * hash differently; "home + that same modal" always hashes the same however
 * many times a CTA is re-clicked. Order-independent; ignores URL fragment.
 */
export function computeStateKey(sig: StateSignals): string {
  const labels = [...new Set(sig.labels.map(norm).filter(Boolean))].sort();
  const fields = [...sig.formFields].map(norm).sort();
  return JSON.stringify([sig.url.split('#')[0], labels, norm(sig.overlay), fields]);
}

export type StateTransition = 'advanced' | 'noop' | 'looped';

/**
 * Fixed-size ring of recent `stateKey`s. Bounded memory: only the last
 * `size` states are kept, so it can never grow with crawl length.
 */
export class RecentStates {
  private readonly ring: string[] = [];
  constructor(private readonly size = 4) {}

  /** Record a state as visited (call once per captured/visited state). */
  push(key: string): void {
    this.ring.push(key);
    while (this.ring.length > this.size) this.ring.shift();
  }

  private last(): string | undefined {
    return this.ring[this.ring.length - 1];
  }

  /**
   * Classify what taking an action did: `noop` if the state is unchanged
   * from the immediately-prior state, `looped` if it returned to another
   * recently-seen state, else `advanced`. Only `advanced` is real progress.
   * Does NOT push — the caller pushes when it accepts the new state.
   */
  classify(afterKey: string): StateTransition {
    if (afterKey === this.last()) return 'noop';
    if (this.ring.includes(afterKey)) return 'looped';
    return 'advanced';
  }
}
