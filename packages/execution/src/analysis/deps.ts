import type { TaskConfig as Config, Manager, TaskSlots as Slots } from '@polyforge/session/host';
import type { Hub } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';
import type { StepHub } from '../step/index.ts';
import type { CellTaskFace } from './face.ts';

export type AnalysisHub = StepHub & Pick<AihubClient, 'listRunSummariesRaw'>;

export type AnalysisTasks = Pick<Manager, 'spawn' | 'list' | 'show' | 'cancel' | 'close'>;

export interface AnalysisPorts {
  hub: AnalysisHub;
  dataDir: string;
  slots: Slots;
  shuttingDown(): boolean;
  execDisabledRefusal(): Error | null;
  drainRefusal(): Error | null;
  workspaceFor(project: string): string;
  now?: (() => Date) | null;
}

export type TaskHooks = { [K in 'workDir' | 'admit' | 'done']-?: NonNullable<Config[K]> };

export type TaskManagerBase = Omit<Config, keyof TaskHooks | 'slots'>;

export interface AnalysisDeps {
  face(c: Hub): CellTaskFace;
}
