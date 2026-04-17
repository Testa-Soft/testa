import type { RoundCompleteEvent } from "../../../ai/claude-client.js";

export interface TranscriptEntry {
  readonly tier: 2 | 3;
  readonly iteration: number;
  readonly url: string;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly rounds: readonly RoundCompleteEvent[];
}

/**
 * Lightweight collector for LLM transcript data.
 *
 * Each "entry" groups all rounds from a single Tier 2 or Tier 3 call.
 * Call `startEntry()` before each LLM invocation to get an `onRound`
 * callback, then `finish()` when the call completes.
 */
export class TranscriptCollector {
  private readonly entries: TranscriptEntry[] = [];

  /**
   * Begin recording a new LLM interaction.
   * Returns an `onRound` callback to pass to CompletionOptions,
   * and a `finish` function to finalize the entry.
   */
  startEntry(
    tier: 2 | 3,
    iteration: number,
    url: string,
  ): { readonly onRound: (event: RoundCompleteEvent) => void; readonly finish: () => void } {
    const rounds: RoundCompleteEvent[] = [];
    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    return {
      onRound: (event: RoundCompleteEvent) => {
        rounds.push(event);
      },
      finish: () => {
        this.entries.push({
          tier,
          iteration,
          url,
          startedAt,
          durationMs: Date.now() - startMs,
          rounds,
        });
      },
    };
  }

  toJSON(): readonly TranscriptEntry[] {
    return this.entries;
  }
}
