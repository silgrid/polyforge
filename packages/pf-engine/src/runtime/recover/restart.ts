// restart.ts — Go: internal/polyforge/runtime/restart.go (polyforge#286 dev.29 D1e): the station-start
// reconciliation and the one reconcile path. restart asks aihub nothing: it seeds every runtime-state.json record
// and every claiming-journal entry into the job table and posts one reconcile turn per work item, whose actor
// reaps the crashed station's step processes, fences the record on the hub's session verify and then recovers a
// crash mid-run, finishes a recorded close, retries a blocked close, replays a pending pause or terminal close,
// keeps an operator pause, or attaches and resumes once the operator cleared clean_pause; not ours → released.

/**
 * MissingCapsuleError (restart.go:65): a recorded non-terminal work item whose capsule directory is absent (never
 * rebuilt from the remote); at restart it blocks only that work item.
 */
export class MissingCapsuleError extends Error {
  readonly wi: string;
  readonly dir: string;
  constructor(wi: string, dir: string) {
    super('');
    this.wi = wi;
    this.dir = dir;
    throw new Error('unimplemented: MissingCapsuleError');
  }
}

/** UnmappedMidflightError (restart.go:83): a recorded work item whose project fell out of the [workspace] mapping. */
export class UnmappedMidflightError extends Error {
  readonly wi: string;
  readonly project: string;
  constructor(wi: string, project: string) {
    super('');
    this.wi = wi;
    this.project = project;
    throw new Error('unimplemented: UnmappedMidflightError');
  }
}

/** SessionVerifyOutageError (restart.go:97): a session verify the hub REFUSED (a typed 4xx). */
export class SessionVerifyOutageError extends Error {
  readonly wi: string;
  readonly err: Error;
  constructor(wi: string, err: Error) {
    super('');
    this.wi = wi;
    this.err = err;
    throw new Error('unimplemented: SessionVerifyOutageError');
  }
}

/** Restart-time block reason kinds — also the durable event kinds (restart.go:980). */
export const EventCapsuleMissing = 'capsule_missing';
export const EventProjectUnmapped = 'project_unmapped';
export const EventSessionVerifyOutage = 'session_verify_outage';

/** Resume outcomes of the live-holder resume door (restart.go:993; RuntimeFacade.resumePaused). */
export const ResumeAttached = 'attached';
export const ResumeAlreadyLive = 'already_live';
export const ResumeClosed = 'closed';
export const ResumeParked = 'parked';

/**
 * CauseOperatorAttach (restart.go:1015): the recovery cause of a session attach after a graceful operator
 * shutdown; the driver bridge reads it so an interruption under this cause archives no attempt.
 */
export const CauseOperatorAttach = 'operator daemon shutdown';
