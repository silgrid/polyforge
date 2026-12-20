import type { CandidateHarness } from './candidate.ts';

/** A workflow session's durable binding: its workspace root and edit copy id. */
export type WorkflowSessionKey = { workspace: string; id: string };

/** A host-only request to open or continue the session of one workflow copy. */
export type WorkflowSessionEnsure = { workspace: string; id: string; harness: CandidateHarness };

/** A hidden workflow session row; the ordinary session list leaves these out. */
export type WorkflowSessionView = {
  id: string;
  workspace: string;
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
