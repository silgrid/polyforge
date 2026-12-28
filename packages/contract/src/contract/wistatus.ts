import { terminalWorkItemStatuses } from '../wi-status.ts';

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

export const Statuses = [StatusDraft, StatusNeedsOwner, StatusReady, StatusRunning, StatusPaused, StatusParked,
  StatusWrapping, StatusDone, StatusCanceled, StatusFailed] as const;
export type Status = (typeof Statuses)[number];

export const TerminalStatuses = terminalWorkItemStatuses;
export const PrepStatuses: readonly string[] = [StatusDraft, StatusNeedsOwner, StatusReady];

export function isTerminal(s: string): boolean {
  return TerminalStatuses.includes(s);
}
export function isHeld(s: string): boolean {
  return s === StatusRunning || s === StatusPaused || s === StatusWrapping;
}

export const SourceAI = 'ai';
export const SourceButler = 'butler';

export const DependencyKinds = ['blocks', 'supersedes', 'related', 'fixes', 'follows_up'] as const;

export const CurrentStepKey = 'current_step';
export const ClaimForKey = 'claim_for';

export function approvalNeeded(source: string, attrs: Record<string, unknown> | null | undefined): boolean {
  if (source === SourceAI) return true;
  return source === SourceButler && (attrs?.[ClaimForKey] ?? null) === null;
}
