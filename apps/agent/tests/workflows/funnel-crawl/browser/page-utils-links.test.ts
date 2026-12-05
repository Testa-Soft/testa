/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import { extractLinksFromDocument } from "../../../../src/workflows/funnel-crawl/browser/extract-links.js";

const ORIGIN = "https://example.com";
const HREF = "https://example.com/start";
const PATH = "/start";

function setBody(html: string): void {
  document.body.innerHTML = html;
}

beforeEach(() => {
  setBody("");
});

describe("extractLinksFromDocument", () => {
  it("collects all same-origin anchors when under the cap", () => {
    setBody(`
      <a href="/docs">Docs</a>
      <a href="/pricing">Pricing</a>
      <a href="/blog">Blog</a>
    `);
    const { links, stats } = extractLinksFromDocument(
      document,
      ORIGIN,
      HREF,
      PATH,
    );
    expect(links).toHaveLength(3);
    expect(links.map((l) => l.text)).toEqual(["Docs", "Pricing", "Blog"]);
    expect(stats.totalAnchors).toBe(3);
    expect(stats.sameOriginCount).toBe(3);
    expect(stats.capHit).toBe(false);
  });

  it("includes hidden links (visibility filter is dropped)", () => {
    setBody(`
      <nav style="display:none">
        <a href="/hidden-one">Hidden One</a>
        <a href="/hidden-two">Hidden Two</a>
      </nav>
      <a href="/visible">Visible</a>
    `);
    const { links } = extractLinksFromDocument(
      document,
      ORIGIN,
      HREF,
      PATH,
    );
    const texts = links.map((l) => l.text).sort();
    expect(texts).toEqual(["Hidden One", "Hidden Two", "Visible"]);
  });

  it("caps at maxLinks and sets capHit=true when there are more", () => {
    const anchors = Array.from({ length: 80 }, (_, i) => {
      return `<a href="/page-${i}">Page ${i}</a>`;
    }).join("\n");
    setBody(anchors);
    const { links, stats } = extractLinksFromDocument(
      document,
      ORIGIN,
      HREF,
      PATH,
      { maxLinks: 60 },
    );
    expect(links).toHaveLength(60);
    expect(stats.totalAnchors).toBe(80);
    expect(stats.sameOriginCount).toBe(80);
    expect(stats.capHit).toBe(true);
  });

  it("populates linkStats correctly when no cap is hit", () => {
    setBody(`
      <a href="/a">A</a>
      <a href="https://other.com/x">X</a>
      <a href="mailto:hi@example.com">Email</a>
      <a href="/b">B</a>
    `);
    const { links, stats } = extractLinksFromDocument(
      document,
      ORIGIN,
      HREF,
      PATH,
    );
    expect(links).toHaveLength(2);
    expect(stats.totalAnchors).toBe(4);
    expect(stats.sameOriginCount).toBe(2);
    expect(stats.capHit).toBe(false);
  });

  it("filters cross-origin links", () => {
    setBody(`
      <a href="/keep">Keep</a>
      <a href="https://other.com/x">Cross</a>
      <a href="//foo.com/y">Protocol-relative cross</a>
    `);
    const { links } = extractLinksFromDocument(
      document,
      ORIGIN,
      HREF,
      PATH,
    );
    expect(links.map((l) => l.text)).toEqual(["Keep"]);
  });

  it("filters mailto / tel / javascript schemes", () => {
    setBody(`
      <a href="mailto:hi@example.com">Email</a>
      <a href="tel:+15551234">Call</a>
      <a href="javascript:void(0)">Nope</a>
      <a href="/real">Real</a>
    `);
    const { links } = extractLinksFromDocument(
      document,
      ORIGIN,
      HREF,
      PATH,
    );
    expect(links.map((l) => l.text)).toEqual(["Real"]);
  });

  it("filters self-href and root-to-root links", () => {
    setBody(`
      <a href="${HREF}">Self</a>
      <a href="/other">Other</a>
    `);
    const { links } = extractLinksFromDocument(
      document,
      ORIGIN,
      HREF,
      PATH,
    );
    expect(links.map((l) => l.text)).toEqual(["Other"]);
  });

  it("dedupes by resolved href", () => {
    setBody(`
      <a href="/docs">Docs One</a>
      <a href="/docs">Docs Two</a>
      <a href="https://example.com/docs">Docs Three</a>
    `);
    const { links } = extractLinksFromDocument(
      document,
      ORIGIN,
      HREF,
      PATH,
    );
    expect(links).toHaveLength(1);
    expect(links[0]!.text).toBe("Docs One");
  });

  it("drops links with text longer than 100 chars", () => {
    const longText = "a".repeat(120);
    setBody(`
      <a href="/short">Short</a>
      <a href="/long">${longText}</a>
    `);
    const { links } = extractLinksFromDocument(
      document,
      ORIGIN,
      HREF,
      PATH,
    );
    expect(links.map((l) => l.text)).toEqual(["Short"]);
  });

  it("drops links with empty text", () => {
    setBody(`
      <a href="/empty"></a>
      <a href="/filled">Has Text</a>
    `);
    const { links } = extractLinksFromDocument(
      document,
      ORIGIN,
      HREF,
      PATH,
    );
    expect(links.map((l) => l.text)).toEqual(["Has Text"]);
  });

  it("resolves relative URLs against currentHref", () => {
    setBody(`
      <a href="../sibling">Sibling</a>
      <a href="./child">Child</a>
    `);
    const { links } = extractLinksFromDocument(
      document,
      ORIGIN,
      "https://example.com/a/b/c",
      "/a/b/c",
    );
    const hrefs = links.map((l) => l.href).sort();
    expect(hrefs).toEqual([
      "https://example.com/a/b/child",
      "https://example.com/a/sibling",
    ]);
  });

  it("skips anchors with empty href on root-to-root but keeps non-root", () => {
    setBody(`
      <a href="/">Root</a>
      <a href="/about">About</a>
    `);
    // Currently at the root — '/' → '/' should be filtered
    const { links } = extractLinksFromDocument(
      document,
      ORIGIN,
      "https://example.com/",
      "/",
    );
    expect(links.map((l) => l.text)).toEqual(["About"]);
  });

  it("counts visibleCount via isVisible hook when provided", () => {
    setBody(`
      <a href="/a" data-vis="1">A</a>
      <a href="/b" data-vis="0">B</a>
      <a href="/c" data-vis="1">C</a>
    `);
    const { stats } = extractLinksFromDocument(
      document,
      ORIGIN,
      HREF,
      PATH,
      {
        isVisible: (el) => el.getAttribute("data-vis") === "1",
      },
    );
    expect(stats.sameOriginCount).toBe(3);
    expect(stats.visibleCount).toBe(2);
  });

  it("reports totalAnchors across the whole doc even when cap is hit", () => {
    const anchors = Array.from({ length: 100 }, (_, i) => {
      return `<a href="/page-${i}">Page ${i}</a>`;
    }).join("\n");
    setBody(anchors);
    const { stats } = extractLinksFromDocument(
      document,
      ORIGIN,
      HREF,
      PATH,
      { maxLinks: 60 },
    );
    expect(stats.totalAnchors).toBe(100);
    expect(stats.capHit).toBe(true);
  });
});
