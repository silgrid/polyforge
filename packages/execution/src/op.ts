// A verb's business is an op the CLI and the station both call, each with its own OpContext, so a check the op makes cannot
// be bypassed by calling the station directly. An op throws: a typed refusal is a PfError, anything else a plain Error
// ("pf: <message>", exit 1 on the CLI).

import type { EngineTransport, WorkContext } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';

/** A JSON value's bytes exactly as the server answered them, so `--json` hands them through byte for byte. */
export type RawJSON = Buffer;

export interface OpIdentity {
  /** the caller's user id: --user > PF_USER_ID > the routed hub's user_id ("" = none); rides origin.owner / answered_by */
  user: string;
  /** the work item of the workflow step the call runs in ("" = not a step) */
  step: string;
  /** the task id of the one-shot task agent the call runs in ("" = not a task) */
  task: string;
}

export interface OpContext extends WorkContext<AihubClient> {
  /** the AIHub client of the routed Cell (CLI: through the station's /aihub proxy, never a Hub directly) */
  hub: AihubClient;
  /** the station's pf face for the routed Cell */
  engine: EngineTransport;
  /** the routed Cell's profile ("" = the default Cell, or a step/task whose Cell the station resolves) */
  profile: string;
  identity: OpIdentity;
  /** the caller's environment, read-only */
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  now: () => Date;
  /** ends the op; undefined = none */
  signal?: AbortSignal;
}

export type Op<I, R> = (ctx: OpContext, input: I) => Promise<R>;

declare module '@polyforge/contract/host' {
  interface CallContexts {
    hub: OpContext;
    local: import('./call-context.ts').CallContext;
  }
}
