import {
  deriveCardStatus, sessionLane, workedBySession,
  type Blocker, type CardRow, type ContextUsage, type LocalCardFacts,
} from '@polyforge/contract';
import { wistatus } from '@polyforge/contract/host';
import type { Cell } from '@polyforge/workspace';
import { cardFactsFor } from './card-facts.ts';

export type CardWorkItem = {
  id: string;
  slug: string;
  project: string;
  profile: string;
  status: string;
  goal: string;
  bundle_name?: string;
  lanePinned?: boolean;
  createdAt?: string;
  source?: string;
  approval?: boolean;
  brief?: CardRow['brief'];
  review?: { verdict: CardRow['verdict'] } | null;
  waitsOnOwner?: boolean;
  blockers?: readonly Blocker[];
  priority?: CardRow['priority'];
  waiting: string[];
};

export type ActiveJobInfo = {
  id: string;
  currentStep?: string;
  model?: string;
  context?: ContextUsage;
};

export type CardTaskItem = {
  id: string;
  project: string;
  status: string;
  goal: string;
  model?: string;
};

export function heldStep(wi: string, project: string, facts: LocalCardFacts) {
  const held = facts.manual.some(row => row.wi === wi && row.project === project && row.state !== 'paused');
  return held ? { currentStep: sessionLane } : {};
}

function projectTicketCard(input: {
  cell: Cell;
  wi: string;
  project: string;
  slug?: string;
  row?: CardWorkItem;
  facts: LocalCardFacts;
  lanes: ReadonlySet<string> | null;
  jobs: ReadonlyMap<string, ActiveJobInfo>;
  workspaceOf: ReadonlyMap<string, string>;
}): CardRow | undefined {
  const { cell, wi, project, slug, row, facts, lanes, jobs, workspaceOf } = input;
  const run = facts.runs.find(entry => entry.wi === wi && entry.project === project);
  const submitted = facts.submitted.find(entry => entry.wi === wi && entry.project === project);
  const state = deriveCardStatus(cardFactsFor(row ?? { id: wi, status: '', project, ...(slug ? { slug } : {}) }, facts, lanes));
  if (!state) return undefined;
  const job = jobs.get(wi);
  const localRun = run && !run.returnedToDraft && state.group !== 'queue' ? run : undefined;
  const step = localRun ? localRun.step : job?.currentStep;
  const workflow = localRun
    ? localRun.workflow
    : state.group !== 'queue' && row?.bundle_name && !workedBySession(row.bundle_name) ? row.bundle_name : undefined;
  const waiting = state.status === 'queued' && submitted
    ? (submitted.waiting ? 'waiting' : submitted.reason ? undefined : 'taking')
    : undefined;
  const workspace = workspaceOf.get(`${cell.profile}\n${project}`) ?? cell.cwd;
  const queueFields = state.group === 'queue' && row ? {
    ...(row.priority ? { priority: row.priority } : {}),
    ...(row.createdAt ? { createdAt: row.createdAt } : {}),
    ...(row.waiting.length ? { waitingFor: row.waiting } : {}),
    ...(row.source === wistatus.SourceButler ? { butlerMade: true as const } : {}),
    ...(row.brief ? { brief: row.brief } : {}),
    ...(row.review ? { verdict: row.review.verdict } : {}),
    ...(row.approval && row.status === wistatus.StatusNeedsOwner ? { approval: true as const } : {}),
    ...((state.status === 'awaiting_analysis' || state.status === 'ready') && !row.bundle_name ? { noWorkflow: true as const } : {}),
  } : {};
  return {
    key: `wi:${cell.profile}:${wi}`, wi, profile: cell.profile, workspace, project,
    ...(row?.slug || slug ? { slug: row?.slug ?? slug } : {}),
    ...(row?.goal ? { goal: row.goal } : {}),
    ...(workflow ? { workflow } : {}),
    ...(localRun?.workflowVersion ? { workflowVersion: localRun.workflowVersion } : {}),
    ...(localRun?.stepIndex !== undefined ? { stepIndex: localRun.stepIndex } : {}),
    ...(localRun?.stepCount !== undefined ? { stepCount: localRun.stepCount } : {}),
    status: state.status, group: state.group,
    ...(state.reason ? { reason: state.reason } : {}),
    ...(state.retry ? { retry: state.retry } : {}),
    ...(waiting ? { waiting } : {}),
    ...(state.quota ? { quota: state.quota } : {}),
    ...(step ? { step } : {}),
    ...(localRun?.opener && { opener: localRun.opener }),
    ...(localRun?.openerName && { openerName: localRun.openerName }),
    ...(run?.butler?.sessionId && { session: run.butler.sessionId }),
    ...(job?.model ? { model: job.model } : {}),
    ...(job?.context ? { context: job.context } : {}),
    ...queueFields,
  };
}

export function projectCellCards(input: {
  cell: Cell;
  facts: LocalCardFacts;
  lanes: ReadonlySet<string> | null;
  jobs: readonly ActiveJobInfo[];
  rowByKey: ReadonlyMap<string, CardWorkItem>;
  tasks: readonly CardTaskItem[];
  workspaceOf: ReadonlyMap<string, string>;
}): CardRow[] {
  const { cell, facts, lanes, rowByKey, tasks, workspaceOf } = input;
  const jobs = new Map(input.jobs.map(job => [job.id, job]));
  const candidates: { wi: string; project: string; slug?: string }[] = [];
  const seen = new Set<string>();
  const add = (wi: string, project: string, slug?: string) => {
    if (seen.has(wi)) return;
    seen.add(wi);
    candidates.push({ wi, project, ...(slug ? { slug } : {}) });
  };
  for (const run of facts.runs) add(run.wi, run.project, run.slug);
  for (const row of facts.submitted) add(row.wi, row.project, row.slug);
  for (const row of rowByKey.values()) if (row.profile === cell.profile) add(row.id, row.project, row.slug);
  const out: CardRow[] = [];
  for (const { wi, project, slug } of candidates) {
    const row = rowByKey.get(`${cell.profile}\n${wi}`);
    const card = projectTicketCard({ cell, wi, project, slug, row, facts, lanes, jobs, workspaceOf });
    if (card) out.push(card);
  }
  for (const task of tasks) {
    if (task.status !== 'running' && task.status !== 'in_progress') continue;
    const workspace = workspaceOf.get(`${cell.profile}\n${task.project}`) ?? cell.cwd;
    out.push({
      key: `task:${cell.profile}:${task.id}`, taskId: task.id, profile: cell.profile,
      workspace, project: task.project, goal: task.goal, status: 'running', group: 'running',
      ...(task.model ? { model: task.model } : {}),
    });
  }
  return out;
}
