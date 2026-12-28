import type { CandidateHarness } from './candidate.ts';

export type WorkflowSessionKey = { id: string };

export type WorkflowSessionView = {
  id: string;
  workflowId: string;
  harness: CandidateHarness;
  cwd: string;
  name: string;
  archived: boolean;
  createdAt: number;
  modified: number;
  lastMessageAt: number;
  interrupted: boolean;
  inFlight: boolean;
};

export const workflowIdPattern = /^wf_[0-9a-f]{16}$/;
