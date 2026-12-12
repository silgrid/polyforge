// layout.ts — the v1 execution capsule's layout and record types
// (polyforge#286 dev.29 B3; Go: internal/common/capsule/capsule.go,
// epicchildren.go). The capsule is a git worktree whose history is the
// revision chain; the records below are its JSON files, and their bytes are
// frozen (at dev.28, plan-arch §4.1; kept for a rollback to dev.31): a
// capsule one release wrote resumes under the other. Each record is a TS interface keyed by the JSON
// field names (absent = the Go zero value) and a Go type descriptor of the
// same name for @polyforge/contract/host's marshal/decode, field order
// and omitempty as Go declares them (conformance/tables/capsule-vectors.json).

import { go, type GoType } from '../../../contract/index.ts';

// Capsule directory layout (relative to the capsule root).
export const DirArtifacts = 'artifacts';
export const DirDownloads = 'artifacts/downloads';
export const DirLogs = 'logs';
export const DirRepos = 'repos';
export const DirRuntimeState = 'runtime-state';
export const DirSession = 'session';
export const DirWorkflows = 'workflows';
export const CapsuleJSON = 'capsule.json';
export const WorkItemJSON = 'runtime-state/work-item.json';
export const ExecutionJSON = 'runtime-state/execution.json';
/** The claim-time memory snapshot rendered into every step prompt. */
export const RecalledMemoriesJSON = 'runtime-state/recalled-memories.json';
/** The claimed project's effective memory policy. */
export const MemoryPolicyJSON = 'runtime-state/memory-policy.json';
/** The work item's skipped-step set, written at the first claim only. */
export const SkippedStepsJSON = 'runtime-state/skipped-steps.json';
/** The work item's step modes (`by: human`), written at the first claim only. */
export const StepModesJSON = 'runtime-state/step-modes.json';
/** A sub-ticket's fixed target branch {"target","parent"}, written at its first claim. */
export const TargetBranchJSON = 'runtime-state/target-branch.json';
/** The files left out of the chain for being over MaxBlobBytes. */
export const OversizeManifest = 'artifacts/oversize.json';
/** The `pf step` call ledger. */
export const StepCallsJSONL = 'runtime-state/step-calls.jsonl';
/** The work item's one append-only hand-off document. */
export const HandoffMD = 'artifacts/handoff.md';

/** The capsule .gitignore, written at every claim and rewritten at every recovery. */
export const GitignoreContent = '/repos/\n/artifacts/release-*/\n/' + DirDownloads + '/\n';

// The workflow_status vocabulary.
export const WorkflowStatusRunning = 'running';
export const WorkflowStatusCompleted = 'completed';
export const WorkflowStatusFailedGate = 'failed_gate';
/** The non-terminal waiting-on-owner state. */
export const WorkflowStatusBlocked = 'blocked';

// Step statuses.
export const StepPending = 'pending';
export const StepInProgress = 'in_progress';
export const StepDone = 'done';
export const StepSkipped = 'skipped';

/** StepSupervision.next_dispatch ordering a fresh conversation. */
export const NextDispatchFresh = 'fresh';

// The rewind accounting classes (RewindRecord.class).
export const RewindCharged = 'charged';
export const RewindOwner = 'owner';
export const RewindUncounted = 'uncounted';
/** The landing-lock re-entry (polyforge#245). */
export const RewindLockCycle = 'landing';

/** The pre-receive blob size limit of the capsule chain (16 MiB). */
export const MaxBlobBytes = 16 << 20;
/** The pre-receive blob size limit of the task-repo carrier refs (100 MiB). */
export const MaxTaskBlobBytes = 100 << 20;

/** An int / int64 field's value (a bigint only outside the safe range). */
export type GoInt = number | bigint;

/** capsule.json. */
export interface Identity {
  work_item_id?: string;
  capsule_id?: string;
  project?: string;
  bundle_name?: string;
  /** repo name → the SHA checked out at the latest materialization */
  repos?: Record<string, string> | null;
  created_at?: string;
}
export const Identity: GoType<Identity> = go.struct('capsule.Identity', () => [
  go.field('work_item_id', go.string),
  go.field('capsule_id', go.string),
  go.field('project', go.string),
  go.field('bundle_name', go.string),
  go.field('repos', go.map(go.string)),
  go.field('created_at', go.string),
]);

