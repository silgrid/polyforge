// op.ts — the verb function shape shared by the CLI and the station
// (polyforge#286 dev.29 C0, TS-SPLIT F5). A verb's business is an op:
// `(ctx: OpContext, input) => Promise<Result>`. The CLI parses argv into the
// input, builds the OpContext over the station socket and renders the
// result; the station calls the same op with an in-process OpContext (its
// AIHub client for the Cell, its own dispatcher as the engine), so a check
// the op makes cannot be bypassed by calling the station directly.
//
// Errors: an op throws; a typed refusal is a PfError (kernel:
// code/detail/extra), anything else is a plain Error ("pf: <message>",
// exit 1 on the CLI). Go: the verbs' `error` return.

import type { WorkContext } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';

/**
 * json.RawMessage: a JSON value's bytes exactly as the server answered
 * them. An op answering a server body answers it raw so `--json` hands it
 * through byte for byte (A0 handoff §7); the human renderer decodes it.
 */
export type RawJSON = Buffer;

/** One request to the station's pf face (its routes: STATION_ROUTES in apps/station/src/engine/station.ts). */
export interface EngineRequest {
  /** GET | POST | PATCH | DELETE … */
  method: string;
  /** the request target: the route path plus "?" and the encoded query when there is one */
  path: string;
  /** extra request headers; the carrier adds its own (Host, Content-Length, Authorization, X-PF-Profile) */
  headers?: Readonly<Record<string, string>>;
  /** the body bytes (JSON); null/undefined = none */
  body?: Uint8Array | null;
  /** ends the request (Go: the request's context) */
  signal?: AbortSignal;
}

/** The station's answer: status, headers (lower-cased names, one value each), body bytes. Every status is an answer, not an error. */
export interface EngineResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

/**
 * The carrier of engine requests. CLI: the station socket (transport/,
 * F6), which stamps the routed Cell (X-PF-Profile) and the step/task token
 * (Authorization: Bearer). Station: its in-process dispatcher (E0, F14).
 * A rejection is a transport failure — the request did not complete.
 */
export interface EngineTransport {
  request(req: EngineRequest): Promise<EngineResponse>;
}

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
    local: import('./context.ts').CliContext;
  }
}
