// deps.ts — what the analysis face and the task routes are handed: the station hands them in once per Cell
// (AnalysisPorts). The engine assembly builds one AnalysisFace per Cell and
// its task manager through newTaskManager (tasks.ts), which binds the analysis hooks.

import type { LaneHeader, ProjectSettings } from '@polyforge/contract';
import type { TaskConfig as Config, Manager, TaskSlots as Slots } from '@polyforge/session/service';
import type { Hub } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';
import type { StepHub } from '../step/index.ts';
import type { AnalysisFace } from './face.ts';

/** Task agents hold no AIHub credential: every call runs on the Cell's own client. */
export type AnalysisHub = StepHub & Pick<AihubClient, 'patchWorkItem' | 'addComment' | 'listRunSummariesRaw' |
  'acquireLease' | 'releaseLease' | 'writeAnalysisFacts' | 'dependenciesRaw'>;

/** The task manager calls the scheduler and the routes make (E8 Manager satisfies it). */
export type AnalysisTasks = Pick<Manager, 'spawn' | 'list' | 'show' | 'cancel' | 'close'>;

/** One Cell's pieces the analysis face reads (Go: the *Daemon fields analysis_*.go and tasks.go read). */
export interface AnalysisPorts {
  /** Go d.hub: the Cell's own AIHub client */
  hub: AnalysisHub;
  /** Go cfg.DataDir: the Cell's data dir */
  dataDir: string;
  root: string;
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
  /** project's lane by name; null when this host has none of that name */
  laneOf(project: string, bundle: string): LaneHeader | null;
  /** this host's settings of the project, mapped here or not */
  settings(project: string): ProjectSettings;
  /** the station log (Go fmt.Fprintf(os.Stderr, …)); one line, no newline */
  log(line: string): void;
  /** the clock; default new Date() */
  now?: (() => Date) | null;
}

/**
 * The manager hooks the analysis face owns (Go newTaskManager's WorkDir, Admit, Done), each present: newTaskManager
 * merges them into the manager's Config.
 */
export type TaskHooks = { [K in 'workDir' | 'admit' | 'done']-?: NonNullable<Config[K]> };

/** newTaskManager's input: the manager's Config without the hooks the face owns and the Slots its ports carry. */
export type TaskManagerBase = Omit<Config, keyof TaskHooks | 'slots'>;

/** registerAnalysis's dependencies. */
export interface AnalysisDeps {
  /** the analysis face of a routed Cell (the Cell the caller's token names, or the user face's profile) */
  face(c: Hub): AnalysisFace;
}
