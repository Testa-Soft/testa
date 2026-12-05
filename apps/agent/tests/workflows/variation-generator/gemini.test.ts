import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateVariation,
  generateBatch,
  DEFAULT_VARIATION_MODEL,
  _setBaseDelayMs,
} from "../../../src/workflows/variation-generator/gemini.js";
import { VARIATION } from "../../../src/config.js";

/** Helper to build a mock GoogleGenAI client. */
function makeMockClient(
  generateContentFn: (...args: unknown[]) => unknown,
) {
  return {
    models: { generateContent: generateContentFn },
  } as any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const FAKE_BASE64 = "AAAA";
const FAKE_MIME = "image/jpeg";
const MODEL = DEFAULT_VARIATION_MODEL;

describe("generateVariation", () => {
  beforeEach(() => {
    // Zero out delays for fast tests
    _setBaseDelayMs(0);
  });

  afterEach(() => {
    _setBaseDelayMs(2_000);
  });

  it("returns the generated image on success", async () => {
    const client = makeMockClient(
      vi.fn().mockResolvedValue({
        candidates: [
          {
            content: {
              parts: [{ inlineData: { data: "IMG_BASE64" } }],
            },
          },
        ],
      }),
    );

    const result = await generateVariation(
      client,
      MODEL,
      FAKE_BASE64,
      FAKE_MIME,
      "Make the CTA red",
    );

    expect(result).toEqual({
      hypothesis: "Make the CTA red",
      imageBase64: "IMG_BASE64",
    });
  });

  it("throws when Gemini returns no image data", async () => {
    const client = makeMockClient(
      vi.fn().mockResolvedValue({
        candidates: [{ content: { parts: [{ text: "sorry" }] } }],
      }),
    );

    await expect(
      generateVariation(client, MODEL, FAKE_BASE64, FAKE_MIME, "Test"),
    ).rejects.toThrow("Gemini returned no image");
  });

  it("retries on 503 with exponential backoff and succeeds", async () => {
    const genFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("503 Service Unavailable"))
      .mockResolvedValueOnce({
        candidates: [
          {
            content: {
              parts: [{ inlineData: { data: "RETRY_IMG" } }],
            },
          },
        ],
      });

    const client = makeMockClient(genFn);

    const result = await generateVariation(
      client,
      MODEL,
      FAKE_BASE64,
      FAKE_MIME,
      "Retry test",
    );

    expect(result.imageBase64).toBe("RETRY_IMG");
    expect(genFn).toHaveBeenCalledTimes(2);
  });

  it("retries on 429 and throws after max attempts (6)", async () => {
    // MAX_ATTEMPTS was bumped from 3 → 6 to ride out Vertex Express RPM
    // resets without giving up. Test asserts the new budget — every call
    // rejects, then the generator throws after attempt 6.
    const genFn = vi
      .fn()
      .mockRejectedValue(new Error("429 Too Many Requests"));

    const client = makeMockClient(genFn);

    await expect(
      generateVariation(client, MODEL, FAKE_BASE64, FAKE_MIME, "Rate limit"),
    ).rejects.toThrow("429");

    expect(genFn).toHaveBeenCalledTimes(6);
  });

  it("does not retry on non-retryable errors", async () => {
    const genFn = vi
      .fn()
      .mockRejectedValue(new Error("INVALID_ARGUMENT"));

    const client = makeMockClient(genFn);

    await expect(
      generateVariation(client, MODEL, FAKE_BASE64, FAKE_MIME, "Bad input"),
    ).rejects.toThrow("INVALID_ARGUMENT");

    expect(genFn).toHaveBeenCalledTimes(1);
  });
});

describe("generateBatch", () => {
  it("returns results in input order for each hypothesis", async () => {
    let callCount = 0;
    const client = makeMockClient(
      vi.fn().mockImplementation(() => {
        callCount++;
        return Promise.resolve({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { data: `IMG_${callCount}` } }],
              },
            },
          ],
        });
      }),
    );

    const results = await generateBatch(client, MODEL, FAKE_BASE64, FAKE_MIME, [
      "Hypothesis A",
      "Hypothesis B",
      "Hypothesis C",
    ]);

    expect(results).toHaveLength(3);
    expect(results.map((r) => r.hypothesis)).toEqual([
      "Hypothesis A",
      "Hypothesis B",
      "Hypothesis C",
    ]);
  });

  it("respects VARIATION.concurrency cap on in-flight calls", async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const client = makeMockClient(
      vi.fn().mockImplementation(async () => {
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        // Yield to the event loop a few times so siblings have a chance
        // to start (and bump in-flight) before this one resolves. Without
        // the yields, a single microtask tick would race-resolve the call
        // and never expose the cap.
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
        inFlight--;
        return {
          candidates: [
            { content: { parts: [{ inlineData: { data: "IMG" } }] } },
          ],
        };
      }),
    );

    const hypotheses = ["A", "B", "C", "D", "E", "F"];
    await generateBatch(client, MODEL, FAKE_BASE64, FAKE_MIME, hypotheses);

    expect(peakInFlight).toBeLessThanOrEqual(VARIATION.concurrency);
    // Sanity: we did achieve the cap (otherwise the test would pass even
    // with no concurrency control at all).
    expect(peakInFlight).toBeGreaterThanOrEqual(
      Math.min(VARIATION.concurrency, hypotheses.length),
    );
  });
});
