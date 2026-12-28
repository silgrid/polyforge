/**
 * The station's supervision tool window in milliseconds, in every step whatever the harness. `pf step` bounds its waits
 * by it (and by BASH_MAX_TIMEOUT_MS when that is smaller), so no blocking call outlives the station's tool rule.
 */
export const EnvToolWindow = 'PF_TOOL_WINDOW_MS';

/** The step's round: a step reuses a script's result file only when its round is the current one. */
export const EnvRound = 'PF_ROUND';
/** Which dispatch a step process is (step id, spawn ordinal): its `pf step` calls are recorded under them. */
export const EnvStep = 'PF_STEP';
export const EnvSpawn = 'PF_SPAWN';
/**
 * The line a step ends each commit message with: `Co-Authored-By: <model> via <harness> <noreply@polyforge.invalid>`. The
 * shared facts check reads its shape, so the address and the " via " stay fixed.
 */
export const EnvCommitTrailer = 'PF_COMMIT_TRAILER';

/*
 * Where a step's scripts run from: the capsule root, the lane snapshot (<capsule>/workflows/<lane>), the shared tree
 * beside it (<capsule>/workflows/_shared) and the Python the station checked at its start ([daemon] python, else python3
 * on its PATH). A skill runs "$PF_PYTHON" "$PF_SHARED_DIR/scripts/<name>.py".
 */
export const EnvCapsule = 'PF_CAPSULE';
export const EnvLaneDir = 'PF_LANE_DIR';
export const EnvSharedDir = 'PF_SHARED_DIR';
export const EnvPython = 'PF_PYTHON';

/** "docker" or "podman". Never injected empty: a script takes an unset variable as docker. */
export const EnvContainerEngine = 'PF_CONTAINER_ENGINE';

/*
 * PF_CELL: "default" for the Host's own Cell, else the profile. PF_CELL_SERVER: that Cell's AIHub base URL as configured,
 * the target a deploy must reach. PF_DEPLOY_ENV: the absolute path of the file its deploys read (deploy.env, or
 * deploy-<profile>.env for a named Cell). PF_CELL_TARGETS: one line per serving Cell,
 * "<profile>\t<server>\t<deploy-env-path>", so a deploy checks each target against its own row.
 */
export const EnvCell = 'PF_CELL';
export const EnvCellServer = 'PF_CELL_SERVER';
export const EnvDeployEnv = 'PF_DEPLOY_ENV';
export const EnvCellTargets = 'PF_CELL_TARGETS';

/** Neither a credential nor an entry point: the step guard reads it. Set only when there is something to enforce. */
export { EnvStepAccess } from '../../access/index.ts';
