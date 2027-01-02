import { isNonEmptyText, isTextList, type LaneNext, type LanePipeline } from './lane.ts';
import { isRecord } from './wire/client/wire.ts';

export type LaneGraphStep = {
  id: string;
  next?: readonly LaneNext[];
};

export type LaneForwardEdge = {
  from: string;
  to: string;
  when?: string;
  implicit?: boolean;
};

export const PIPELINE_PROGRESS_FORMAT = 1;
export const PIPELINE_UNIT_STATES = ['waiting', 'running', 'done', 'rework', 'failed'] as const;
export type PipelineUnitState = (typeof PIPELINE_UNIT_STATES)[number];

export type PipelineUnit = {
  id: string;
  label: string;
  step: string;
  state: PipelineUnitState;
  note?: string;
  waiting_for?: string[];
};

export type PipelineProgressView = {
  progress: string;
  label?: string;
  steps: string[];
  status: 'ok' | 'missing' | 'invalid';
  units?: PipelineUnit[];
  error?: string;
};

export type PipelineProgressParse =
  | { ok: true; units: PipelineUnit[] }
  | { ok: false; error: string };

const unitStates = new Set<string>(PIPELINE_UNIT_STATES);

export function forwardEdges(steps: readonly LaneGraphStep[]): LaneForwardEdge[] {
  const edges: LaneForwardEdge[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.next === undefined) {
      const next = steps[i + 1];
      if (next) edges.push({ from: step.id, to: next.id, implicit: true });
      continue;
    }
    for (const item of step.next) {
      if (typeof item === 'string') {
        edges.push({ from: step.id, to: item });
      } else {
        edges.push({ from: step.id, to: item.to, ...(item.when !== undefined ? { when: item.when } : {}) });
      }
    }
  }
  return edges;
}

function adjacency(edges: readonly LaneForwardEdge[]): Map<string, LaneForwardEdge[]> {
  const map = new Map<string, LaneForwardEdge[]>();
  for (const edge of edges) {
    const list = map.get(edge.from);
    if (list) list.push(edge);
    else map.set(edge.from, [edge]);
  }
  return map;
}

function reachableFrom(starts: readonly string[], nextBy: ReadonlyMap<string, readonly LaneForwardEdge[]>): Set<string> {
  const seen = new Set<string>();
  const queue = [...starts];
  for (const id of queue) seen.add(id);
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const edge of nextBy.get(id) ?? []) {
      if (seen.has(edge.to)) continue;
      seen.add(edge.to);
      queue.push(edge.to);
    }
  }
  return seen;
}

function classifyConditionalEdges(edges: readonly LaneForwardEdge[]): Set<LaneForwardEdge> {
  const byFrom = adjacency(edges);
  const conditional = new Set<LaneForwardEdge>();
  for (const outs of byFrom.values()) {
    if (outs.length < 2) continue;
    if (!outs.some(edge => edge.when !== undefined)) continue;
    const first = outs[0]!;
    const rest = outs.slice(1);
    const otherWhen = rest.filter(edge => edge.when !== undefined);
    const reconverges = otherWhen.some(edge => reachableFrom([edge.to], byFrom).has(first.to));
    if (reconverges || first.when === undefined) {
      for (const edge of rest) {
        if (edge.when !== undefined) conditional.add(edge);
      }
    } else {
      for (const edge of outs) {
        if (edge.when !== undefined) conditional.add(edge);
      }
    }
  }
  return conditional;
}

function entrySteps(steps: readonly LaneGraphStep[], edges: readonly LaneForwardEdge[]): string[] {
  if (steps.length === 0) return [];
  const incoming = new Set(edges.map(edge => edge.to));
  const roots = steps.filter(step => !incoming.has(step.id)).map(step => step.id);
  if (roots.length > 0) return roots;
  return [steps[0]!.id];
}

export function conditionalBranchWhen(steps: readonly LaneGraphStep[]): Map<string, string> {
  const edges = forwardEdges(steps);
  const conditionalEdgeSet = classifyConditionalEdges(edges);
  if (conditionalEdgeSet.size === 0) return new Map();
  const entries = entrySteps(steps, edges);
  const allReachable = reachableFrom(entries, adjacency(edges));
  const mainEdges = edges.filter(edge => !conditionalEdgeSet.has(edge));
  const mainReachable = reachableFrom(entries, adjacency(mainEdges));
  const whenByStep = new Map<string, string>();
  const queue: string[] = [];
  for (const edge of conditionalEdgeSet) {
    if (mainReachable.has(edge.to) || !allReachable.has(edge.to)) continue;
    if (!whenByStep.has(edge.to) && edge.when !== undefined) {
      whenByStep.set(edge.to, edge.when);
      queue.push(edge.to);
    }
  }
  const byFrom = adjacency(edges);
  while (queue.length > 0) {
    const id = queue.shift()!;
    const inherited = whenByStep.get(id)!;
    for (const edge of byFrom.get(id) ?? []) {
      if (mainReachable.has(edge.to) || whenByStep.has(edge.to)) continue;
      whenByStep.set(edge.to, edge.when ?? inherited);
      queue.push(edge.to);
    }
  }
  return whenByStep;
}

