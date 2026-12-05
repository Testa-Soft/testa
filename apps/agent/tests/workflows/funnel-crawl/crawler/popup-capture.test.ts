import { describe, expect, it } from "vitest";
import { signatureOf } from "../../../../src/workflows/funnel-crawl/crawler/popup-capture.js";

describe("popup-capture signatureOf", () => {
  it("normalizes whitespace and lower-cases", () => {
    const a = signatureOf({ type: "modal", text: "Get  10%   OFF Your\norder" });
    const b = signatureOf({ type: "modal", text: "GET 10% OFF YOUR ORDER" });
    expect(a).toBe(b);
  });

  it("strips countdown timer digits so the signature is stable across visits", () => {
    const a = signatureOf({ type: "modal", text: "Hurry! Sale ends in 04:32:18" });
    const b = signatureOf({ type: "modal", text: "Hurry! Sale ends in 03:11:05" });
    expect(a).toBe(b);
  });

  it("distinguishes overlay types (modal vs dialog) for the same text", () => {
    const a = signatureOf({ type: "modal", text: "Subscribe to our newsletter" });
    const b = signatureOf({ type: "dialog", text: "Subscribe to our newsletter" });
    expect(a).not.toBe(b);
  });

  it("distinguishes different popup content", () => {
    const a = signatureOf({ type: "modal", text: "Get 10% off your first order" });
    const b = signatureOf({ type: "modal", text: "Spin to win a discount" });
    expect(a).not.toBe(b);
  });
});
