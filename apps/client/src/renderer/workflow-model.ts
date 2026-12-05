/**
 * The 工作流 page's pure parts: rewind edges, the simulation timeline and the publish checklist. The shapes follow pf's
 * own JSON (`pf workflows check` / `simulate`, lanes/D26-dist/WFG/interface.md §2–3), which the host passes on; the host
 * computes the file diffs (WFS interface §2.6).
 */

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
