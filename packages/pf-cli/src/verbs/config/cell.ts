// cell.ts — the Cell lifecycle ops of this Host (polyforge#286 dev.29 C4;
// Go: internal/polyforge/cli/verbs_cell.go). O-a (owner 12-04): `pf cell`
// has no CLI verb any more — these ops are what the station's cells module
// (F1) and the workstation launcher (F2: hub.mjs bindHubKey) call, with
// the same checks, writes and Host requests the Go verbs made.
//
// ctx.engine must be the Host face of the station: no Cell stamp
// (X-PF-Profile) — the /profiles routes are Host routes. The Cell files
// live next to the Host file: dirname(DefaultConfigPath()) resolved from
// ctx.env ($XDG_CONFIG_HOME when absolute, else $HOME/.config). An api key
// is an input value only: it never reaches an error, a result or a log.

import type { cli } from '@polyforge/pf-core/contract';
import type { Op, RawJSON } from '../../kernel/op.ts';

/** cellList's input: none. */
export type CellListInput = Record<string, never>;

/** `pf cell list`: the Host's Cell registry, GET /profiles's answer as the station sent it (cli.ProfilesResponse). */
export const cellList: Op<CellListInput, RawJSON> = async () => {
  throw new Error('unimplemented: cellList');
};

export interface CellAddInput {
  /** a valid named profile (never `default`) */
  profile: string;
  /** the Cell's AIHub base URL */
  server: string;
  /** the Cell's api key (trimmed; refused when empty) */
  apiKey: string;
  /** "shared-default" or an absolute directory; "" / undefined = none */
  modelSource?: string;
  /** a workspace path the Cell maps (with projects) */
  workspace?: string;
  /** the comma-separated projects of workspace */
  projects?: string;
}

export interface CellAddResult {
  /** the Cell file written: <config dir>/cli-<profile>.toml */
  path: string;
  /** the Host's POST /profiles answer (the Cell applied); null = no station answered — saved, applied at its next start */
  applied: RawJSON | null;
}

/** `pf cell add`: writes cli-<profile>.toml (refused when it exists or its mapping conflicts) and asks the Host to add the Cell. */
export const cellAdd: Op<CellAddInput, CellAddResult> = async () => {
  throw new Error('unimplemented: cellAdd');
};

export interface CellRotateKeyInput {
  /** `default` or a named Cell */
  profile: string;
  /** the new api key (trimmed; refused when empty) */
  apiKey: string;
}

/** `pf --json cell rotate-key`'s answer, field for field (never the key). */
export interface RotateKeyResult {
  profile: string;
  /** the Cell's file the key was written to */
  path: string;
  /** the Hub user the new key answers for (POST /profiles/{profile}/verify-key) */
  hub_user: string;
  /** the api_key outcome of the Host's apply (applied, pending-drain, …), "unchanged", or "saved" when no station answered the apply */
  status: string;
  detail?: string;
  outcomes: cli.ConfigKeyOutcome[];
}

/**
 * `pf cell rotate-key`: verifies the new key with the Host against the
 * Cell's AIHub identity, then writes it into the Cell's file (the locked
 * config writer) and asks the Host to apply the file. A key the Hub does
 * not verify, or no station to ask, writes nothing.
 */
export const cellRotateKey: Op<CellRotateKeyInput, RotateKeyResult> = async () => {
  throw new Error('unimplemented: cellRotateKey');
};

export interface CellRemoveInput {
  /** a named Cell (the default Cell cannot be removed) */
  profile: string;
}

export interface CellRemoveResult {
  /** the Cell file removed */
  path: string;
  /** the Host's DELETE /profiles/{profile} answer */
  raw: RawJSON;
}

/** `pf cell remove`: removes the Cell at the Host (refused while it holds work), then its file; its state dir is kept. */
export const cellRemove: Op<CellRemoveInput, CellRemoveResult> = async () => {
  throw new Error('unimplemented: cellRemove');
};
