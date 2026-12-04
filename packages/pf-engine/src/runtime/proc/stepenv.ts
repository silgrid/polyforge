// stepenv.ts — the environment of every step and task process (polyforge#286 dev.29 D1b,
// TS-SPLIT F8). Go: internal/polyforge/runtime/stepenv.go (the daemon-owned step env, StepPath,
// stepEnvAdditions, stepToolWindow) and the sanitize point of runtime/spawn.go:105-160
// (envSanitizer.childEnv), joined with supervisor/env.go's allow-list (env.ts).
//
// stepEnv is the ONE place a step or task process's environment is built, in this order:
//   1. the station's own environment passes the allow-list (env.ts daemonEnvAllowed) — in Go the
//      daemon's environment was already that list (`pf daemon ensure`/`pf supervise`); the station
//      is started with more (PF_STATION_PASSWORD, the launcher's own variables), so the list moves
//      here;
//   2. every PF_* and POLYFORGE_* name is stripped, and any entry whose VALUE equals a configured
//      secret, so even a renamed variable cannot smuggle it; a name the additions set is dropped too
//      (the additions' value replaces it);
//   3. the additions are appended. A PF_* or POLYFORGE_* name in them must be one the contract
//      names (STEP_ENV_PF_NAMES), a PF_PARAM_<NAME>, or a dispatch token — never a PF_* glob: the
//      station's own environment carries PF_STATION_PASSWORD (A1 H3). Any other name (PATH, TMPDIR,
//      the harness's own switches) is the spawner's to set.

/**
 * The PF_* names a step or task process may carry — closed, never a glob:
 * - docs/reference/workflow-contract.md "The step interface" → Environment and "Scripts":
 *   PF_WI_ID … PF_CONTAINER_ENGINE (PF_PARAM_<NAME> is EnvParamPrefix + the upper-cased name);
 * - the task agent's identity PF_TASK_ID (docs/reference/uds-routes.md:8, task/dispatch.go taskEnv);
 * - the dispatch tokens PF_STEP_TOKEN / PF_TASK_TOKEN (plan-arch §3, TS-SPLIT F4).
 */
export const STEP_ENV_PF_NAMES: readonly string[] = Object.freeze([
  'PF_WI_ID', 'PF_DAEMON_ID', 'PF_DAEMON_SOCKET', 'PF_ROUND', 'PF_STEP', 'PF_SPAWN', 'PF_TOOL_WINDOW_MS',
  'PF_CAPSULE', 'PF_LANE_DIR', 'PF_SHARED_DIR', 'PF_PYTHON',
  'PF_CELL', 'PF_CELL_SERVER', 'PF_DEPLOY_ENV', 'PF_CELL_TARGETS', 'PF_CONTAINER_ENGINE',
  'PF_TASK_ID',
  'PF_STEP_TOKEN', 'PF_TASK_TOKEN',
]);

/** A step param's variable prefix (common/spawn EnvParamPrefix): PF_PARAM_ + the name upper-cased. */
export const EnvParamPrefix = 'PF_PARAM_';

/**
 * The shape of a step param's variable: EnvParamPrefix + an upper-cased workflow.ParamName
 * (registry.go:147 `^[a-z][a-z0-9_]{0,63}$`).
 */
export const envParamNameRe = /^PF_PARAM_[A-Z][A-Z0-9_]{0,63}$/;

/** Whether an addition may carry the PF_* or POLYFORGE_* name: STEP_ENV_PF_NAMES or a PF_PARAM_<NAME>. */
export function isStepEnvPfName(name: string): boolean {
  throw new Error('unimplemented: isStepEnvPfName');
}

/** The input of stepEnv. */
export interface StepEnvInput {
  /** The station's own environment (process.env's shape); an undefined value is an unset name. */
  base: Readonly<Record<string, string | undefined>>;
  /**
   * What the spawner sets, appended in insertion order after the filtered base; a name here replaces
   * the base's copy. A PF_* / POLYFORGE_* name must pass isStepEnvPfName, else stepEnv throws.
   */
  additions: Readonly<Record<string, string>>;
  /** Configured secret values (the aihub api key, a push credential …); "" entries are ignored. */
  secrets: readonly string[];
}

/** The step or task process's environment (see the file comment for the three stages). */
export function stepEnv(input: StepEnvInput): Record<string, string> {
  throw new Error('unimplemented: stepEnv');
}

// ---------------------------------------------------------------------------
// The daemon-owned step env (stepenv.go:164-343)