/** runtime-state/work-item.json: the claim answer's task definition. */
export interface WorkItemDoc {
  id?: string;
  slug?: string;
  project?: string;
  goal?: string;
  content?: string | null;
  labels?: string[] | null;
  priority?: string;
  milestone?: string | null;
  bundle_name?: string;
  attrs?: Record<string, unknown> | null;
  updated_at?: string;
}
export const WorkItemDoc: GoType<WorkItemDoc> = go.struct('capsule.WorkItemDoc', () => [
  go.field('id', go.string),
  go.field('slug', go.string, 'omitempty'),
  go.field('project', go.string),
  go.field('goal', go.string),
  go.field('content', go.ptr(go.string)),
  go.field('labels', go.slice(go.string)),
  go.field('priority', go.string),
  go.field('milestone', go.ptr(go.string)),
  go.field('bundle_name', go.string),
  go.field('attrs', go.map(go.any), 'omitempty'),
  go.field('updated_at', go.string),
]);

export interface Budget {
  wall_ms?: GoInt;
}
export const Budget: GoType<Budget> = go.struct('capsule.Budget', () => [go.field('wall_ms', go.int)]);

/** One owner's cancel the daemon carries out. */
export interface CancelIntent {
  question_id?: string;
  answer?: string;
  answered_by?: string;
  at?: string;
}
export const CancelIntent: GoType<CancelIntent> = go.struct('capsule.CancelIntent', () => [
  go.field('question_id', go.string),
  go.field('answer', go.string),
  go.field('answered_by', go.string),
  go.field('at', go.string),
]);

/** The task repos' HEADs at the start of the step round `round`. */
export interface StartHeads {
  round?: GoInt;
  heads?: Record<string, string> | null;
}
export const StartHeads: GoType<StartHeads> = go.struct('capsule.StartHeads', () => [
  go.field('round', go.int),
  go.field('heads', go.map(go.string)),
]);

/** One step's driver-owned supervision state. */
export interface StepSupervision {
  failure_count?: GoInt;
  long_task_timeouts?: GoInt;
  slow_model_timeouts?: GoInt;
  relaxed_tool_ms?: GoInt;
  relaxed_wall_ms?: GoInt;
  next_dispatch?: string;
  resumed_at?: string;
  model_waits?: GoInt;
  model_wait_until?: string;
}
export const StepSupervision: GoType<StepSupervision> = go.struct('capsule.StepSupervision', () => [
  go.field('failure_count', go.int, 'omitempty'),
  go.field('long_task_timeouts', go.int, 'omitempty'),
  go.field('slow_model_timeouts', go.int, 'omitempty'),
  go.field('relaxed_tool_ms', go.int, 'omitempty'),
  go.field('relaxed_wall_ms', go.int, 'omitempty'),
  go.field('next_dispatch', go.string, 'omitempty'),
  go.field('resumed_at', go.string, 'omitempty'),
  go.field('model_waits', go.int, 'omitempty'),
  go.field('model_wait_until', go.string, 'omitempty'),
]);

export interface Attempt {
  cause?: string;
  attempt_seq?: GoInt;
  started_at?: string;
  consumed_budget?: Budget | null;
  /** json.RawMessage (a GoRawJSON as decoded) */
  result?: unknown;
  archived_at?: string;
  rewind_gate?: string;
  interrupted_at?: string;
  detail?: string;
  failure_cause?: string;
  candidate?: string;
  tree_hash?: string;
}
export const Attempt: GoType<Attempt> = go.struct('capsule.Attempt', () => [
  go.field('cause', go.string),
  go.field('attempt_seq', go.int),
  go.field('started_at', go.string),
  go.field('consumed_budget', go.ptr(Budget), 'omitempty'),
  go.field('result', go.raw, 'omitempty'),
  go.field('archived_at', go.string, 'omitempty'),
  go.field('rewind_gate', go.string, 'omitempty'),
  go.field('interrupted_at', go.string, 'omitempty'),
  go.field('detail', go.string, 'omitempty'),
  go.field('failure_cause', go.string, 'omitempty'),
  go.field('candidate', go.string, 'omitempty'),
  go.field('tree_hash', go.string, 'omitempty'),
]);

