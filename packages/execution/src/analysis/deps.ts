import type { TaskConfig as Config, Manager, TaskSlots as Slots } from '@polyforge/session/service';
import type { Hub } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';
import type { StepHub } from '../step/index.ts';
import type { CellTaskFace } from './face.ts';

/** Task agents hold no AIHub credential: every call runs on the Cell's own client. */
export type AnalysisHub = StepHub & Pick<AihubClient, 'listRunSummariesRaw'>;

export type AnalysisTasks = Pick<Manager, 'spawn' | 'list' | 'show' | 'cancel' | 'close'>;

export interface AnalysisPorts {
  /** the Cell's own AIHub client */
  hub: AnalysisHub;
  /** the Cell's data dir */
  dataDir: string;
  /** the Host's shared task bound, the same Slots newTaskManager hands the manager */
  slots: Slots;
  /** the station's shutdown latch: no analysis spawns once it is set */
  shuttingDown(): boolean;
  /** DAEMON-409 while the Cell's execution plane is closed, null when open */
  execDisabledRefusal(): Error | null;
  /** DAEMON-409 for new work while a connection rotation drains, null when none */
  drainRefusal(): Error | null;
  /** the project's mapped workspace; throws for an unmapped project */
  workspaceFor(project: string): string;
  now?: (() => Date) | null;
}

export type TaskHooks = { [K in 'workDir' | 'admit' | 'done']-?: NonNullable<Config[K]> };

export type TaskManagerBase = Omit<Config, keyof TaskHooks | 'slots'>;

export interface AnalysisDeps {
  /** of the Cell the caller's token names, or the user face's profile */
  face(c: Hub): CellTaskFace;
}
