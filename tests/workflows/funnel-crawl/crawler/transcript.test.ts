import { describe, it, expect, vi, beforeEach } from "vitest";
import { TranscriptCollector } from "../../../../src/workflows/funnel-crawl/crawler/transcript.js";
import type { RoundCompleteEvent } from "../../../../src/ai/claude-client.js";

function makeRoundEvent(round: number): RoundCompleteEvent {
  return {
    round,
    messages: [{ role: "user", content: "test prompt" }],
    response: {
      content: [{ type: "text", text: "response", citations: null }],
      stopReason: "end_turn",
      inputTokens: 100,
      outputTokens: 50,
    },
    durationMs: 500,
  } as RoundCompleteEvent;
}

describe("TranscriptCollector", () => {
  let collector: TranscriptCollector;

  beforeEach(() => {
    collector = new TranscriptCollector();
  });

  it("starts empty", () => {
    expect(collector.toJSON()).toEqual([]);
  });

  it("collects a single entry with rounds", () => {
    const entry = collector.startEntry(2, 5, "https://example.com");
    entry.onRound(makeRoundEvent(0));
    entry.finish();

    const entries = collector.toJSON();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.tier).toBe(2);
    expect(entries[0]!.iteration).toBe(5);
    expect(entries[0]!.url).toBe("https://example.com");
    expect(entries[0]!.rounds).toHaveLength(1);
    expect(entries[0]!.rounds[0]!.round).toBe(0);
    expect(entries[0]!.durationMs).toBeGreaterThanOrEqual(0);
    expect(entries[0]!.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("collects multiple entries across tiers", () => {
    const e1 = collector.startEntry(2, 1, "https://example.com/a");
    e1.onRound(makeRoundEvent(0));
    e1.finish();

    const e2 = collector.startEntry(3, 2, "https://example.com/b");
    e2.onRound(makeRoundEvent(0));
    e2.onRound(makeRoundEvent(1));
    e2.onRound(makeRoundEvent(2));
    e2.finish();

    const entries = collector.toJSON();
    expect(entries).toHaveLength(2);
    expect(entries[0]!.tier).toBe(2);
    expect(entries[0]!.rounds).toHaveLength(1);
    expect(entries[1]!.tier).toBe(3);
    expect(entries[1]!.rounds).toHaveLength(3);
  });

  it("records entry even with zero rounds", () => {
    const entry = collector.startEntry(2, 10, "https://example.com");
    entry.finish();

    const entries = collector.toJSON();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.rounds).toHaveLength(0);
  });

  it("returns readonly array from toJSON", () => {
    const entry = collector.startEntry(2, 1, "https://example.com");
    entry.finish();

    const first = collector.toJSON();
    const second = collector.toJSON();
    expect(first).toEqual(second);
  });
});
