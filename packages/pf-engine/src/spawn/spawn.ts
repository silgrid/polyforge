// spawn.ts — Go: internal/common/spawn/spawn.go (polyforge#286 dev.29 K0 F3). The process-derivation contract
// shared by the runtime (station assembly) and the driver (step-process spawning).
//
// Mapping (K0 interface.md §1): a context.Context is the leading `signal`, a time.Duration a number of
// milliseconds named `…Ms`, an error return a rejected Promise (or a throw for pure code); a struct the caller
// fills has optional fields (undefined = Go's zero value), one the callee answers has required fields.

import type { StepAccess } from '@polyforge/harness/access';
import * as gostd from '@polyforge/pf-core/gostd';

/** Params describes one agent derivation. */
export interface Params {
  workItemID?: string;
  capsuleDir?: string;
  /** PUBLIC fingerprint (B3), never the secret */
  sessionHandle?: string;
  spawnN?: number;
  transcriptPath?: string;
  resume?: boolean;
  initialPrompt?: string;
  model?: string;
  /**
   * The candidate's thinking effort (polyforge#176; "" = the harness's own default — no flag). The spawner maps it
   * onto its harness's flag.
   */
  effort?: string;
  /** The step harness this derivation runs on (polyforge#159; "" = pi). The runtime spawner dispatches on it. */
  harness?: string;
  /**
   * The harness-native session id the station chose for this derivation (claude: the --session-id / --resume
   * uuid; "" for pi, whose session rides transcriptPath).
   */
  harnessSession?: string;
  /**
   * The step round this derivation belongs to (EnvRound): the step's fresh entries count, so a resume, a crash
   * re-derivation and an owner's message stay in the round and a rewind's re-entry opens the next. 0 = not stated
   * (no variable).
   */
  round?: number;
  /**
   * The workflow step this derivation runs (EnvStep; "" = not stated, no variable). With spawnN (EnvSpawn) it is
   * the identity the step's `pf step` calls are recorded under.
   */
  stepID?: string;
  /**
   * The lane snapshot the derivation's step runs (<capsuleDir>/workflows/<lane>; EnvLaneDir, and EnvSharedDir its
   * shared tree beside it); "" = not stated, neither variable.
   */
  laneDir?: string;
  /**
   * The step's own supervision tool window when its lane declares one (budget.tool_minutes); 0 = none declared,
   * the station's global window applies. A declared window is also what the claude adapter sizes the Bash tool's
   * default timeout to (the max).
   */
  toolWindowMs?: number;
  /**
   * The step's params at their final values for this derivation (polyforge#78: lane default, project, ticket
   * overlay), exported as envParamName(name) each; null = the step declares none.
   */
  params?: ReadonlyMap<string, string> | null;
  /**
   * The step's access (polyforge#286 dev.31: the lane's `access`, its defaults layered in; auth-model §2.3, §4.2).
   * The spawner compiles it for its harness (@polyforge/harness/access compileStep): claude — the rules join the
   * step's `--settings` and network open adds the web tools to its surface; pi — EnvStepAccess, the step guard's
   * input. undefined = the step declares none: today's argv and environment, byte for byte. A capsule path the rules
   * cannot carry rejects the derivation.
   */
  access?: StepAccess;
  journal?: ((pid: number, startedAt: string) => Promise<void>) | null;
  /**
   * When set, builds the initial prompt AFTER the runtime has verified this dispatch's pi capability
   * (polyforge#227): the runtime parses the switch, validates the built-in resources and runs the compatibility
   * probe, then calls it exactly once with the verified capability and uses its answer as the process's initial
   * prompt. The driver sets it for a pi step that carries the sub-agent rules, so the prompt's sub-agent fact and
   * the runtime's gate are one judgment; a direct spawn without it still runs the same gate.
   */
  finalPrompt?: ((c: Capability) => Promise<string>) | null;
  /**
   * When set, receives every raw stdout record line the process emits (the harness translator's input). It runs
   * on the stdout reader: it must be cheap and must never block.
   */
  onRecord?: ((line: string) => void) | null;
  /**
   * When set, is called exactly once when the process is gone (after the stdout reader — every record through
   * onRecord — and the stderr copy each caught up with what the process left in its pipe, each within its own
   * bound; a descendant merely holding a pipe open does not delay it), BEFORE done() turns true.
   */
  onExit?: ((e: ExitInfo) => void) | null;
}

