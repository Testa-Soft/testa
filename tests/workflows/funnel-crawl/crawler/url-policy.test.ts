import { describe, it, expect } from "vitest";
import {
  registrableDomain,
  isSameSite,
  isAllowedNavigation,
} from "../../../../src/workflows/funnel-crawl/crawler/url-policy.js";

describe("registrableDomain", () => {
  it("strips subdomains for plain TLDs", () => {
    expect(registrableDomain("www.example.com")).toBe("example.com");
    expect(registrableDomain("app.checkout.ratepunk.com")).toBe("ratepunk.com");
    expect(registrableDomain("perfectbody.me")).toBe("perfectbody.me");
  });

  it("handles multi-part TLDs", () => {
    expect(registrableDomain("shop.example.co.uk")).toBe("example.co.uk");
    expect(registrableDomain("example.com.au")).toBe("example.com.au");
  });

  it("returns short hosts unchanged", () => {
    expect(registrableDomain("localhost")).toBe("localhost");
    expect(registrableDomain("ratepunk.com")).toBe("ratepunk.com");
  });
});

describe("isSameSite", () => {
  it("treats subdomains as same site", () => {
    expect(isSameSite("www.ratepunk.com", "ratepunk.com")).toBe(true);
    expect(isSameSite("checkout.ratepunk.com", "www.ratepunk.com")).toBe(true);
  });
  it("treats different domains as different sites", () => {
    expect(isSameSite("chromewebstore.google.com", "ratepunk.com")).toBe(false);
    expect(isSameSite("accounts.google.com", "ratepunk.com")).toBe(false);
  });
});

describe("isAllowedNavigation", () => {
  const start = "https://ratepunk.com";

  it("allows same registrable domain (incl. subdomains)", () => {
    expect(isAllowedNavigation("https://www.ratepunk.com/auth/sign-up", start)).toBe(true);
    expect(isAllowedNavigation("https://checkout.ratepunk.com/pay", start)).toBe(true);
  });

  it("blocks unrelated third parties", () => {
    expect(isAllowedNavigation("https://chromewebstore.google.com/detail/x", start)).toBe(false);
    expect(isAllowedNavigation("https://accounts.google.com/v3/signin", start)).toBe(false);
    expect(isAllowedNavigation("https://support.google.com/chrome_webstore/answer/1", start)).toBe(false);
    expect(isAllowedNavigation("https://facebook.com/ratepunk", start)).toBe(false);
  });

  it("allows known payment processors as conversion endpoints", () => {
    expect(isAllowedNavigation("https://checkout.stripe.com/c/pay/abc", start)).toBe(true);
    expect(isAllowedNavigation("https://www.paypal.com/checkoutnow", start)).toBe(true);
  });

  it("blocks non-http(s) schemes and malformed URLs", () => {
    expect(isAllowedNavigation("mailto:hi@ratepunk.com", start)).toBe(false);
    expect(isAllowedNavigation("tel:+15550123", start)).toBe(false);
    expect(isAllowedNavigation("not a url", start)).toBe(false);
  });
});
