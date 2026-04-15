import { describe, expect, it, vi } from "vitest";
import {
  pLimit,
  withTimeout,
} from "../../../src/workflows/funnel-crawl/crawler/async-utils.js";

describe("withTimeout", () => {
  it("resolves with the inner value when the promise completes before the deadline", async () => {
    const result = await withTimeout(
      Promise.resolve("ok"),
      1000,
      "should not fire",
    );
    expect(result).toBe("ok");
  });

  it("resolves when the inner promise finishes just before the timeout", async () => {
    const inner = new Promise<string>((resolve) =>
      setTimeout(() => resolve("slow"), 20),
    );
    const result = await withTimeout(inner, 200, "timeout!");
    expect(result).toBe("slow");
  });

  it("rejects with the given label if the inner promise takes too long", async () => {
    const inner = new Promise<string>((resolve) =>
      setTimeout(() => resolve("too-late"), 200),
    );
    await expect(withTimeout(inner, 20, "boom!")).rejects.toThrow("boom!");
  });

  it("clears the pending timer when the inner promise resolves early (no dangling handles)", async () => {
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    try {
      await withTimeout(Promise.resolve(42), 10_000, "never");
      expect(clearSpy).toHaveBeenCalled();
    } finally {
      clearSpy.mockRestore();
    }
  });

  it("propagates the inner rejection reason (not the timeout label)", async () => {
    const inner = Promise.reject(new Error("inner failure"));
    await expect(withTimeout(inner, 1000, "timeout-label")).rejects.toThrow(
      "inner failure",
    );
  });
});

describe("pLimit", () => {
  it("returns an empty array for no tasks", async () => {
    const results = await pLimit(4, []);
    expect(results).toEqual([]);
  });

  it("preserves result order even when tasks finish out of order", async () => {
    const tasks = [
      () => new Promise<number>((r) => setTimeout(() => r(1), 30)),
      () => new Promise<number>((r) => setTimeout(() => r(2), 5)),
      () => new Promise<number>((r) => setTimeout(() => r(3), 15)),
      () => new Promise<number>((r) => setTimeout(() => r(4), 0)),
    ];
    const results = await pLimit(2, tasks);
    expect(results).toEqual([1, 2, 3, 4]);
  });

  it("never exceeds the concurrency cap", async () => {
    let running = 0;
    let peak = 0;
    const tasks = Array.from({ length: 20 }, (_, i) => async () => {
      running++;
      if (running > peak) peak = running;
      await new Promise((r) => setTimeout(r, 10));
      running--;
      return i;
    });

    const results = await pLimit(4, tasks);

    expect(results).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1); // sanity: we're actually running in parallel
  });

  it("handles tasks.length < limit without spawning idle workers", async () => {
    const tasks = [
      () => Promise.resolve("a"),
      () => Promise.resolve("b"),
    ];
    const results = await pLimit(10, tasks);
    expect(results).toEqual(["a", "b"]);
  });

  it("runs a single task with limit=1 sequentially", async () => {
    const order: number[] = [];
    const tasks = [1, 2, 3].map((n) => async () => {
      order.push(n);
      await new Promise((r) => setTimeout(r, 5));
      return n;
    });
    const results = await pLimit(1, tasks);
    expect(results).toEqual([1, 2, 3]);
    expect(order).toEqual([1, 2, 3]);
  });
});
