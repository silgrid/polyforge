import type { CandidateHarness } from './candidate.ts';

/** Its edit copy id. The copy is the host's, so the session has no workspace. */
export type WorkflowSessionKey = { id: string };

/** A hidden workflow session row; the ordinary session list leaves these out. */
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