/**
 * StderrIncompleteNote is the record of a stderr tail read before its copy caught up with the exit
 * (ExitInfo.stderrIncomplete), as the runtime and the driver render it into a failure's text. It names no failure
 * class: the classification never reads it as one.
 */
export const StderrIncompleteNote = 'stderr tail incomplete: its copy had not caught up with the exit';

/**
 * StdoutIncompleteNote is the record of an exit announced before the stdout reader caught up with it
 * (ExitInfo.stdoutIncomplete), as the driver renders it into a failure's text. It names no failure class: the
 * classification never reads it as one.
 */
export const StdoutIncompleteNote = 'stdout records incomplete: its reader had not caught up with the exit';

/** ExitInfo describes how a derived process ended. */
export interface ExitInfo {
  /** the exit status (-1 when the process was killed by a signal) */
  code: number;
  /** names the terminating signal, "" when it exited normally */
  signal: string;
  /** the tail of the process's stderr (bounded), as it stands when the ExitInfo is read */
  stderrTail: string;
  /**
   * When the ExitInfo was read, the copy of the process's stderr had not yet caught up with what the process left
   * in its pipe (its drain bound passed first), so stderrTail may lack the process's last words.
   */
  stderrIncomplete: boolean;
  /**
   * When the ExitInfo was read, the stdout reader had not yet caught up with what the process left in its pipe
   * (its drain bound passed first), so the process's last records may not have reached onRecord yet.
   */
  stdoutIncomplete: boolean;
}

/** ExitReporter is the optional face of a Handle that can describe its process's exit once done() is true. */
export interface ExitReporter {
  exitInfo(): ExitInfo;
}

/** Handle is the supervised face over one derived agent process. */
export interface Handle {
  pid(): number;
  startedAt(): string;
  alive(): boolean;
  done(): boolean;
  terminate(boundMs: number): Promise<void>;
}

/** Spawner derives agent processes. */
export interface Spawner {
  spawn(signal: AbortSignal, p: Params): Promise<Handle>;
}

/**
 * EnvToolWindow is the environment variable through which the station threads its supervision tool window Y
 * (milliseconds) into every step process, whatever the harness. The step scripts derive their deadline from it
 * (and from BASH_MAX_TIMEOUT_MS when that is smaller, workflows/_shared/scripts/pfstep/deadline.py), so no step —
 * pi included — can make one blocking call outlive the station's tool rule.
 */
export const EnvToolWindow = 'PF_TOOL_WINDOW_MS';

/**
 * The step's place in the work item (workflow contract v2): the step round the dispatch belongs to
 * (Params.round) — a step reuses a script's result file only when its round is the current one.
 */
export const EnvRound = 'PF_ROUND';
/**
 * EnvStep and EnvSpawn name the dispatch a step process is (the step id and the spawn ordinal): the identity
 * the step's `pf step` calls are recorded under, so the station knows which dispatch called.
 */
export const EnvStep = 'PF_STEP';
export const EnvSpawn = 'PF_SPAWN';
/**
 * The line a step ends each commit message with (`Co-Authored-By: <model> via <harness> <noreply@polyforge.invalid>`):
 * the model that made the commit, beside the author the station HOME's git identity gives. The shared facts check
 * reads its shape, so the address and the " via " stay fixed.
 */
export const EnvCommitTrailer = 'PF_COMMIT_TRAILER';

/*
 * The places a step's scripts run from (the workflow contract's "Scripts" section): the capsule root
 * (Params.capsuleDir), the lane snapshot the step runs (Params.laneDir: <capsule>/workflows/<lane>) and the
 * shared tree beside it (<capsule>/workflows/_shared), and the Python interpreter the station resolved and checked
 * at its start ([daemon] python, else python3 on its PATH). A skill runs a script as
 * "$PF_PYTHON" "$PF_SHARED_DIR/scripts/<name>.py".
 */
export const EnvCapsule = 'PF_CAPSULE';
export const EnvLaneDir = 'PF_LANE_DIR';
export const EnvSharedDir = 'PF_SHARED_DIR';
export const EnvPython = 'PF_PYTHON';

