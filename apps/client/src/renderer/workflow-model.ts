/**
 * The 工作流 page's pure parts: rewind edges, the simulation timeline and the publish checklist. The shapes follow pf's
 * own JSON (`pf workflows check` / `simulate`, lanes/D26-dist/WFG/interface.md §2–3), which the host passes on; the host
 * computes the file diffs (WFS interface §2.6).
 */

import type { Lane, LaneStep, StepAccess } from './workflow-client.ts';

export type FileText = { path: string; text: string };

/** A gate's FAIL rewinds to its `on_fail` target (workflow contract); only gates rewind. */
export function rewindEdges(steps: readonly { id: string; gate: boolean; on_fail: string }[]): { from: string; to: string }[] {
  return steps.flatMap(step => step.gate && step.on_fail ? [{ from: step.id, to: step.on_fail }] : []);
}

// `pf workflows simulate` (WFG interface §3.2).
export type SimEvent = {
  seq: number;
  kind: 'step_start' | 'handoff' | 'rewind' | 'ask' | 'protected_stop' | 'landing_lock' | 'skipped' | 'wrap' | 'stop';
  step: string;
  round?: number; resume?: boolean; status?: string; summary?: string; per_owner?: boolean;
  /** `landing`: the landing lock re-entered at its `enter` step (step "", count unchanged; WFG handoff §4 D1). */
  target?: string; count?: number; max?: number; class?: 'charged' | 'owner' | 'uncounted' | 'landing';
  who?: 'owner' | 'person'; why?: string; answer?: string; action?: 'enter' | 'exit'; reason?: string;
};
export type SimFinal = 'completed' | 'failed_gate' | 'cancelled' | 'blocked' | 'awaiting_owner' | 'limit' | '';
export type SimRun = {
  name: string; file: string; auto: string; ok: boolean; error: string; final: SimFinal; steps: string[]; asks: number;
  rewinds: number; timeline: SimEvent[];
  expect: { steps?: string[]; final?: string; asks?: number; rewinds?: number } | null; mismatches: string[];
};

/** What happened at a dispatch besides its hand-off: a rewind it caused, a question, a stop, a skip, the landing lock. */
export type TimelineMark = Pick<SimEvent, 'seq' | 'kind' | 'target' | 'count' | 'max' | 'class' | 'who' | 'why' | 'answer' | 'action' | 'reason' | 'status'>;
/** One dispatch (a `step_start`), or a skipped step, on its step's lane. */
export type TimelineColumn = {
  seq: number; step: string; round?: number; resume?: boolean;
  /** The hand-off's status (done / fail / blocked / waive / rewind / cancel); none when it stopped before one. */
  status?: string; summary?: string; marks: TimelineMark[];
};
export type Timeline = { lanes: string[]; columns: TimelineColumn[]; final: SimFinal };

/**
 * The swimlane timeline of one run: a lane per step in the lane's order (`order`, then any step the run names beyond it),
 * a column per dispatch, and on it what happened until the next dispatch.
 */
export function timeline(run: SimRun, order: readonly string[]): Timeline {
  const columns: TimelineColumn[] = [];
  let current: TimelineColumn | undefined;
  const mark = (event: SimEvent): TimelineMark => {
    const { seq, kind, target, count, max, who, why, answer, action, reason, status } = event;
    return Object.fromEntries(Object.entries({ seq, kind, target, count, max, class: event.class, who, why, answer, action, reason, status })
      .filter(([, value]) => value !== undefined)) as TimelineMark;
  };
  for (const event of run.timeline) {
    if (event.kind === 'step_start') {
      current = { seq: event.seq, step: event.step, round: event.round, resume: event.resume, marks: [] };
      columns.push(current);
    } else if (event.kind === 'handoff' && current && event.step === current.step) {
      current.status = event.status;
      if (event.summary) current.summary = event.summary;
    } else if (event.kind === 'skipped') {
      columns.push({ seq: event.seq, step: event.step, marks: [mark(event)] });
    } else if (event.kind !== 'wrap' && event.kind !== 'handoff') {
      const owner = current && (event.step === current.step || event.kind === 'stop' || !event.step) ? current : undefined;
      if (owner) owner.marks.push(mark(event));
      else columns.push({ seq: event.seq, step: event.step, marks: [mark(event)] });
    }
  }
  const lanes = [...order, ...[...new Set(columns.map(column => column.step))].filter(step => step && !order.includes(step))];
  return { lanes, columns, final: run.final };
}

