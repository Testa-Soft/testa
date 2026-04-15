import { describe, it, expect } from "vitest";
import { detectCycle, topologicalLayers } from "../../src/core/dag.js";
import { DagValidationError } from "../../src/core/errors.js";

describe("detectCycle", () => {
  it("returns null for acyclic graph", () => {
    const adj = new Map([
      ["a", ["b"]],
      ["b", ["c"]],
      ["c", []],
    ]);
    expect(detectCycle(adj)).toBeNull();
  });

  it("detects simple cycle", () => {
    const adj = new Map([
      ["a", ["b"]],
      ["b", ["a"]],
    ]);
    const cycle = detectCycle(adj);
    expect(cycle).not.toBeNull();
    expect(cycle!.length).toBeGreaterThanOrEqual(2);
  });

  it("detects cycle in larger graph", () => {
    const adj = new Map([
      ["a", ["b"]],
      ["b", ["c"]],
      ["c", ["a"]],
    ]);
    const cycle = detectCycle(adj);
    expect(cycle).not.toBeNull();
  });

  it("returns null for disconnected acyclic graph", () => {
    const adj = new Map([
      ["a", []],
      ["b", []],
      ["c", []],
    ]);
    expect(detectCycle(adj)).toBeNull();
  });
});

describe("topologicalLayers", () => {
  it("single node, no deps", () => {
    const layers = topologicalLayers(["a"], new Map([["a", []]]));
    expect(layers).toEqual([["a"]]);
  });

  it("parallel nodes (no deps)", () => {
    const layers = topologicalLayers(
      ["a", "b", "c"],
      new Map([
        ["a", []],
        ["b", []],
        ["c", []],
      ]),
    );
    expect(layers).toHaveLength(1);
    expect(layers[0]).toHaveLength(3);
  });

  it("sequential chain", () => {
    const layers = topologicalLayers(
      ["a", "b", "c"],
      new Map([
        ["a", []],
        ["b", ["a"]],
        ["c", ["b"]],
      ]),
    );
    expect(layers).toEqual([["a"], ["b"], ["c"]]);
  });

  it("diamond DAG", () => {
    const layers = topologicalLayers(
      ["a", "b", "c", "d"],
      new Map([
        ["a", []],
        ["b", ["a"]],
        ["c", ["a"]],
        ["d", ["b", "c"]],
      ]),
    );
    expect(layers).toHaveLength(3);
    expect(layers[0]).toEqual(["a"]);
    expect(new Set(layers[1])).toEqual(new Set(["b", "c"]));
    expect(layers[2]).toEqual(["d"]);
  });

  it("throws on cycle", () => {
    expect(() =>
      topologicalLayers(
        ["a", "b"],
        new Map([
          ["a", ["b"]],
          ["b", ["a"]],
        ]),
      ),
    ).toThrow(DagValidationError);
  });

  it("throws on unknown dependency", () => {
    expect(() =>
      topologicalLayers(
        ["a"],
        new Map([["a", ["nonexistent"]]]),
      ),
    ).toThrow(DagValidationError);
  });
});