/** One serving Cell's target facts (stepenv.go:170 CellTarget). */
export interface CellTarget {
  profile: string;
  server: string;
  deployEnv: string;
}

/** The daemon-owned step environment (stepenv.go:177 StepEnv); Config.stepEnv answers it live. */
export interface StepEnv {
  /** The live [daemon] command_path ("" = unset: a step keeps the PATH it inherits). */
  commandPath: string;
  /** The directory of the station's own pf executable, symlinks resolved ("" = unknown). */
  pfDir: string;
  /** The interpreter a step's scripts run under (PF_PYTHON). */
  python: string;
  /** The Cell the step's work item belongs to (PF_CELL). */
  cell: string;
  /** That Cell's AIHub base URL as configured (PF_CELL_SERVER). */
  cellServer: string;
  /** That Cell's deploy configuration file (PF_DEPLOY_ENV). */
  deployEnv: string;
  /** Every serving Cell's target facts, default first (PF_CELL_TARGETS); null = none. */
  cellTargets: readonly CellTarget[] | null;
  /** The resolved [daemon] container_engine ("" = unstated: PF_CONTAINER_ENGINE stays unset). */
  containerEngine: string;
}

/**
 * The harness-neutral entries of the step env (stepenv.go:236 Vars): PF_PYTHON, PF_CELL,
 * PF_CELL_SERVER, PF_DEPLOY_ENV, PF_CELL_TARGETS (empty values included), then PF_CONTAINER_ENGINE
 * only when stated.
 */
export function stepEnvVars(e: StepEnv): Record<string, string> {
  throw new Error('unimplemented: stepEnvVars');
}

/**
 * The PATH a step process of the harness binary harnessBin starts with (stepenv.go:261 StepPath):
 * "" when commandPath is unset, else pfDir, the harness binary's directory (harnessDir) and
 * commandPath, each entry once. `path` is the PATH harnessBin resolves on (the station's own).
 */
export async function stepPath(e: StepEnv, harnessBin: string, path?: string): Promise<string> {
  throw new Error('unimplemented: stepPath');
}

/**
 * The directory of the harness binary bin as the station starts it (stepenv.go:271 HarnessDir):
 * resolved on `path` like Go's exec.LookPath, symlinks kept, made absolute; "" when it does not
 * resolve. `path` defaults to process.env.PATH.
 */
export async function harnessDir(bin: string, path?: string): Promise<string> {
  throw new Error('unimplemented: harnessDir');
}

/** PATH values joined into one, each entry once (first kept, order kept, empty dropped) — stepenv.go:287. */
export function joinPath(...paths: string[]): string {
  throw new Error('unimplemented: joinPath');
}

/** A step's TMPDIR: <capsule>/artifacts/downloads/tmp (stepenv.go:302 stepTMPDir). */
export function stepTMPDir(capsuleDir: string): string {
  throw new Error('unimplemented: stepTMPDir');
}

/** The part of the runtime Config stepEnvAdditions and stepToolWindowMs read (D1a core.ts Config). */
export interface StepEnvConfig {
  stepEnv?: (() => StepEnv) | null;
  toolWindowMs?: number;
}

/** The part of one derivation's SpawnParams stepEnvAdditions and stepToolWindowMs read. */
export interface StepEnvParams {
  capsuleDir?: string;
  laneDir?: string;
  round?: number;
  stepID?: string;
  spawnN?: number;
  params?: Readonly<Record<string, string>> | null;
  toolWindowMs?: number;
}

/**
 * The step-environment entries of one derivation (stepenv.go:317 stepEnvAdditions): the station's
 * step env when cfg binds a source (with its PATH composed for harnessBin), TMPDIR and PF_CAPSULE,
 * PF_LANE_DIR and PF_SHARED_DIR, PF_ROUND (round > 0), PF_STEP and PF_SPAWN (a named step with
 * spawnN > 0) and PF_PARAM_<NAME> per param in name order. `path` as in stepPath.
 */
export async function stepEnvAdditions(
  cfg: StepEnvConfig, p: StepEnvParams, harnessBin: string, path?: string,
): Promise<Record<string, string>> {
  throw new Error('unimplemented: stepEnvAdditions');
}

/** The tool window a derivation runs under (stepenv.go:349 stepToolWindow): the step's own when declared, else the global. */
export function stepToolWindowMs(cfg: StepEnvConfig, p: StepEnvParams): number {
  throw new Error('unimplemented: stepToolWindowMs');
}