/** For the DAG: the steps a run dispatched, where it asked a person or stopped for one, its rewinds and skipped steps. */
export function simulationTrace(run: SimRun) {
  const visited = new Set<string>();
  const asks = new Set<string>();
  const skipped = new Set<string>();
  const rewinds: { from: string; to: string }[] = [];
  for (const event of run.timeline) {
    if (event.kind === 'step_start') visited.add(event.step);
    else if ((event.kind === 'ask' || event.kind === 'protected_stop') && event.step) asks.add(event.step);
    else if (event.kind === 'skipped') skipped.add(event.step);
    // A landing-lock re-entry is no gate's rewind: the DAG draws only those.
    else if (event.kind === 'rewind' && event.class !== 'landing' && event.target && !rewinds.some(edge => edge.from === event.step && edge.to === event.target)) {
      rewinds.push({ from: event.step, to: event.target });
    }
  }
  return { visited, asks, skipped, rewinds };
}

// `pf workflows check`'s review list (WFG interface §2.1): what a person reads before publishing.
// The host makes `file` relative to the lane and gives a script's whole `text` in the publish preview (WFS §0.1, §2.7).
export type ReviewItem =
  | { kind: 'script'; path: string; sha256: string; size: number; referenced_by: { step: string; via: string }[]; text?: string }
  | { kind: 'key'; key: string; step: string; file: string; line?: number; path: string; value: string };
export type ChecklistItem = {
  id: string; kind: 'script' | 'key'; title: string; detail: string;
  /** A script's whole text; absent when the draft does not hold the file. */
  content?: string;
};

const fileName = (path: string) => path.split('/').at(-1) ?? path;

/**
 * Every item a person confirms before publishing, scripts first (owner 12-03: each script shown in full), then the
 * high-risk keys, each group by path.
 */
export function reviewChecklist(review: readonly ReviewItem[], files: readonly FileText[] = []): ChecklistItem[] {
  const texts = new Map(files.map(file => [file.path, file.text]));
  const scripts = review.flatMap(item => item.kind === 'script' ? [item] : []).sort((a, b) => a.path.localeCompare(b.path));
  const keys = review.flatMap(item => item.kind === 'key' ? [item] : [])
    .sort((a, b) => a.path.localeCompare(b.path) || a.key.localeCompare(b.key));
  return [
    ...scripts.map((item): ChecklistItem => {
      const content = item.text ?? texts.get(item.path);
      return {
        id: `script:${item.path}`, kind: 'script', title: item.path,
        detail: item.referenced_by.length ? `引用：${item.referenced_by.map(ref => `${ref.step}（${ref.via}）`).join('、')}` : '未被任何步骤引用',
        ...(content !== undefined ? { content } : {}),
      };
    }),
    ...keys.map((item): ChecklistItem => ({
      id: `key:${item.key}:${item.step}`, kind: 'key', title: `${item.step ? `${item.step} · ` : ''}${item.key} = ${item.value}`,
      detail: `${fileName(item.file)}${item.line ? ` 第 ${item.line} 行` : ''} · ${item.path}`,
    })),
  ];
}

// ---- A step's access (workflow contract, "access keys") ----

const filesWords = { any: '不限', workspace: '仅工单目录', 'read-only': '不改仓库' } as const;
const networkWords = { open: '开', off: '关' } as const;
const denyWords = (deny: readonly string[]) => deny.length ? deny.join('、') : '无';

/** Every key of a step's access in words, the built-in default of an undeclared key marked (the inspector). */
export function accessText(access: StepAccess | undefined): string {
  const mark = (declared: boolean) => declared ? '' : '（默认）';
  return [
    `文件 ${filesWords[access?.files ?? 'any']}${mark(access?.files !== undefined)}`,
    `联网 ${networkWords[access?.network ?? 'off']}${mark(access?.network !== undefined)}`,
    `禁止 ${denyWords(access?.deny ?? [])}${mark(access?.deny !== undefined)}`,
  ].join(' · ');
}

/** The keys a step's access declares, in one short phrase; '' when none (the step table). */
export function accessSummary(access: StepAccess | undefined): string {
  const parts = [
    access?.files !== undefined && `文件 ${filesWords[access.files]}`,
    access?.network !== undefined && `联网 ${networkWords[access.network]}`,
    access?.deny !== undefined && `禁止 ${denyWords(access.deny)}`,
  ].filter((part): part is string => Boolean(part));
  return parts.length ? `工具权限 ${parts.join('，')}` : '';
}

// ---- The editor's patch cards (workflow-patch.tsx) ----

/**
 * What the host answered a workflow-author session's patch (workflows.ts patchResult): accepted, rev N became N+1;
 * refused, the rev stayed. `notes`: the findings it listed after that line. Undefined for anything else — a stale base, a
 * call still running or failed, another tool — which keeps the regular tool card.
 */
export type PatchOutcome = { kind: 'accepted'; from: number; to: number; notes: string[] } | { kind: 'rejected'; rev: number; notes: string[] };