export function conditionalSteps(steps: readonly LaneGraphStep[]): Set<string> {
  const edges = forwardEdges(steps);
  const conditionalEdgeSet = classifyConditionalEdges(edges);
  if (conditionalEdgeSet.size === 0) return new Set();
  const entries = entrySteps(steps, edges);
  const allReachable = reachableFrom(entries, adjacency(edges));
  const mainEdges = edges.filter(edge => !conditionalEdgeSet.has(edge));
  const mainReachable = reachableFrom(entries, adjacency(mainEdges));
  const result = new Set<string>();
  for (const step of steps) {
    if (allReachable.has(step.id) && !mainReachable.has(step.id)) result.add(step.id);
  }
  return result;
}

export function mainPathSteps<T extends LaneGraphStep>(steps: readonly T[]): T[] {
  const conditional = conditionalSteps(steps);
  if (conditional.size === 0) return [...steps];
  return steps.filter(step => !conditional.has(step.id));
}

export function findForwardCycle(steps: readonly LaneGraphStep[]): string[] | undefined {
  const byFrom = adjacency(forwardEdges(steps));
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): string[] | undefined => {
    state.set(id, 1);
    stack.push(id);
    for (const edge of byFrom.get(id) ?? []) {
      const next = state.get(edge.to);
      if (next === 1) return [...stack.slice(stack.indexOf(edge.to)), edge.to];
      if (next === 2) continue;
      const cycle = visit(edge.to);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(id, 2);
    return undefined;
  };
  for (const step of steps) {
    if (state.has(step.id)) continue;
    const cycle = visit(step.id);
    if (cycle) return cycle;
  }
  return undefined;
}

export function pipelineOfStep(
  pipelines: readonly LanePipeline[] | undefined,
  stepId: string,
): LanePipeline | undefined {
  return pipelines?.find(pipeline => pipeline.steps.includes(stepId));
}

export function parsePipelineProgress(
  raw: unknown,
  allowedSteps: readonly string[],
): PipelineProgressParse {
  if (!isRecord(raw)) return { ok: false, error: '进度文件必须是 JSON 对象' };
  if (raw.format !== PIPELINE_PROGRESS_FORMAT) return { ok: false, error: `进度文件需要 format: ${PIPELINE_PROGRESS_FORMAT}` };
  if (!Array.isArray(raw.units)) return { ok: false, error: '进度文件 units 必须是数组' };
  const allowed = new Set(allowedSteps);
  const seen = new Set<string>();
  const units: PipelineUnit[] = [];
  for (let i = 0; i < raw.units.length; i++) {
    const item = raw.units[i];
    if (!isRecord(item)) return { ok: false, error: `units[${i}] 必须是对象` };
    if (!isNonEmptyText(item.id)) return { ok: false, error: `units[${i}] 缺少有效的 id` };
    if (seen.has(item.id)) return { ok: false, error: `单元 id 重复：${item.id}` };
    seen.add(item.id);
    if (typeof item.step !== 'string' || !allowed.has(item.step)) {
      return { ok: false, error: `单元 ${item.id} 的 step 不在流水线段内：${String(item.step)}` };
    }
    if (typeof item.state !== 'string' || !unitStates.has(item.state)) {
      return { ok: false, error: `单元 ${item.id} 的 state 无效：${String(item.state)}` };
    }
    let label = item.id;
    if ('label' in item && item.label !== undefined) {
      if (!isNonEmptyText(item.label)) return { ok: false, error: `单元 ${item.id} 的 label 必须是非空字符串` };
      label = item.label;
    }
    let note: string | undefined;
    if ('note' in item && item.note !== undefined) {
      if (!isNonEmptyText(item.note) || /[\r\n]/.test(item.note)) {
        return { ok: false, error: `单元 ${item.id} 的 note 必须是单行非空字符串` };
      }
      note = item.note;
    }
    let waitingFor: string[] | undefined;
    if ('waiting_for' in item && item.waiting_for !== undefined) {
      if (!isTextList(item.waiting_for)) return { ok: false, error: `单元 ${item.id} 的 waiting_for 必须是非空字符串数组` };
      waitingFor = item.waiting_for;
    }
    units.push({
      id: item.id,
      label,
      step: item.step,
      state: item.state as PipelineUnitState,
      ...(note !== undefined ? { note } : {}),
      ...(waitingFor !== undefined ? { waiting_for: waitingFor } : {}),
    });
  }
  return { ok: true, units };
}
