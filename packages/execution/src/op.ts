// op.ts — the verb function shape shared by the CLI and the station (moved from the pf app's kernel, polyforge#572
// T2D; polyforge#286 dev.29 C0, TS-SPLIT F5). A verb's business is an op: `(ctx: OpContext, input) => Promise<Result>`.
// The CLI parses argv into the input, builds the OpContext over the station socket and renders the result; the
// station calls the same op with an in-process OpContext (its AIHub client for the Cell, its own dispatcher as the
// engine), so a check the op makes cannot be bypassed by calling the station directly.
//
// Errors: an op throws; a typed refusal is a PfError (kernel: code/detail/extra), anything else a plain Error
// ("pf: <message>", exit 1 on the CLI). Go: the verbs' `error` return.

import type { EngineTransport, WorkContext } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';

/**
 * json.RawMessage: a JSON value's bytes exactly as the server answered
 * them. An op answering a server body answers it raw so `--json` hands it
 * through byte for byte (A0 handoff §7); the human renderer decodes it.
 */
export type RawJSON = Buffer;

/** Who calls (Go: Context.Cfg.UserID, Context.Step, Context.Task). */
export interface OpIdentity {
  /** the caller's user id: --user > PF_USER_ID > the routed hub's user_id ("" = none); rides origin.owner / answered_by */
  user: string;
  /** the work item of the workflow step the call runs in ("" = not a step) */
  step: string;
  /** the task id of the one-shot task agent the call runs in ("" = not a task) */
  task: string;
}

/** What an op runs against. */
export interface OpContext extends WorkContext<AihubClient> {
  /** the AIHub client of the routed Cell (CLI: through the station's /aihub proxy, never a Hub directly) */
  hub: AihubClient;
  /** the station's pf face for the routed Cell */
  engine: EngineTransport;
  /** the routed Cell's profile ("" = the default Cell, or a step/task whose Cell the station resolves) */
  profile: string;
  identity: OpIdentity;
  /** the caller's environment (Go: os.Getenv); read-only */
  env: Readonly<Record<string, string | undefined>>;
  /** the caller's working directory (Go: os.Getwd) */
  cwd: string;
  /** the clock (Go: time.Now) */
  now: () => Date;
  /** ends the op (Go: context.Context); undefined = none */
  signal?: AbortSignal;
}

/** A verb's business: input in, result out (a RawJSON for a server body handed through, or a typed value). */
export type Op<I, R> = (ctx: OpContext, input: I) => Promise<R>;

declare module '@polyforge/contract/host' {
  interface CallContexts {
    hub: OpContext;
    /** The in-process local calls' context: the station's own link-backed one, or the CLI's (its subclass). */
    local: import('./call-context.ts').CallContext;
  }
}