export function patchOutcome(run: { name: string; status: string; result?: string }): PatchOutcome | undefined {
  if ((run.name !== 'wf_apply_patch' && run.name !== 'wf_test_upsert') || run.status !== 'success' || !run.result) return;
  const [head, ...rest] = run.result.split('\n');
  const notes = rest.filter(line => line.trim());
  const accepted = /^rev (\d+) → (\d+) ✓$/.exec(head);
  if (accepted) return { kind: 'accepted', from: Number(accepted[1]), to: Number(accepted[2]), notes };
  const rejected = /^被拒（rev 仍为 (\d+)）/.exec(head);
  if (rejected) return { kind: 'rejected', rev: Number(rejected[1]), notes };
}

export type StepChange = { id: string; change: 'added' | 'removed' | 'changed'; fields: string[] };
export type PatchSummary = { steps: StepChange[]; lane: string[]; files: { path: string; status: 'added' | 'removed' | 'modified' }[] };
/** A rev as its summary reads it: `pf workflows show` (null when pf could not describe it) and its files. */
export type RevContent = { show: Lane | null; files: readonly FileText[] };

// A step's keys as the page names them (StepInspector); paths are left out: each rev lies in a directory of its own.
const stepFields: [string, (step: LaneStep) => unknown][] = [
  ['门禁', step => step.gate], ['失败回退至', step => step.on_fail], ['可豁免', step => step.waivable], ['可跳过', step => step.skippable],
  ['仅回退', step => step.rewind_only], ['人工确认点', step => step.protected_stop], ['可人工合并', step => step.human_mergeable],
  ['能力档', step => step.model_tier], ['候选模型', step => step.model_candidates], ['预算', step => step.budget],
  ['资源', step => step.resources], ['AIHub 授权', step => step.hub.verbs], ['工具权限', step => step.access ?? null], ['收尾属性', step => step.wrap_attrs],
  ['Skill', step => step.skill && [step.skill.name, step.skill.from, step.skill.commands]], ['定义', step => step.definition.from],
];
const laneFields: [string, (lane: Lane) => unknown][] = [
  ['描述', lane => lane.description], ['验收', lane => lane.acceptance], ['独占', lane => lane.exclusive],
  ['自动回退上限', lane => lane.max_rewinds], ['落地锁', lane => lane.landing_lock], ['epic', lane => lane.epic],
];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * What a patch changed, from its two revs: the steps it added, removed or changed with the keys that changed (a rewritten
 * `steps/<id>.md` is that step's 定义, a rewritten `skills/<name>.md` the Skill of every step using it), the lane's own
 * keys (and the steps' order), and its files. A rev pf could not describe leaves only the files.
 */
export function patchSummary(before: RevContent, after: RevContent): PatchSummary {
  const old = new Map(before.files.map(file => [file.path, file.text]));
  const now = new Map(after.files.map(file => [file.path, file.text]));
  const files = [...new Set([...old.keys(), ...now.keys()])].sort((a, b) => a.localeCompare(b)).flatMap(path =>
    old.get(path) === now.get(path) ? [] : [{ path, status: !old.has(path) ? 'added' as const : !now.has(path) ? 'removed' as const : 'modified' as const }]);
  if (!before.show || !after.show) return { steps: [], lane: [], files };
  const was = new Map(before.show.steps.map(step => [step.id, step]));
  const is = new Map(after.show.steps.map(step => [step.id, step]));
  const touched = new Set(files.map(file => file.path));
  const steps: StepChange[] = after.show.steps.flatMap((step): StepChange[] => {
    const previous = was.get(step.id);
    if (!previous) return [{ id: step.id, change: 'added', fields: [] }];
    const fields = stepFields.filter(([, read]) => !same(read(previous), read(step))).map(([label]) => label);
    if (touched.has(`steps/${step.id}.md`) && !fields.includes('定义')) fields.push('定义');
    if (step.skill && touched.has(`skills/${step.skill.name}.md`) && !fields.includes('Skill')) fields.push('Skill');
    return fields.length ? [{ id: step.id, change: 'changed', fields }] : [];
  });
  for (const step of before.show.steps) if (!is.has(step.id)) steps.push({ id: step.id, change: 'removed', fields: [] });
  const lane = laneFields.filter(([, read]) => !same(read(before.show!), read(after.show!))).map(([label]) => label);
  const kept = (steps: readonly LaneStep[], other: Map<string, LaneStep>) => steps.filter(step => other.has(step.id)).map(step => step.id);
  if (!same(kept(before.show.steps, is), kept(after.show.steps, was))) lane.push('步骤顺序');
  return { steps, lane, files };
}

/** A summary in one line, a patch card's head. */
export function patchSummaryText(summary: PatchSummary): string {
  return [
    ...summary.steps.map(step => step.change === 'added' ? `新增 ${step.id}` : step.change === 'removed' ? `删除 ${step.id}` : `${step.id}：${step.fields.join('、')}`),
    ...summary.lane.length ? [`工作流：${summary.lane.join('、')}`] : [],
    summary.files.length ? `${summary.files.length} 个文件` : '没有改动',
  ].join(' · ');
}
