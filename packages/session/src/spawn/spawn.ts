import type { ExitInfo } from '../frame/index.ts';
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

/** ExitReporter is the optional face of a Handle that can describe its process's exit once done() is true. */
export interface ExitReporter {
  exitInfo(): ExitInfo;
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
 * it to block the file writes and commands the step's lane denies. One name, packages/session/src/access's.
 */
export { EnvStepAccess } from '../access/index.ts';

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
