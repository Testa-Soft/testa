import { describe, it, expect } from "vitest";
import {
  isPspHost,
  pspEvidenceFor,
  PSP_HOST_SUFFIXES,
} from "../../../../src/workflows/funnel-crawl/crawler/psp-sensor.js";

describe("isPspHost", () => {
  it("matches exact PSP hosts", () => {
    expect(isPspHost("js.stripe.com")).toBe(true);
    expect(isPspHost("checkout.stripe.com")).toBe(true);
    expect(isPspHost("paypal.com")).toBe(true);
    expect(isPspHost("shopifycs.com")).toBe(true);
    expect(isPspHost("primer.io")).toBe(true);
  });

  it("matches subdomains of PSP hosts (suffix match)", () => {
    expect(isPspHost("checkoutshopper-live.adyen.com")).toBe(true);
    expect(isPspHost("www.paypal.com")).toBe(true);
    expect(isPspHost("sdk.primer.io")).toBe(true);
    expect(isPspHost("x.checkout.shopifycs.com")).toBe(true);
  });

  it("is case-insensitive", () => {
    expect(isPspHost("JS.STRIPE.COM")).toBe(true);
  });

  it("rejects non-PSP hosts", () => {
    expect(isPspHost("example.com")).toBe(false);
    expect(isPspHost("google-analytics.com")).toBe(false);
    expect(isPspHost("noreo.lt")).toBe(false);
    expect(isPspHost("bioma.health")).toBe(false);
  });

  it("does NOT match a host that merely contains a PSP name (no suffix boundary)", () => {
    // Defends against naive substring matching.
    expect(isPspHost("notstripe.com")).toBe(false);
    expect(isPspHost("stripe.com.evil.io")).toBe(false);
    expect(isPspHost("mypaypal.com")).toBe(false);
  });

  it("every suffix in the table is self-matching", () => {
    for (const suffix of PSP_HOST_SUFFIXES) {
      expect(isPspHost(suffix)).toBe(true);
    }
  });
});

describe("pspEvidenceFor", () => {
  it("counts a PSP iframe (sub_frame) as evidence and returns the host", () => {
    expect(
      pspEvidenceFor("https://js.stripe.com/v3/elements-inner", "sub_frame"),
    ).toBe("js.stripe.com");
  });

  it("counts a payment-API fetch/xhr as evidence", () => {
    expect(
      pspEvidenceFor("https://api.stripe.com/v1/payment_intents", "fetch"),
    ).toBe("api.stripe.com");
    expect(
      pspEvidenceFor("https://checkoutshopper-live.adyen.com/v1/sessions", "xhr"),
    ).toBe("checkoutshopper-live.adyen.com");
  });

  it("counts a child document (PSP iframe document) as evidence", () => {
    expect(
      pspEvidenceFor("https://checkout.shopifycs.com/build/card", "document"),
    ).toBe("checkout.shopifycs.com");
  });

  it("IGNORES passive script/image/beacon loads (the false-positive killer)", () => {
    // js.stripe.com loads as a <script> on many non-checkout pages for fraud
    // telemetry — must NOT count as a terminal signal.
    expect(pspEvidenceFor("https://js.stripe.com/v3", "script")).toBeNull();
    expect(pspEvidenceFor("https://js.stripe.com/beacon", "image")).toBeNull();
    expect(pspEvidenceFor("https://m.stripe.com/6", "ping")).toBeNull();
  });

  it("ignores non-PSP payment-type requests", () => {
    expect(pspEvidenceFor("https://example.com/api/cart", "xhr")).toBeNull();
  });

  it("returns null for unparseable URLs", () => {
    expect(pspEvidenceFor("not a url", "sub_frame")).toBeNull();
  });
});
