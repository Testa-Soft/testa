import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  callWithRetry,
  defaultIsRetryable,
  RetryExhaustedError,
} from "../../src/cro/shared/call-with-retry.js";

const noopLogger = {
  info: () => {},
  warning: () => {},
  error: () => {},
};

describe("callWithRetry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns the result on first-attempt success without sleeping", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    const promise = callWithRetry(fn, {
      label: "test",
      timeoutMs: 1_000,
      maxAttempts: 3,
      backoffMs: [10, 20],
      logger: noopLogger,
    });
    await expect(promise).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries with backoff and eventually succeeds", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom 1"))
      .mockRejectedValueOnce(new Error("boom 2"))
      .mockResolvedValue("ok");

    const promise = callWithRetry(fn, {
      label: "test",
      timeoutMs: 1_000,
      maxAttempts: 3,
      backoffMs: [100, 200],
      logger: noopLogger,
    });

    // First attempt resolves immediately on the rejection; advance through
    // the two backoffs so the next two attempts can run.
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(200);

    await expect(promise).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("throws RetryExhaustedError with full attempt history when all attempts fail", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("always fails"));

    const promise = callWithRetry(fn, {
      label: "doomed",
      timeoutMs: 1_000,
      maxAttempts: 3,
      backoffMs: [50, 75],
      logger: noopLogger,
    });

    // Catch the rejection right away to prevent vitest's unhandled-rejection
    // detector tripping while we advance the fake timers.
    const caught = promise.catch((err) => err);

    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(75);

    const err = await caught;
    expect(err).toBeInstanceOf(RetryExhaustedError);
    expect((err as RetryExhaustedError).label).toBe("doomed");
    expect((err as RetryExhaustedError).attempts).toHaveLength(3);
    expect((err as RetryExhaustedError).attempts[0]?.error).toBe("always fails");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("does not retry when isRetryable returns false", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("400 invalid_request_error"));

    const promise = callWithRetry(fn, {
      label: "bad-input",
      timeoutMs: 1_000,
      maxAttempts: 5,
      backoffMs: [10, 20],
      logger: noopLogger,
    });
    const caught = promise.catch((err) => err);

    const err = await caught;
    expect(err).toBeInstanceOf(RetryExhaustedError);
    expect(fn).toHaveBeenCalledTimes(1); // bailed after first failure
  });

  it("times out a hung attempt and retries", async () => {
    const fn = vi
      .fn()
      // First attempt hangs forever
      .mockImplementationOnce(() => new Promise(() => {}))
      // Second attempt resolves immediately
      .mockResolvedValueOnce("recovered");

    const promise = callWithRetry(fn, {
      label: "hung",
      timeoutMs: 500,
      maxAttempts: 2,
      backoffMs: [100],
      logger: noopLogger,
    });

    // Trip the timeout, then the backoff
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(100);

    await expect(promise).resolves.toBe("recovered");
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe("defaultIsRetryable", () => {
  it("retries 5xx-like and network errors", () => {
    expect(defaultIsRetryable(new Error("fetch failed"))).toBe(true);
    expect(defaultIsRetryable(new Error("503 service unavailable"))).toBe(true);
    expect(defaultIsRetryable(new Error("ECONNRESET"))).toBe(true);
  });

  it("does not retry 4xx-shaped errors except 408", () => {
    expect(defaultIsRetryable(new Error("400 bad request"))).toBe(false);
    expect(defaultIsRetryable(new Error("invalid_request_error"))).toBe(false);
    expect(defaultIsRetryable(new Error("status: 404"))).toBe(false);
    expect(defaultIsRetryable(new Error("408 request timeout"))).toBe(true);
  });

  it("does not re-retry an already-exhausted call", () => {
    const exhausted = new RetryExhaustedError("x", []);
    expect(defaultIsRetryable(exhausted)).toBe(false);
  });
});
