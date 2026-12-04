// TEMPORARY (polyforge#286 dev.29 D2c): the D2d functions the loop calls, as D2c/interface.md §4 expects them, so
// the loop typechecks before D2d's freeze lands. Deleted — and every import switched to
// `../interact/index.ts` — in the merge that brings D2d's freeze in. Nothing here is a behaviour: every body throws.

import type { capsule } from '@polyforge/pf-core';
import type { protocol } from '@polyforge/pf-core/contract';
import type { driver } from '../../seams/index.ts';
import type { WakeUp } from '../../supervise/index.ts';
import type { CleanupParkFlavor, DriverCore, RelayRequest, Workflow } from '../state/index.ts';

const pending = (name: string): never => {
  throw new Error(`unimplemented: ${name} (D2d driver/interact)`);
};

// handoff.go
export async function writeHandoffOpening(d: DriverCore): Promise<void> {
  void d;
  pending('writeHandoffOpening');
}
export async function stepEndedSweep(d: DriverCore, signal: AbortSignal): Promise<void> {
  void d, signal;
  pending('stepEndedSweep');
}
export async function parkCleanupFailed(d: DriverCore, stepID: string, serr: unknown, flavor: CleanupParkFlavor): Promise<boolean> {
  void d, stepID, serr, flavor;
  return pending('parkCleanupFailed');
}
export async function settleHandoff(d: DriverCore, signal: AbortSignal, stepID: string, n: number, res: driver.StepResult): Promise<boolean> {
  void d, signal, stepID, n, res;
  return pending('settleHandoff');
}
export async function writeCompletionEvent(d: DriverCore): Promise<void> {
  void d;
  pending('writeCompletionEvent');
}
export async function repoHeads(d: DriverCore): Promise<ReadonlyMap<string, string> | null> {
  void d;
  return pending('repoHeads');
}
export function cleanupFailedBlocked(reason: string): boolean {
  void reason;
  return pending('cleanupFailedBlocked');
}
export function cleanupParkFlavorOf(reason: string): CleanupParkFlavor {
  void reason;
  return pending('cleanupParkFlavorOf');
}
export function stepOrderLines(wf: Workflow): driver.StepOrderLine[] {
  void wf;
  return pending('stepOrderLines');
}

// ask.go
export class AwaitingOwnerEnd extends Error {
  readonly ask: capsule.AskLine;
  readonly since: Date;
  constructor(ask: capsule.AskLine, since: Date) {
    super('unimplemented: AwaitingOwnerEnd');
    this.ask = ask;
    this.since = since;
  }
}
export function askPollMs(d: DriverCore): number {
  void d;
  return pending('askPollMs');
}
export function askWarmWindowMs(d: DriverCore): number {
  void d;
  return pending('askWarmWindowMs');
}
export async function openAsk(d: DriverCore, stepID: string, n: number): Promise<capsule.AskLine | null> {
  void d, stepID, n;
  return pending('openAsk');
}
export async function parkedAsk(d: DriverCore): Promise<capsule.AskLine | null> {
  void d;
  return pending('parkedAsk');
}
export async function refreshParkedAsk(d: DriverCore): Promise<void> {
  void d;
  pending('refreshParkedAsk');
}
export function ownerWait(d: DriverCore, waiting: boolean): void {
  void d, waiting;
  pending('ownerWait');
}
export async function markAwaitingOwner(d: DriverCore, stepID: string, n: number, ask: capsule.AskLine): Promise<void> {
  void d, stepID, n, ask;
  pending('markAwaitingOwner');
}
export async function announceParkedAsk(d: DriverCore, ask: capsule.AskLine): Promise<void> {
  void d, ask;
  pending('announceParkedAsk');
}
export async function awaitParkedAsk(d: DriverCore, signal: AbortSignal, ask: capsule.AskLine): Promise<void> {
  void d, signal, ask;
  pending('awaitParkedAsk');
}

// autoanswer.go
export async function replayAutoAnswerAudit(d: DriverCore): Promise<void> {
  void d;
  pending('replayAutoAnswerAudit');
}
export async function autoAnswer(d: DriverCore, ask: capsule.AskLine): Promise<boolean> {
  void d, ask;
  return pending('autoAnswer');
}

// relay.go
export async function ownerMessage(d: DriverCore, signal: AbortSignal, text: string, by: string): Promise<protocol.OwnerMessageAck> {
  void d, signal, text, by;
  return pending('ownerMessage');
}
export async function undeliveredMessages(d: DriverCore, stepID: string): Promise<capsule.AskLine[] | null> {
  void d, stepID;
  return pending('undeliveredMessages');
}
export function noteMessageResume(d: DriverCore, stepID: string): void {
  void d, stepID;
  pending('noteMessageResume');
}
export function takeMessageResume(d: DriverCore, stepID: string): boolean {
  void d, stepID;
  return pending('takeMessageResume');
}
export function setLive(d: DriverCore, stepID: string, n: number): void {
  void d, stepID, n;
  pending('setLive');
}
export interface RelayState {
  notify(): WakeUp | null;
}
export function newRelayState(d: DriverCore, run: driver.StepRun, stepID: string, n: number): RelayState {
  void d, run, stepID, n;
  return pending('newRelayState');
}
export async function relayTake(
  d: DriverCore,
  signal: AbortSignal,
  rl: RelayState,
  req: RelayRequest,
  awaiting: boolean,
  leaveAwaiting: () => void,
): Promise<boolean> {
  void d, signal, rl, req, awaiting, leaveAwaiting;
  return pending('relayTake');
}
export async function relayConfirm(d: DriverCore, rl: RelayState): Promise<void> {
  void d, rl;
  pending('relayConfirm');
}

// landing.go
export async function releaseLease(d: DriverCore, reason: string): Promise<void> {
  void d, reason;
  pending('releaseLease');
}
export async function emitLeaseLoss(d: DriverCore, stepID: string): Promise<void> {
  void d, stepID;
  pending('emitLeaseLoss');
}
export async function releaseLeaseForAsk(d: DriverCore, stepID: string): Promise<void> {
  void d, stepID;
  pending('releaseLeaseForAsk');
}
export async function markLeaseReentry(d: DriverCore): Promise<void> {
  void d;
  pending('markLeaseReentry');
}
export async function consumeLeaseReentry(d: DriverCore): Promise<boolean> {
  void d;
  return pending('consumeLeaseReentry');
}
export async function watchLease(d: DriverCore, run: driver.StepRun, hold: driver.IntervalLease, stop: AbortSignal): Promise<void> {
  void d, run, hold, stop;
  pending('watchLease');
}
export async function ensureLease(d: DriverCore, signal: AbortSignal, stepID: string): Promise<boolean> {
  void d, signal, stepID;
  return pending('ensureLease');
}

// resources.go
export async function acquireStepResources(d: DriverCore, signal: AbortSignal, stepID: string): Promise<() => void> {
  void d, signal, stepID;
  return pending('acquireStepResources');
}
export function stepDeclaresResources(d: DriverCore, stepID: string): boolean {
  void d, stepID;
  return pending('stepDeclaresResources');
}
export async function blockOnResources(d: DriverCore, stepID: string, cause: unknown): Promise<boolean> {
  void d, stepID, cause;
  return pending('blockOnResources');
}
