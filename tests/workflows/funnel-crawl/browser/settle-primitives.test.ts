import { describe, it, expect } from "vitest";
import { isPageBusyData } from "../../../../src/workflows/funnel-crawl/browser/network-settle.js";
import { classifyOverlayData } from "../../../../src/workflows/funnel-crawl/browser/overlay-monitor.js";

describe("isPageBusyData", () => {
  it("is busy when body advertises aria-busy", () => {
    expect(
      isPageBusyData({
        bodyAriaBusy: true,
        hasVisibleSpinner: false,
        hasProgressbar: false,
      }),
    ).toBe(true);
  });

  it("is busy when a visible spinner is present", () => {
    expect(
      isPageBusyData({
        bodyAriaBusy: false,
        hasVisibleSpinner: true,
        hasProgressbar: false,
      }),
    ).toBe(true);
  });

  it("is busy when a progressbar is present", () => {
    expect(
      isPageBusyData({
        bodyAriaBusy: false,
        hasVisibleSpinner: false,
        hasProgressbar: true,
      }),
    ).toBe(true);
  });

  it("is not busy when nothing indicates loading", () => {
    expect(
      isPageBusyData({
        bodyAriaBusy: false,
        hasVisibleSpinner: false,
        hasProgressbar: false,
      }),
    ).toBe(false);
  });
});

describe("classifyOverlayData", () => {
  it("classifies a PSP-iframe overlay as conversion (never dismissed)", () => {
    expect(
      classifyOverlayData({
        text: "Enter your card details",
        hasPaymentIframe: true,
        hasPurchaseControl: false,
        hasConsentText: false,
      }),
    ).toBe("conversion");
  });

  it("classifies an overlay with a purchase control as conversion", () => {
    expect(
      classifyOverlayData({
        text: "Your cart",
        hasPaymentIframe: false,
        hasPurchaseControl: true,
        hasConsentText: false,
      }),
    ).toBe("conversion");
  });

  it("purchase signal wins even when consent text co-occurs", () => {
    // A checkout drawer that also mentions a cookie/privacy line must NOT be
    // dismissed as consent — it's the funnel.
    expect(
      classifyOverlayData({
        text: "Checkout — we use cookies",
        hasPaymentIframe: false,
        hasPurchaseControl: true,
        hasConsentText: true,
      }),
    ).toBe("conversion");
  });

  it("classifies a cookie/consent overlay as consent", () => {
    expect(
      classifyOverlayData({
        text: "We use cookies to improve your experience",
        hasPaymentIframe: false,
        hasPurchaseControl: false,
        hasConsentText: true,
      }),
    ).toBe("consent");
  });

  it("classifies a residual blocking overlay (newsletter/discount) as promo", () => {
    expect(
      classifyOverlayData({
        text: "Get 10% off — subscribe to our newsletter",
        hasPaymentIframe: false,
        hasPurchaseControl: false,
        hasConsentText: false,
      }),
    ).toBe("promo");
  });
});
