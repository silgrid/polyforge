// wistatus.ts — the work-item main statuses and their legal transitions, the TS side of
// conformance/tables/wi-status.json (test/wistatus.test.ts holds the two equal; the Go hub judges every move,
// internal/aihub/core/wistatus.go). The engine's own verdict words (a close's stop_reason, a capsule's
// workflow_status) are another vocabulary: closeStatus maps a close verdict to the status a session end sends.

export const StatusDraft = 'draft';
export const StatusNeedsOwner = 'needs_owner';
export const StatusReady = 'ready';
export const StatusRunning = 'running';
export const StatusPaused = 'paused';
export const StatusParked = 'parked';
export const StatusWrapping = 'wrapping';
export const StatusDone = 'done';
export const StatusCanceled = 'canceled';
export const StatusFailed = 'failed';

/** Every main status in display order: preparation, run, wrap-up, then the terminal ones. */
export const Statuses = [StatusDraft, StatusNeedsOwner, StatusReady, StatusRunning, StatusPaused, StatusParked,
  StatusWrapping, StatusDone, StatusCanceled, StatusFailed] as const;
export type Status = (typeof Statuses)[number];

/** The statuses a live session holds. */
export const HeldStatuses: readonly string[] = [StatusRunning, StatusPaused, StatusWrapping];
/** The terminal statuses: the work item is read-only. */
export const TerminalStatuses: readonly string[] = [StatusDone, StatusCanceled, StatusFailed];
/** The preparation statuses: the lane may still be bound or changed. */
export const PrepStatuses: readonly string[] = [StatusDraft, StatusNeedsOwner, StatusReady];

export function isStatus(s: string): s is Status {
  return (Statuses as readonly string[]).includes(s);
}
export function isTerminal(s: string): boolean {
  return TerminalStatuses.includes(s);
}
export function isHeld(s: string): boolean {
  return HeldStatuses.includes(s);
}

/** A work item's source (who filed it): human, ai or butler; rows filed before the butler may carry schedule:<name>. */
export const SourceHuman = 'human';
export const SourceAI = 'ai';
export const SourceButler = 'butler';

/** The dependency kinds; only blocks holds a work item back. */
export const DependencyKinds = ['blocks', 'supersedes', 'related', 'fixes', 'follows_up'] as const;

/** The reserved attrs key of a held work item's current step, written only by the daemon holding its session. */
export const CurrentStepKey = 'current_step';
/** How a step ended, as current_step.last carries it; the Go hub (api.StepOutcomes) admits the same. */
export const StepOutcomes = ['done', 'fixup', 'fail', 'rewind'] as const;
export type StepOutcome = (typeof StepOutcomes)[number];
/** The current_step value: the step under way and, when known, how the one before it ended. */
export interface CurrentStepMark {
  step: string;
  since: string;
  machine: string;
  last?: { step: string; outcome: StepOutcome; ended_at: string };
}
/** The reserved attrs key naming whose host should claim a work item ({user, reason: "fixes:<culprit>"}): a step whose hub.attrs lists it writes it, the claim clears it. */
export const ClaimForKey = 'claim_for';

/**
 * Whether a person must approve the work item before it runs: an agent's filing, and the butler's save a fix a step
 * filed for what it found (it names whose host claims it). The butler's batch and rehearsal lanes are filed ready and
 * never ask.
 */
export function approvalNeeded(source: string, attrs: Record<string, unknown> | null | undefined): boolean {
  if (source === SourceAI) return true;
  return source === SourceButler && (attrs?.[ClaimForKey] ?? null) === null;
}

/** The doors that move a status; a pair belongs to exactly one. */
export type Door = 'create' | 'transition' | 'claim' | 'session-end' | 'session-attach' | 'force-end-session'
  | 'resume-parked' | 'cancel' | 'wrap';

/** Every legal transition (from '' is a create). */
export const Transitions: readonly { from: string; to: Status; door: Door }[] = [
  { from: '', to: StatusDraft, door: 'create' },
  { from: '', to: StatusReady, door: 'create' },
  { from: StatusDraft, to: StatusNeedsOwner, door: 'transition' },
  { from: StatusNeedsOwner, to: StatusDraft, door: 'transition' },
  { from: StatusDraft, to: StatusReady, door: 'transition' },
  { from: StatusNeedsOwner, to: StatusReady, door: 'transition' },
  { from: StatusReady, to: StatusDraft, door: 'transition' },
  { from: StatusReady, to: StatusNeedsOwner, door: 'transition' },
  { from: StatusReady, to: StatusRunning, door: 'claim' },
  { from: StatusRunning, to: StatusPaused, door: 'session-end' },
  { from: StatusRunning, to: StatusWrapping, door: 'session-end' },
  { from: StatusPaused, to: StatusWrapping, door: 'session-end' },
  { from: StatusWrapping, to: StatusDone, door: 'session-end' },
  { from: StatusRunning, to: StatusParked, door: 'session-end' },
  { from: StatusPaused, to: StatusParked, door: 'session-end' },
  { from: StatusWrapping, to: StatusParked, door: 'session-end' },
  { from: StatusRunning, to: StatusFailed, door: 'session-end' },
  { from: StatusPaused, to: StatusFailed, door: 'session-end' },
  { from: StatusWrapping, to: StatusFailed, door: 'session-end' },
  { from: StatusRunning, to: StatusDraft, door: 'session-end' },
  { from: StatusPaused, to: StatusRunning, door: 'session-attach' },
  { from: StatusRunning, to: StatusReady, door: 'force-end-session' },
  { from: StatusPaused, to: StatusReady, door: 'force-end-session' },
  { from: StatusWrapping, to: StatusReady, door: 'force-end-session' },
  { from: StatusParked, to: StatusReady, door: 'resume-parked' },
  { from: StatusParked, to: StatusDraft, door: 'resume-parked' },
  { from: StatusDraft, to: StatusCanceled, door: 'cancel' },
  { from: StatusNeedsOwner, to: StatusCanceled, door: 'cancel' },
  { from: StatusReady, to: StatusCanceled, door: 'cancel' },
  { from: StatusPaused, to: StatusCanceled, door: 'cancel' },
  { from: StatusParked, to: StatusCanceled, door: 'cancel' },
  { from: StatusDraft, to: StatusDone, door: 'wrap' },
  { from: StatusNeedsOwner, to: StatusDone, door: 'wrap' },
  { from: StatusReady, to: StatusDone, door: 'wrap' },
  { from: StatusParked, to: StatusDone, door: 'wrap' },
];

/**
 * verdictOf: the engine close verdict a hub status answers for (done is wrapped, parked is blocked; any other word is
 * its own) — what a hub status reported back into the engine's finish message reads as.
 */
export function verdictOf(status: string): string {
  switch (status) {
    case StatusDone:
      return 'wrapped';
    case StatusParked:
      return 'blocked';
    default:
      return status;
  }
}

/**
 * closeStatus: the status a session end sends for an engine close verdict (protocol.Finish*): wrapped is done (sent
 * after wrapping), blocked is parked; failed and paused are their own word. Any other verdict is answered as is, and
 * the hub refuses it.
 */
export function closeStatus(verdict: string): string {
  switch (verdict) {
    case 'wrapped':
      return StatusDone;
    case 'blocked':
      return StatusParked;
    default:
      return verdict;
  }
}
