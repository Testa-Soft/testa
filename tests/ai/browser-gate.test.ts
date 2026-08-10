/**
 * Unit tests for the browser-launch semaphore.
 *
 * The cap comes from config at module load (default 2). These tests assert
 * the acquire/release ordering and that releasing is idempotent — they don't
 * assert a specific numeric cap, so they hold regardless of env overrides.
 */

import { describe, expect, it } from "vitest";
import {
  acquireBrowserSlot,
  getBrowserGateConcurrency,
} from "../../src/ai/browser-gate.js";

describe("browser gate", () => {
  it("hands out up to `cap` slots immediately, then queues", async () => {
    const cap = getBrowserGateConcurrency();
    expect(cap).toBeGreaterThan(0);

    const releases: Array<() => void> = [];
    // Fill every slot — each of these must resolve without waiting.
    for (let i = 0; i < cap; i++) {
      releases.push(await acquireBrowserSlot());
    }

    // The next acquire must block until a slot frees.
    let overflowGranted = false;
    const overflow = acquireBrowserSlot().then((r) => {
      overflowGranted = true;
      return r;
    });

    await Promise.resolve();
    expect(overflowGranted).toBe(false);

    // Free one slot — the queued acquire should now resolve.
    releases[0]!();
    const overflowRelease = await overflow;
    expect(overflowGranted).toBe(true);

    // Clean up.
    overflowRelease();
    for (let i = 1; i < releases.length; i++) releases[i]!();
  });

  it("release is idempotent — a double call frees only one slot", async () => {
    const cap = getBrowserGateConcurrency();
    const first = await acquireBrowserSlot();

    // Call release twice; it must not over-credit the semaphore.
    first();
    first();

    // We should still only be able to hold `cap` at once. Acquire cap slots,
    // then assert the (cap+1)-th blocks.
    const held: Array<() => void> = [];
    for (let i = 0; i < cap; i++) held.push(await acquireBrowserSlot());

    let extraGranted = false;
    const extra = acquireBrowserSlot().then((r) => {
      extraGranted = true;
      return r;
    });
    await Promise.resolve();
    expect(extraGranted).toBe(false);

    held[0]!();
    (await extra)();
    for (let i = 1; i < held.length; i++) held[i]!();
  });
});
