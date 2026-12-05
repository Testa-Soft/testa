import { DagValidationError } from "./errors.js";

/**
 * Detect cycles in a directed graph using DFS.
 * Returns the cycle path if found, null otherwise.
 */
export function detectCycle(
  adjacency: ReadonlyMap<string, readonly string[]>,
): readonly string[] | null {
  const visited = new Set<string>();
  const inStack = new Set<string>();
  const path: string[] = [];

  function dfs(node: string): readonly string[] | null {
    visited.add(node);
    inStack.add(node);
    path.push(node);

    const neighbors = adjacency.get(node) ?? [];
    for (const neighbor of neighbors) {
      if (!visited.has(neighbor)) {
        const cycle = dfs(neighbor);
        if (cycle) return cycle;
      } else if (inStack.has(neighbor)) {
        const cycleStart = path.indexOf(neighbor);
        return [...path.slice(cycleStart), neighbor];
      }
    }

    path.pop();
    inStack.delete(node);
    return null;
  }

  for (const node of adjacency.keys()) {
    if (!visited.has(node)) {
      const cycle = dfs(node);
      if (cycle) return cycle;
    }
  }

  return null;
}

/**
 * Topological sort using Kahn's algorithm.
 * Returns execution layers — each layer contains steps that can run in parallel.
 */
export function topologicalLayers(
  nodes: readonly string[],
  dependencies: ReadonlyMap<string, readonly string[]>,
): readonly (readonly string[])[] {
  // Build adjacency + in-degree
  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const node of nodes) {
    adjacency.set(node, []);
    inDegree.set(node, 0);
  }

  for (const node of nodes) {
    const deps = dependencies.get(node) ?? [];
    for (const dep of deps) {
      if (!adjacency.has(dep)) {
        throw new DagValidationError(
          `Step "${node}" depends on unknown step "${dep}"`,
        );
      }
      adjacency.get(dep)!.push(node);
      inDegree.set(node, (inDegree.get(node) ?? 0) + 1);
    }
  }

  // Check for cycles
  const depAdjacency = new Map<string, readonly string[]>();
  for (const node of nodes) {
    depAdjacency.set(node, dependencies.get(node) ?? []);
  }
  const cycle = detectCycle(depAdjacency);
  if (cycle) {
    throw new DagValidationError(
      `Cycle detected: ${cycle.join(" → ")}`,
    );
  }

  // Kahn's algorithm — layer by layer
  const layers: string[][] = [];
  const remaining = new Map(inDegree);

  while (remaining.size > 0) {
    const layer = [...remaining.entries()]
      .filter(([_, degree]) => degree === 0)
      .map(([node]) => node);

    if (layer.length === 0) {
      throw new DagValidationError("Unable to resolve dependency order");
    }

    layers.push(layer);

    for (const node of layer) {
      remaining.delete(node);
      for (const dependent of adjacency.get(node) ?? []) {
        if (remaining.has(dependent)) {
          remaining.set(dependent, remaining.get(dependent)! - 1);
        }
      }
    }
  }

  return layers;
}
