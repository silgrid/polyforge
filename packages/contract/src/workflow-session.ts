import type { CandidateHarness } from './candidate.ts';

/** A workflow session's durable binding: its edit copy id. The copy is the host's, so the session has no workspace. */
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

/** The format of a workflow copy id (internal edit id `wf_<16hex>`). */
export const workflowIdPattern = /^wf_[0-9a-f]{16}$/;
