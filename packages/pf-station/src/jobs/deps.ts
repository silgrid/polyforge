// deps.ts — what the job routes are handed (polyforge#286 dev.29 E2). TS-only: Go reads these off its *Daemon
// (d.rt, d.hub, d.q, d.modes, d.drainGate/d.admitting, d.obs, d.cfg, d.plan(), d.runCtx, the submit waiters and
// d.dispatch); the station hands them in once, at registerJobs, per Cell where Go has one Daemon per Cell.
//
// The routes reach the runtime only through runtime.RuntimeFacade (and a live driver only through
// runtime.DriverAnswerFace); the queue, the modes, the drain gate and the observe lane are ports their owners
// implement (E4, E5, E6, D3d). JobsEngine is the handful of package functions of the driver and the runtime core the
// routes call (Go: package driver's WakeOf & co., runtime.IsClaimDeferred, api.PathName): engineFunctions binds the
// real ones; a test may hand in others.

import type { AihubClient } from '@polyforge/pf-core/aihub';
import type { capsule, workflow } from '@polyforge/pf-core';
import type { protocol } from '@polyforge/pf-core/contract';
import type { runtime } from '@polyforge/pf-engine/seams';
import {
  cannotStartRefusal,
  isInvalidOwnerMessage,
  isParked,
  ownerMessageEvent,
  ownerMessageLine,
  parkedDispatch,
  validateOwnerMessage,
  wakeOf,
  type Wake,
} from '@polyforge/pf-engine/driver/interact';
import { contractBlocked } from '@polyforge/pf-engine/driver/prompt';
import { isClaimDeferred, pathName } from '@polyforge/pf-engine/runtime/core';
import type { Cell, RouteRequest } from '../routes/index.ts';
import type { SessionClaims } from './sessionclaim.ts';

/** The AIHub calls the job routes make on the Cell's machine key (pf-core AihubClient satisfies it). */
export type JobsHub = Pick<AihubClient, 'getWorkItem' | 'writeAttrs' | 'doRaw'>;

/** The Cell's workspace mapping (pf-core config.Plan satisfies it): workspaceFor throws for an unmapped project. */
export interface JobsPlan {
  workspaceFor(project: string): string;
}

/** One submit-queue entry as the claim route enqueues it (Go qEntry's fields the route sets; the queue stamps the times). */
export interface QueueEntry {
  workItemID: string;
  /** "" = the queue's default */
  priority: string;
  /** the manual `pf submit --models` list, normalized; null = none */
  models: string[] | null;
  origin: protocol.Origin;
}

/**
 * Go *submitWait: one submit's dispatch outcome. outcome resolves (never rejects) once the dispatch that took the
 * entry delivers: null when aihub answered the claim, else the error that ended the attempt. abandon is the hung-up
 * caller's side: no outcome is delivered after it.
 */
export interface SubmitWait {
  readonly outcome: Promise<unknown>;
  abandon(): void;
}

/** The Cell's submit queue and dispatcher (Go d.q, d.armSubmitWait/dropSubmitWait, d.dispatch; E4/E6 implement). */
export interface JobsQueue {
  /** Go jobQueue.IsPending: wi (canonical) waits on the queue, not yet taken */
  isPending(wi: string): boolean;
  /** Go jobQueue.Enqueue: the entry is on disk once this resolves; rejects when it could not be persisted */
  enqueue(e: QueueEntry): Promise<void>;
  /** Go armSubmitWait: registers wi's waiter before its entry is enqueued; null when one is already armed */
  armSubmitWait(wi: string): SubmitWait | null;
  /** Go dropSubmitWait: removes w if it is still wi's waiter; false = the dispatch already took it and will deliver */
  dropSubmitWait(wi: string, w: SubmitWait): boolean;
  /**
   * Go d.dispatch: synchronously takes every entry a free slot admits (isPending is false for each afterwards) and
   * starts its claim without waiting for it.
   */
  dispatch(): void;
}

/** The observe lane's two faces the routes use (D3d Observe satisfies it). */
export interface JobsObserve {
  /** Go Observe.MarkClosing: arms the monitor's suppression of the agent's expected death in a close */
  markClosing(wi: string): void;
  /** Go Observe.Events: the durable per-WI events log */
  events(): { append(wi: string, kind: string, body?: unknown): Promise<void> };
}

