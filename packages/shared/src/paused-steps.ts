// Paused automation steps. A paused step is skipped: whoever reaches it carries on at
// the step after it. Pausing an If skips the If AND everything inside its arms. One
// implementation for the runner, the publish gate and the canvas.

export interface GraphNode {
  readonly type: string;
  readonly paused?: unknown;
  readonly next?: unknown;
  readonly onTrue?: unknown;
  readonly onFalse?: unknown;
}

/** The structural part of an automation definition these helpers need. */
export interface StepGraph {
  readonly startNode: string;
  readonly nodes: Readonly<Record<string, GraphNode>>;
}

const edges = (n: GraphNode | undefined): string[] =>
  n ? [n.next, n.onTrue, n.onFalse].filter((t): t is string => typeof t === 'string' && t.length > 0) : [];

function reachable(g: StepGraph, start: string, skip?: string): Set<string> {
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length) {
    const id = queue.pop()!;
    if (id === skip || seen.has(id)) continue;
    seen.add(id);
    queue.push(...edges(g.nodes[id]));
  }
  return seen;
}

/** Longest-path depth from the start. */
function depths(g: StepGraph): Map<string, number> {
  const depth = new Map([[g.startNode, 0]]);
  let guard = Object.keys(g.nodes).length + 1;
  for (let changed = true; changed && guard-- > 0; ) {
    changed = false;
    for (const [id, node] of Object.entries(g.nodes)) {
      const d = depth.get(id);
      if (d === undefined) continue;
      for (const t of edges(node)) {
        if ((depth.get(t) ?? -1) < d + 1) {
          depth.set(t, d + 1);
          changed = true;
        }
      }
    }
  }
  return depth;
}

function shallowest(g: StepGraph, ids: Iterable<string>): string | undefined {
  const depth = depths(g);
  return [...ids].sort((a, b) => (depth.get(a) ?? Infinity) - (depth.get(b) ?? Infinity))[0];
}

/** Where an If's two arms rejoin (`C`) and the steps strictly inside it (`S`, the If
 *  included). `C` is undefined when the arms never meet again. */
export function branchMerge(g: StepGraph, conditionId: string): { S: Set<string>; C: string | undefined } {
  const none = { S: new Set([conditionId]), C: undefined };
  const arms = edges(g.nodes[conditionId]);
  if (arms.length < 2) return none;
  const other = reachable(g, arms[1]!);
  const C = shallowest(g, [...reachable(g, arms[0]!)].filter((id) => other.has(id)));
  if (C === undefined) return none;
  const belowC = reachable(g, C);
  const S = new Set([...reachable(g, conditionId)].filter((id) => !belowC.has(id)));
  S.add(conditionId);
  return { S, C };
}

/**
 * What pausing `id` skips, and the step a person carries on at (null = nothing is
 * left, the journey ends). For an If, in order:
 *   1. the arms rejoin → carry on at the join;
 *   2. one arm is just an Exit (an "if X, stop" guard) → carry on along the other arm;
 *   3. otherwise the whole branch is skipped → carry on at whatever it leads to.
 */
export function pauseUnit(g: StepGraph, id: string): { ids: Set<string>; next: string | null } {
  const node = g.nodes[id];
  if (node?.type !== 'condition') return { ids: new Set([id]), next: edges(node)[0] ?? null };
  const merge = branchMerge(g, id);
  if (merge.C !== undefined) return { ids: merge.S, next: merge.C };

  const without = reachable(g, g.startNode, id);
  const exits = edges(node).filter((t) => g.nodes[t]?.type === 'exit');
  if (exits.length === 1) {
    return {
      ids: new Set([id, ...exits.filter((t) => !without.has(t))]),
      next: edges(node).find((t) => t !== exits[0]) ?? null,
    };
  }
  const ids = new Set([...reachable(g, id)].filter((n) => !without.has(n)));
  const boundary = [...ids].flatMap((n) => edges(g.nodes[n])).filter((t) => !ids.has(t));
  return { ids, next: shallowest(g, boundary) ?? null };
}

/** Every skipped step → the LIVE step a person standing there carries on at (null = the
 *  journey ends). Steps that run normally are not in the map. */
export function skippedSteps(g: StepGraph): Map<string, string | null> {
  const direct = new Map<string, string | null>();
  for (const [id, node] of Object.entries(g.nodes)) {
    if (node.paused !== true) continue;
    const unit = pauseUnit(g, id);
    // A real continuation wins over "ends here": a branch that ends, inside a paused
    // If that rejoins, carries on at the rejoin.
    for (const n of unit.ids) if (unit.next !== null || !direct.has(n)) direct.set(n, unit.next);
  }
  const out = new Map<string, string | null>();
  for (const id of direct.keys()) {
    let at: string | null = id;
    // Bounded: every hop goes strictly down an acyclic graph.
    for (let i = 0; at !== null && direct.has(at) && i <= direct.size; i += 1) at = direct.get(at)!;
    out.set(id, at);
  }
  return out;
}