export interface Step {
  status?: string;
  candidate?: string;
  step_started_at?: string;
  round?: GoInt;
  budget_consumed?: Budget;
  attempts?: Attempt[] | null;
  supervision?: StepSupervision | null;
  dispatch?: GoInt;
  start_heads?: StartHeads | null;
}
export const Step: GoType<Step> = go.struct('capsule.Step', () => [
  go.field('status', go.string),
  go.field('candidate', go.string, 'omitempty'),
  go.field('step_started_at', go.string, 'omitempty'),
  go.field('round', go.int, 'omitempty'),
  go.field('budget_consumed', Budget),
  go.field('attempts', go.slice(Attempt)),
  go.field('supervision', go.ptr(StepSupervision), 'omitempty'),
  go.field('dispatch', go.int, 'omitempty'),
  go.field('start_heads', go.ptr(StartHeads), 'omitempty'),
]);

/** One rewind's ledger entry. */
export interface RewindRecord {
  gate?: string;
  to_step?: string;
  class?: string;
  by?: string;
  at?: string;
  reason?: string;
}
export const RewindRecord: GoType<RewindRecord> = go.struct('capsule.RewindRecord', () => [
  go.field('gate', go.string),
  go.field('to_step', go.string),
  go.field('class', go.string),
  go.field('by', go.string, 'omitempty'),
  go.field('at', go.string, 'omitempty'),
  go.field('reason', go.string, 'omitempty'),
]);

export interface RewindStats {
  count?: GoInt;
  rewinds?: RewindRecord[] | null;
}
export const RewindStats: GoType<RewindStats> = go.struct('capsule.RewindStats', () => [
  go.field('count', go.int),
  go.field('rewinds', go.slice(RewindRecord)),
]);

/** runtime-state/execution.json: the driver's single source of truth. */
export interface Execution {
  capsule_id?: string;
  work_item_id?: string;
  current_step?: string;
  workflow_status?: string;
  steps?: Record<string, Step | null> | null;
  rewind_stats?: RewindStats;
  budget_consumed?: Budget;
  updated_at?: string;
  version?: GoInt;
  blocked_reason?: string;
  cancel_requested?: CancelIntent | null;
  lease_reentry?: string;
}
export const Execution: GoType<Execution> = go.struct('capsule.Execution', () => [
  go.field('capsule_id', go.string),
  go.field('work_item_id', go.string),
  go.field('current_step', go.string),
  go.field('workflow_status', go.string),
  go.field('steps', go.map(go.ptr(Step))),
  go.field('rewind_stats', RewindStats),
  go.field('budget_consumed', Budget),
  go.field('updated_at', go.string),
  go.field('version', go.int),
  go.field('blocked_reason', go.string, 'omitempty'),
  go.field('cancel_requested', go.ptr(CancelIntent), 'omitempty'),
  go.field('lease_reentry', go.string, 'omitempty'),
]);

/** A rewind the owner's word orders (in-memory only: Go gives it no JSON tags). */
export interface OwnerRewindRequest {
  to: string;
  reason: string;
  by: string;
}

/** The epic's children snapshot (written at the epic's first claim). */
export const ChildrenJSON = 'runtime-state/children.json';
/** The resume marker a changed children snapshot writes. */
export const EpicResumeJSON = 'runtime-state/epic-resume.json';

/** One child of the snapshot; `landing` is its landing record verbatim (JSON null when none). */
export interface EpicChild {
  id?: string;
  slug?: string;
  status?: string;
  landing?: unknown;
}
export const EpicChild: GoType<EpicChild> = go.struct('capsule.EpicChild', () => [
  go.field('id', go.string),
  go.field('slug', go.string),
  go.field('status', go.string),
  go.field('landing', go.raw),
]);

export interface EpicChildren {
  version?: GoInt;
  children?: EpicChild[] | null;
}
export const EpicChildren: GoType<EpicChildren> = go.struct('capsule.EpicChildren', () => [
  go.field('version', go.int),
  go.field('children', go.slice(EpicChild)),
]);

export interface EpicResume {
  reset_from?: string;
  snapshot_version?: GoInt;
}
export const EpicResume: GoType<EpicResume> = go.struct('capsule.EpicResume', () => [
  go.field('reset_from', go.string),
  go.field('snapshot_version', go.int),
]);