/** One Cell's services, as Go's one Daemon holds them. */
export interface JobsCell {
  /** Go d.rt */
  rt: runtime.RuntimeFacade;
  /** Go d.hub: the Cell's own AIHub client */
  hub: JobsHub;
  /** Go d.cfg.MachineID: the claim's target machine a submit answer names */
  machineID: string;
  /** Go d.cfg.HarnessRoot: its step-agent/models.json lists the pi models a step may run */
  harnessRoot: string;
  /** Go d.cfg.WorkflowsDir: the built-in lanes ("" = none) */
  workflowsDir: string;
  /** Go d.plan(): the Cell's live workspace mapping (null = none) */
  plan(): JobsPlan | null;
  /** the project's installed public workflows as last read (dev.31 REG-HOST: the lane set's third source; absent = none) */
  installedLanes?(project: string): workflow.InstalledLane[];
  /** a pinned public version's lane directory in the host's lane cache, null (a background fetch started) when absent */
  publicLaneDir?(name: string, hash: string): string | null;
  /** Go d.runCtx: the Cell's run signal — a claim or a resume started by a route outlives the request */
  runSignal(): AbortSignal;
  /** Go d.modes.AdmitSubmit's one refusal: shutting_down is latched */
  shuttingDown(): boolean;
  /** Go d.drainRefusal: the refusal of new work while a change drains (a PfError), null when none */
  drainRefusal(): Error | null;
  /**
   * Go d.drainGate + d.admitting.Add(1): the route calls it synchronously right after a null drainRefusal (JS runs
   * the two as one step, as Go's gate does) and calls the answer once its enqueue settled (Add(-1)).
   */
  beginAdmit(): () => void;
  /** Go d.execDisabledRefusal: DAEMON-409 while the Cell's execution plane is closed, null when open */
  execDisabledRefusal(): Error | null;
  queue: JobsQueue;
  /** the work items sessions on this host hold by hand (absent = none) */
  sessions?: SessionClaims;
  /** Go d.obs (null = no observe lane) */
  obs: JobsObserve | null;
}

/** The package functions of the driver and the runtime core the job routes call (see the file header). */
export interface JobsEngine {
  /** Go driver.ValidateOwnerMessage: throws for empty words or too many bytes */
  validateOwnerMessage(text: string): void;
  /** Go errors.Is(err, driver.ErrInvalidOwnerMessage) */
  isInvalidOwnerMessage(err: unknown): boolean;
  /** Go errors.Is(err, driver.ErrParked) */
  isParked(err: unknown): boolean;
  /** Go driver.WakeOf */
  wakeOf(capsuleDir: string, ex: capsule.Execution | null): Promise<Wake>;
  /** Go driver.ParkedDispatch */
  parkedDispatch(capsuleDir: string, ex: capsule.Execution | null): Promise<number>;
  /** Go driver.CannotStartRefusal */
  cannotStartRefusal(wi: string, w: Wake): string;
  /** Go driver.ContractBlocked */
  contractBlocked(reason: string): boolean;
  /** Go driver.OwnerMessageLine (nothing written) */
  ownerMessageLine(capsuleDir: string, step: string, n: number, text: string, by: string, at: string): Promise<capsule.AskLine>;
  /** Go driver.OwnerMessageEvent */
  ownerMessageEvent(line: capsule.AskLine): Record<string, unknown>;
  /** Go runtime.IsClaimDeferred */
  isClaimDeferred(err: unknown): boolean;
  /** Go api.PathName */
  pathName(slug: string, id: string): string;
}

/** The real JobsEngine: D2d driver/interact, D2b driver/prompt, D1d runtime/core. */
export const engineFunctions: JobsEngine = Object.freeze({
  validateOwnerMessage,
  isInvalidOwnerMessage,
  isParked,
  wakeOf,
  parkedDispatch,
  cannotStartRefusal,
  contractBlocked,
  ownerMessageLine,
  ownerMessageEvent,
  isClaimDeferred,
  pathName,
});

/** registerJobs' dependencies. */
export interface JobsDeps {
  /** the job routes' services of a routed Cell */
  cell(c: Cell): JobsCell;
  /** default engineFunctions */
  engine?: JobsEngine;
  /** the clock (the owner message's and a queued param's stamps); default () => new Date() */
  now?: () => Date;
}

/** One request's view of the deps: the routed Cell's services, the engine functions and the clock. */
export interface JobsCtx {
  cell: JobsCell;
  engine: JobsEngine;
  now: () => Date;
}

/** The request's view of the deps. */
export function ctxOf(deps: JobsDeps, req: RouteRequest): JobsCtx {
  if (req.cell === null) throw new Error('the job routes are Cell routes: no Cell was routed');
  return { cell: deps.cell(req.cell), engine: deps.engine ?? engineFunctions, now: deps.now ?? (() => new Date()) };
}
