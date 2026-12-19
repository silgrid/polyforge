import type { AihubClient } from '@polyforge/hub';
import type { StepDeployAnswer, StepDeployRequest } from '../envs/index.ts';
export interface StepJob {
  wi: string;
  slug: string;
  model: string;
  project: string;
  step: string;
  /** the dispatch's spawn ordinal (Go attempt = the spawn journal's spawn_n) */
  attempt: number;
  capsuleDir: string;
  session?: string;
}

export type StepHub = Pick<
  AihubClient,
  'createMemory' | 'recallMemories' | 'getMemory' | 'getMemoryContent' | 'getProject' | 'searchMemories' | 'writeAttrs' | 'getWorkItem' | 'getWorkItemRaw' |
  'listWorkItems' | 'listWorkItemsFilteredRaw' |
  'createWorkItem' | 'addNote' | 'markNote' | 'workItemNotes' | 'stepAddFollowup' | 'followups' | 'createWorkItemStamped'
>;

export interface StepHubContext {
  hub: StepHub;
  envDeploy?(req: StepDeployRequest): Promise<StepDeployAnswer>;
  message?(id: string, project: string): Promise<{from: string; at: string; text: string; ref?: {wi?: string; step?: string}; by?: string; source?: string;
    hub?: string; project?: string; workItem?: string; step?: string; dispatch?: {step?: string; round?: number; session?: string}; generation?: number} | undefined>;
}