/**
 * EnvContainerEngine (polyforge#159, 84-engine) is the container backend a verification container runs on: the
 * station-resolved [daemon] container_engine — "docker" or "podman" — of every step process; the step's scripts
 * pick their container backend by it (an unset variable is their docker default, so the value is never injected
 * empty). A step's own copy never reaches it (the step environment drops inherited PF_* names).
 */
export const EnvContainerEngine = 'PF_CONTAINER_ENGINE';

/*
 * The Cell facts a step process carries (polyforge#75): the Cell its work item belongs to (PF_CELL: "default"
 * for the Host's own Cell, else the named Cell's profile), that Cell's AIHub base URL as configured
 * (PF_CELL_SERVER — the deploy target a deploy procedure must reach) and the deploy configuration file that Cell's
 * deploys read (PF_DEPLOY_ENV, an absolute path named by the Host configuration directory: deploy.env for the
 * default Cell, deploy-<profile>.env for a named one). The station is the one source of all three.
 *
 * PF_CELL_TARGETS (polyforge#76) extends the same ownership to the whole machine: every serving Cell's target
 * facts, one line per Cell — "<profile>\t<server>\t<deploy-env-path>" — from which a deploy procedure derives its
 * deploy targets (every Cell whose deploy configuration file exists is one) and checks each target against its own
 * row. A step's own copy of any of them never reaches it (the step environment drops inherited PF_* names).
 */
export const EnvCell = 'PF_CELL';
export const EnvCellServer = 'PF_CELL_SERVER';
export const EnvDeployEnv = 'PF_DEPLOY_ENV';
export const EnvCellTargets = 'PF_CELL_TARGETS';

/**
 * EnvStepAccess (polyforge#286 dev.31) carries a pi step's compiled access (Params.access, JSON) to the step guard,
 * set only when the access has something to enforce. It is neither a credential nor an entry point: the guard reads
 * it to block the file writes and commands the step's lane denies. One name, @polyforge/harness/access's.
 */
export { EnvStepAccess } from '@polyforge/harness/access';

/**
 * Capability is the verified capability profile of one pi dispatch: what the runtime's startup gate proved about
 * this derivation, handed to Params.finalPrompt so the prompt states it and the gate enforces it from the same
 * answer.
 */
export interface Capability {
  /**
   * The pi sub-agent worker may be used by this dispatch — pi_subagents is on AND the built-in resources and the
   * pi capability probe both passed.
   */
  piSubagents: boolean;
}

/** InvalidPiSubagentsError is the switch's one parse rule: the value is neither empty, off nor on. */
export class InvalidPiSubagentsError extends Error {
  readonly value: string;
  constructor(value: string) {
    super(`pi_subagents ${gostd.goQuote(value)} is invalid: want on or off`);
    this.name = 'InvalidPiSubagentsError';
    this.value = value;
  }
}

/**
 * PiSubagents parses the pi sub-agent switch (owner ruling 2026-11-22 Q1): empty and off disable it, on enables it
 * (trimmed and case-insensitive); anything else throws InvalidPiSubagentsError. One parser, used by the driver and
 * the runtime alike. (strings.EqualFold against "on"/"off": no rune but the ASCII letters folds to o, n or f, so
 * an ASCII lower-casing compares the same.)
 */
export function piSubagents(params: ReadonlyMap<string, string> | null | undefined): boolean {
  const value = gostd.trimSpace(params?.get('pi_subagents') ?? '');
  const folded = value.toLowerCase();
  if (value === '' || folded === 'off') return false;
  if (folded === 'on') return true;
  throw new InvalidPiSubagentsError(value);
}

/** EnvParamPrefix starts the name a step param reaches the step process under (polyforge#78): envParamName. */
export const EnvParamPrefix = 'PF_PARAM_';

/**
 * EnvParamName answers the environment variable of the step param name (Params.params): EnvParamPrefix and the
 * name upper-cased — the name's shape (workflow ParamName, ^[a-z][a-z0-9_]{0,63}$) keeps the result a legal
 * variable name and ASCII, where String#toUpperCase is Go's strings.ToUpper. The step environment drops every
 * inherited PF_* name, so the step's value is always the station's.
 */
export function envParamName(name: string): string {
  return EnvParamPrefix + name.toUpperCase();
}
