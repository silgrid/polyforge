// deps.ts — what the analysis face and the task routes are handed (polyforge#286 dev.29 E7). TS-only: Go reads these
// off its *Daemon (d.hub, d.tasks, d.cfg.DataDir/WorkflowsDir/DrainInterval, d.taskSlots(), d.modes, d.execDisabledRefusal,
// d.drainRefusal, d.plan(), d.laneOf, d.claimRepoNames, d.q); the station hands them in once per
// Cell (AnalysisPorts), where Go has one Daemon per Cell. The engine assembly (E6) builds one AnalysisFace per Cell and
// its task manager through newTaskManager (tasks.ts), which binds the analysis hooks.

import type * as workflow from '@polyforge/pf-core/workflow';
import type { api } from '../../../contract/index.ts';
import type { Config, Manager, Slots } from '../../../session/src/task/index.ts';
import type { Hub } from '../../../../apps/station/src/routes/index.ts';
import type { StepHub } from '../step/index.ts';
import type { AnalysisFace } from './face.ts';
import type { RoundHub } from './rounds.ts';

/**
 * The Cell's AIHub client as the analysis face uses it — the step face's hub shape (pf-core AihubClient satisfies
 * it): getWorkItem and do (the ticket reads, the content CAS, the failure comment), doRaw and getMemoryContent (the
 * task memory reads). A task agent holds no AIHub credential: every call runs on the Cell's own client.
 */
export type AnalysisHub = StepHub;

/** The task manager calls the scheduler and the routes make (E8 Manager satisfies it). */
export type AnalysisTasks = Pick<Manager, 'spawn' | 'list' | 'show' | 'cancel' | 'close'>;

/** One Cell's pieces the analysis face reads (Go: the *Daemon fields analysis_*.go and tasks.go read). */
export interface AnalysisPorts {
  /** Go d.hub: the Cell's own AIHub client */
  hub: AnalysisHub;
  /** Go cfg.DataDir: the Cell's data dir, where analysis-queue.json lives */
  dataDir: string;
  /** Go cfg.WorkflowsDir: the built-in lanes; its _shared/scripts/components.py divides the repos ("" = none) */
  workflowsDir: string;
  /** Go cfg.DrainInterval: a blocked queue's head is re-read (ruling 12's cleanup) at most once per this period */
  drainIntervalMs: number;
  /** Go d.taskSlots(): the Host's shared task bound — the same Slots newTaskManager hands the manager */
  slots: Slots;
  /** Go d.modes.ShuttingDown: the station's shutdown latch (W72: no analysis spawns once it is set) */
  shuttingDown(): boolean;
  /** Go d.execDisabledRefusal: DAEMON-409 while the Cell's execution plane is closed, null when open */
  execDisabledRefusal(): Error | null;
  /** Go d.drainRefusal: the refusal of new work while a connection rotation drains (DAEMON-409), null when none */
  drainRefusal(): Error | null;
  /** Go d.plan().WorkspaceFor: the project's mapped workspace; throws for an unmapped project */
  workspaceFor(project: string): string;
  /** Go d.laneOf: the lane bundle of project's lane set; null when there is no workflows dir or it does not load */
  /** the lane of project's work item on bundle — by its pin when it has one (dev.31 REG-HOST) */
  laneOf(project: string, bundle: string, pin?: api.LanePin | null): workflow.Lane | null;
  /** the lanes a work item of project may be bound to (the analysis suggests one of them); absent = none listed */
  lanesOf?(project: string): workflow.Lane[];
  /** Go d.claimRepoNames: the repo names a claim of wi clones (its repo_inventory, else the project's); null = unread */
  claimRepoNames(wi: string, project: string): Promise<string[] | null>;
  /** Go d.q.IsRunning(wi) || d.q.IsPending(wi): a local execution job holds wi */
  jobHeld(wi: string): boolean;
  /** the station log (Go fmt.Fprintf(os.Stderr, …)); one line, no newline */
  log(line: string): void;
  /** the clock (enqueued_at stamps, the redo stamp, the sweep period); default new Date() */
  now?: (() => Date) | null;
  /** the Cell's machine-signed AIHub client the analysis rounds register on (null = none: every round is refused) */
  roundHub: RoundHub | null;
  /** the analysis rounds' renewal period — a test seam (default analysisRoundRenewEveryMs) */
  roundRenewEveryMs?: number | null;
  /** Go analysisComponentsTimeout (10 s): one components.py run's bound — a test seam */
  componentsTimeoutMs?: number | null;
}

/**
 * The manager hooks the analysis face owns (Go newTaskManager's WorkDir, Admit, Done, OnTerminal, PromptFor), each
 * present: newTaskManager merges them into the manager's Config.
 */
export type TaskHooks = { [K in 'workDir' | 'admit' | 'done' | 'onTerminal' | 'promptFor']-?: NonNullable<Config[K]> };

/** newTaskManager's input: the manager's Config without the hooks the face owns and the Slots its ports carry. */
export type TaskManagerBase = Omit<Config, keyof TaskHooks | 'slots'>;

/** registerAnalysis's dependencies. */
export interface AnalysisDeps {
  /** the analysis face of a routed Cell (the Cell the caller's token names, or the user face's profile) */
  face(c: Hub): AnalysisFace;
}
