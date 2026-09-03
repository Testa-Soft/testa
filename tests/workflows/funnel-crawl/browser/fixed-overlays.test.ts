import { describe, expect, it } from "vitest";
import {
  planFixedOverlayShift,
  type FixedOverlayCandidate,
  type FixedOverlayMeasurement,
} from "../../../../src/workflows/funnel-crawl/browser/fixed-overlays.js";

const VIEWPORT_HEIGHT = 844;

function measurement(
  candidates: readonly FixedOverlayCandidate[],
  overrides: Partial<FixedOverlayMeasurement> = {},
): FixedOverlayMeasurement {
  return {
    viewportHeight: VIEWPORT_HEIGHT,
    docHeight: 1926,
    previousScrollY: 0,
    candidates,
    ...overrides,
  };
}

function candidate(
  index: number,
  top: number,
  height: number,
  ancestorIndex: number | null = null,
): FixedOverlayCandidate {
  return { index, top, height, ancestorIndex };
}

describe("planFixedOverlayShift", () => {
  it("shifts a bottom-anchored sticky bar by docHeight - viewportHeight", () => {
    // The onprotein.co case: `.onpro-sticky-cart` at top 771, height 73,
    // so its bottom edge is exactly at the viewport bottom (844).
    const plan = planFixedOverlayShift(measurement([candidate(0, 771, 73)]));

    expect(plan.indices).toEqual([0]);
    expect(plan.shiftPx).toBe(1926 - 844);
  });

  it("leaves a top-anchored fixed header where it is", () => {
    // A header already paints at y=0 once the page is scrolled to the top.
    const plan = planFixedOverlayShift(measurement([candidate(0, 0, 67)]));

    expect(plan.indices).toEqual([]);
  });

  it("leaves full-viewport interstitials alone", () => {
    // A cookie wall / promo modal covering the screen reads correctly as the
    // page's top screen; pushing it to the document bottom would lie.
    const plan = planFixedOverlayShift(
      measurement([candidate(0, 0, VIEWPORT_HEIGHT)]),
    );

    expect(plan.indices).toEqual([]);
  });

  it("shifts a bottom-right chat bubble", () => {
    const plan = planFixedOverlayShift(measurement([candidate(0, 760, 60)]));

    expect(plan.indices).toEqual([0]);
  });

  it("leaves a mid-viewport rail alone", () => {
    // Vertical share bars sit around the viewport centre and already paint
    // near the top of a tall document — not the reported problem.
    const plan = planFixedOverlayShift(measurement([candidate(0, 380, 200)]));

    expect(plan.indices).toEqual([]);
  });

  it("does not shift a descendant of an element it already shifted", () => {
    // The parent's translate carries the child; shifting both would move the
    // child twice as far and push it off the bottom of the image.
    const plan = planFixedOverlayShift(
      measurement([candidate(0, 771, 73), candidate(1, 780, 40, 0)]),
    );

    expect(plan.indices).toEqual([0]);
  });

  it("skips descendants through a whole ancestor chain", () => {
    const plan = planFixedOverlayShift(
      measurement([
        candidate(0, 771, 73),
        candidate(1, 780, 40, 0),
        candidate(2, 785, 20, 1),
      ]),
    );

    expect(plan.indices).toEqual([0]);
  });

  it("shifts a bottom-anchored element whose unshifted ancestor is top-anchored", () => {
    const plan = planFixedOverlayShift(
      measurement([candidate(0, 0, 60), candidate(1, 790, 50, 0)]),
    );

    expect(plan.indices).toEqual([1]);
  });

  it("shifts nothing when the page fits in one viewport", () => {
    const plan = planFixedOverlayShift(
      measurement([candidate(0, 771, 73)], { docHeight: VIEWPORT_HEIGHT }),
    );

    expect(plan.shiftPx).toBe(0);
    expect(plan.indices).toEqual([]);
  });

  it("shifts nothing when the document is shorter than the viewport", () => {
    const plan = planFixedOverlayShift(
      measurement([candidate(0, 771, 73)], { docHeight: 400 }),
    );

    expect(plan.shiftPx).toBe(0);
    expect(plan.indices).toEqual([]);
  });

  it("tolerates a zero viewport height without selecting anything", () => {
    const plan = planFixedOverlayShift(
      measurement([candidate(0, 0, 10)], { viewportHeight: 0, docHeight: 0 }),
    );

    expect(plan.indices).toEqual([]);
  });

  it("shifts several independent bottom-anchored overlays together", () => {
    const plan = planFixedOverlayShift(
      measurement([
        candidate(0, 0, 67), // header — stays
        candidate(1, 771, 73), // sticky cart — shifts
        candidate(2, 700, 56), // chat bubble — shifts
      ]),
    );

    expect(plan.indices).toEqual([1, 2]);
  });

  it("returns an empty plan when there are no fixed elements", () => {
    const plan = planFixedOverlayShift(measurement([]));

    expect(plan.indices).toEqual([]);
    expect(plan.shiftPx).toBe(1926 - 844);
  });
});
