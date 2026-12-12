import { rewindEdges } from './workflow-model.ts';
import type { RunLaneStep } from './butler-client.ts';

export type GraphNodeState = 'current' | 'ran' | 'skipped' | 'idle';
export type GraphNode = { id: string; x: number; y: number; w: number; h: number; branch: boolean; runs: number; state: GraphNodeState };
/** `taken`: a rewind that happened (`count` times); otherwise one the lane allows. */
export type GraphRewind = { from: string; to: string; count: number; taken: boolean; path: string; labelX: number; labelY: number };
export type LaneGraph = {
  width: number; height: number; nodes: GraphNode[];
  /** The forward arrows: main line left to right, and down into each branch step. */
  forward: { from: string; to: string; path: string; branch: boolean }[];
  rewinds: GraphRewind[];
  /** The lane's uncounted re-entry (exit → enter of the landing lock), drawn under the main line. */
  reentry?: { from: string; to: string; count: number; path: string; labelX: number; labelY: number };
};

const gap = 12;
const height = 34;
const branchHeight = 30;
const lift = 14;
const width = (id: string) => Math.max(52, Math.round(id.length * 7 + 16));

/**
 * Lays a lane out for a run: the main line in declared order, each fixup_only or rewind_only step under the main step
 * before it, a gate's on_fail rewind as an arc above (the taken ones carry their count) and the landing lock's uncounted
 * re-entry as an arc below. Generic over the lane: nothing here knows a step by name.
 */
export function laneGraph(steps: readonly RunLaneStep[], run: {
  runs: Readonly<Record<string, number>>; currentStep?: string; skipped: readonly string[];
  rewinds: readonly { from: string; to: string; count: number }[];
  reentry?: { enter: string; exit: string; count: number };
}): LaneGraph {
  const branchOf = (step: RunLaneStep) => Boolean(step.fixup_only || step.rewind_only);
  const declared = rewindEdges(steps);
  const edges = [...declared.map(edge => ({ ...edge, count: 0 }))];
  for (const taken of run.rewinds) {
    const known = edges.find(edge => edge.from === taken.from && edge.to === taken.to);
    if (known) known.count += taken.count;
    else if (steps.some(step => step.id === taken.from) && steps.some(step => step.id === taken.to)) edges.push({ ...taken });
  }
  const above = edges.filter(edge => !branchOf(steps.find(step => step.id === edge.from)!));
  const mainY = 20 + lift * above.length;
  const branchY = mainY + height + 20;
  const skipped = new Set(run.skipped);
  const nodes: GraphNode[] = [];
  let x = 4;
  let parent: GraphNode | undefined;
  let branchX = 0;
  for (const step of steps) {
    const branch = branchOf(step);
    const w = width(step.id);
    const runs = run.runs[step.id] ?? 0;
    const state: GraphNodeState = step.id === run.currentStep ? 'current' : skipped.has(step.id) ? 'skipped' : runs ? 'ran' : 'idle';
    if (branch && parent) {
      const at = Math.max(branchX, parent.x);
      nodes.push({ id: step.id, x: at, y: branchY, w, h: branchHeight, branch, runs, state });
      branchX = at + w + gap;
      continue;
    }
    const node = { id: step.id, x, y: mainY, w, h: height, branch: false, runs, state };
    nodes.push(node);
    parent = node;
    x += w + gap;
    branchX = Math.max(branchX, node.x);
  }
  const at = new Map(nodes.map(node => [node.id, node]));
  const mid = (node: GraphNode) => node.x + node.w / 2;
  const forward: LaneGraph['forward'] = [];
  const main = nodes.filter(node => !node.branch);
  main.slice(1).forEach((node, index) => {
    const before = main[index];
    forward.push({ from: before.id, to: node.id, branch: false,
      path: `M${before.x + before.w},${mainY + height / 2} L${node.x - 2},${mainY + height / 2}` });
  });
  let owner: GraphNode | undefined;
  for (const step of steps) {
    const node = at.get(step.id)!;
    if (!node.branch) { owner = node; continue; }
    if (owner) forward.push({ from: owner.id, to: node.id, branch: true, path: `M${mid(owner)},${mainY + height} L${mid(node)},${branchY - 2}` });
  }
  // Longer arcs ride higher, so nested ones do not cross.
  const ordered = [...above].sort((a, b) => Math.abs(mid(at.get(a.from)!) - mid(at.get(a.to)!)) - Math.abs(mid(at.get(b.from)!) - mid(at.get(b.to)!)));
  const rewinds: GraphRewind[] = ordered.map((edge, level) => {
    const from = mid(at.get(edge.from)!);
    const to = mid(at.get(edge.to)!);
    const control = mainY - 6 - lift * (level + 1);
    const peak = mainY - 2 - 0.75 * (mainY - 2 - control);
    return { ...edge, taken: edge.count > 0, path: `M${from},${mainY - 2} C${from},${control} ${to},${control} ${to},${mainY - 4}`,
      labelX: (from + to) / 2, labelY: peak - 3 };
  });
  for (const edge of edges.filter(item => !above.includes(item))) {
    const source = at.get(edge.from)!;
    const target = at.get(edge.to)!;
    const y = source.y + source.h / 2;
    rewinds.push({ ...edge, taken: edge.count > 0,
      path: `M${source.x - 2},${y} C${mid(target)},${y} ${mid(target)},${y} ${mid(target)},${mainY + height + 4}`,
      labelX: (source.x + mid(target)) / 2, labelY: y - 4 });
  }
  const hasBranch = nodes.some(node => node.branch);
  let bottom = hasBranch ? branchY + branchHeight : mainY + height;
  let reentry: LaneGraph['reentry'];
  const exit = run.reentry && at.get(run.reentry.exit);
  const enter = run.reentry && at.get(run.reentry.enter);
  if (run.reentry && exit && enter && !exit.branch && !enter.branch && exit.x > enter.x) {
    const control = bottom + 26;
    reentry = { from: exit.id, to: enter.id, count: run.reentry.count,
      path: `M${mid(exit)},${mainY + height + 2} C${mid(exit)},${control} ${mid(enter)},${control} ${mid(enter)},${mainY + height + 4}`,
      labelX: (mid(exit) + mid(enter)) / 2, labelY: control + 2 };
    bottom = control + 8;
  }
  return { width: Math.max(x - gap + 4, branchX + 4), height: bottom + 6, nodes, forward, rewinds, ...(reentry ? { reentry } : {}) };
}
