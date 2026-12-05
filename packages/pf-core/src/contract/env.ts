// env.ts — the PF_* environment variables, each with the dev.28 Go sites that named it (file:line in the Go tree of
// that release). Hand-maintained since dev.30 (polyforge#286 ROUTES); it was generated from the dev.28 Go pf's
// table until then.

/**
 * Where the Go tree names a PF_* variable. role: read (os.Getenv/LookupEnv),
 * write (os.Setenv/Unsetenv), child-env (a spawned process's NAME=),
 * const:<Name>/var:<Name> (a declared name), ref (another literal use),
 * asset (an embedded step-agent asset reads it). site = file:line.
 */
export interface PfEnvSite {
  site: string;
  role: string;
}

export interface PfEnvVar {
  name: string;
  /** a name prefix (PF_PARAM_<NAME>) */
  prefix: boolean;
  sites: readonly PfEnvSite[];
}

/** Every PF_* name (29). Scope: non-test Go files under cmd/ and internal/ (testdata skipped): a string literal that is exactly PF_NAME or PF_NAME= (a child's environment entry); plus every PF_* token of the non-test, non-markdown, non-Go files under internal/ (the embedded step-agent assets), role asset */
export const PF_ENV: readonly PfEnvVar[] = [
  { name: "PF_API_KEY", prefix: false, sites: [{ site: "internal/polyforge/cli/cli.go:697", role: "ref" }] },
  { name: "PF_BIN", prefix: false, sites: [{ site: "internal/polyforge/cli/verbs_supervise.go:251", role: "ref" }, { site: "internal/polyforge/cli/verbs_supervise.go:256", role: "child-env" }] },
  { name: "PF_CAPSULE", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:159", role: "const:EnvCapsule" }, { site: "internal/testenv/testenv.go:179", role: "ref" }, { site: "internal/polyforge/runtime/stepagentassets/extensions/guard/index.ts:161", role: "asset" }] },
  { name: "PF_CELL", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:191", role: "const:EnvCell" }, { site: "internal/testenv/testenv.go:179", role: "ref" }] },
  { name: "PF_CELL_SERVER", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:192", role: "const:EnvCellServer" }, { site: "internal/testenv/testenv.go:179", role: "ref" }] },
  { name: "PF_CELL_TARGETS", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:194", role: "const:EnvCellTargets" }, { site: "internal/testenv/testenv.go:179", role: "ref" }] },
  { name: "PF_CONTAINER_ENGINE", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:172", role: "const:EnvContainerEngine" }] },
  { name: "PF_CRASH_AT", prefix: false, sites: [{ site: "internal/polyforge/crashpoint/crashpoint.go:14", role: "const:EnvVar" }] },
  { name: "PF_DAEMON_ID", prefix: false, sites: [{ site: "internal/polyforge/cli/stepctx.go:24", role: "const:stepDaemonIDEnv" }, { site: "internal/polyforge/daemon/main.go:54", role: "read" }, { site: "internal/polyforge/runtime/claudespawn.go:363", role: "child-env" }, { site: "internal/polyforge/runtime/cleanup.go:552", role: "child-env" }, { site: "internal/polyforge/runtime/spawn.go:248", role: "child-env" }, { site: "internal/polyforge/runtime/stepproc.go:82", role: "child-env" }, { site: "internal/polyforge/runtime/taskproc.go:43", role: "child-env" }, { site: "internal/polyforge/summarize/dispatch.go:261", role: "ref" }, { site: "internal/polyforge/task/dispatch.go:224", role: "child-env" }, { site: "internal/testenv/testenv.go:179", role: "ref" }, { site: "internal/polyforge/runtime/stepagentassets/extensions/subagent/index.ts:125", role: "asset" }] },
  { name: "PF_DAEMON_SOCKET", prefix: false, sites: [{ site: "internal/polyforge/cli/config.go:522", role: "read" }, { site: "internal/polyforge/cli/profile.go:207", role: "read" }, { site: "internal/polyforge/cli/verbs_config.go:301", role: "ref" }, { site: "internal/polyforge/daemon/main.go:104", role: "read" }, { site: "internal/polyforge/runtime/claudespawn.go:366", role: "child-env" }, { site: "internal/polyforge/runtime/spawn.go:257", role: "child-env" }, { site: "internal/polyforge/summarize/dispatch.go:261", role: "ref" }, { site: "internal/polyforge/task/dispatch.go:226", role: "child-env" }, { site: "internal/testenv/testenv.go:179", role: "ref" }] },
  { name: "PF_DEPLOY_ENV", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:193", role: "const:EnvDeployEnv" }, { site: "internal/testenv/testenv.go:179", role: "ref" }] },
  { name: "PF_LANE_DIR", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:160", role: "const:EnvLaneDir" }] },
  { name: "PF_PARAM_", prefix: true, sites: [{ site: "internal/common/spawn/spawn.go:236", role: "const:EnvParamPrefix" }] },
  { name: "PF_PROFILE", prefix: false, sites: [{ site: "internal/polyforge/cli/profile.go:57", role: "const:profileEnv" }] },
  { name: "PF_PYTHON", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:162", role: "const:EnvPython" }, { site: "internal/polyforge/runtime/stepagentassets/extensions/guard/index.ts:92", role: "asset" }, { site: "internal/polyforge/runtime/stepagentassets/extensions/guard/rules.ts:869", role: "asset" }] },
  { name: "PF_ROUND", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:143", role: "const:EnvRound" }] },
  { name: "PF_SCRATCH_DIR", prefix: false, sites: [{ site: "internal/polyforge/workspace/scratch_task.go:30", role: "const:EnvScratchDir" }] },
  { name: "PF_SCRATCH_RAW_DIR", prefix: false, sites: [{ site: "internal/polyforge/workspace/scratch_task.go:31", role: "const:EnvScratchRawDir" }] },
  { name: "PF_SERVER", prefix: false, sites: [{ site: "internal/polyforge/cli/cli.go:697", role: "ref" }] },
  { name: "PF_SHARED_DIR", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:161", role: "const:EnvSharedDir" }, { site: "internal/polyforge/runtime/stepagentassets/extensions/guard/index.ts:87", role: "asset" }, { site: "internal/polyforge/runtime/stepagentassets/extensions/guard/index.ts:162", role: "asset" }, { site: "internal/polyforge/runtime/stepagentassets/extensions/guard/rules.ts:869", role: "asset" }] },
  { name: "PF_SPAWN", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:148", role: "const:EnvSpawn" }] },
  { name: "PF_STEP", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:147", role: "const:EnvStep" }, { site: "internal/polyforge/runtime/stepagentassets/extensions/guard/index.ts:160", role: "asset" }] },
  { name: "PF_SUBAGENT_ID", prefix: false, sites: [{ site: "internal/polyforge/runtime/stepagentassets/extensions/subagent/index.ts:58", role: "asset" }, { site: "internal/polyforge/runtime/stepagentassets/extensions/subagent/index.ts:123", role: "asset" }, { site: "internal/polyforge/runtime/stepagentassets/extensions/subagent/index.ts:610", role: "asset" }] },
  { name: "PF_SUBAGENT_KILL_WAIT_MS", prefix: false, sites: [{ site: "internal/polyforge/runtime/stepagentassets/extensions/subagent/index.ts:48", role: "asset" }] },
  { name: "PF_SUBAGENT_TERM_GRACE_MS", prefix: false, sites: [{ site: "internal/polyforge/runtime/stepagentassets/extensions/subagent/index.ts:47", role: "asset" }] },
  { name: "PF_TASK_ID", prefix: false, sites: [{ site: "internal/aihub/migrate.go:306", role: "ref" }, { site: "internal/polyforge/cli/stepctx.go:66", role: "read" }, { site: "internal/polyforge/cli/stepctx.go:94", role: "read" }, { site: "internal/polyforge/cli/verbs_aihub.go:1730", role: "read" }, { site: "internal/polyforge/runtime/taskproc.go:41", role: "child-env" }, { site: "internal/polyforge/runtime/taskproc.go:42", role: "child-env" }, { site: "internal/polyforge/task/dispatch.go:224", role: "child-env" }] },
  { name: "PF_TOOL_WINDOW_MS", prefix: false, sites: [{ site: "internal/common/spawn/spawn.go:137", role: "const:EnvToolWindow" }] },
  { name: "PF_USER_ID", prefix: false, sites: [{ site: "internal/polyforge/cli/config.go:525", role: "read" }, { site: "internal/polyforge/cli/verbs_config.go:308", role: "ref" }] },
  { name: "PF_WI_ID", prefix: false, sites: [{ site: "internal/aihub/migrate.go:306", role: "ref" }, { site: "internal/polyforge/cli/stepctx.go:23", role: "const:stepMarkerEnv" }, { site: "internal/polyforge/daemon/ensure.go:95", role: "read" }, { site: "internal/polyforge/daemon/main.go:54", role: "read" }, { site: "internal/polyforge/runtime/claudespawn.go:363", role: "child-env" }, { site: "internal/polyforge/runtime/cleanup.go:552", role: "child-env" }, { site: "internal/polyforge/runtime/spawn.go:245", role: "child-env" }, { site: "internal/polyforge/runtime/stepproc.go:80", role: "child-env" }, { site: "internal/polyforge/runtime/stepproc.go:81", role: "child-env" }, { site: "internal/polyforge/summarize/dispatch.go:261", role: "ref" }, { site: "internal/testenv/testenv.go:179", role: "ref" }, { site: "internal/polyforge/runtime/stepagentassets/extensions/subagent/index.ts:124", role: "asset" }] },
];

/** The names, as constants (PfEnv.PF_WI_ID === 'PF_WI_ID'). */
export const PfEnv = {
  PF_API_KEY: "PF_API_KEY",
  PF_BIN: "PF_BIN",
  PF_CAPSULE: "PF_CAPSULE",
  PF_CELL: "PF_CELL",
  PF_CELL_SERVER: "PF_CELL_SERVER",
  PF_CELL_TARGETS: "PF_CELL_TARGETS",
  PF_CONTAINER_ENGINE: "PF_CONTAINER_ENGINE",
  PF_CRASH_AT: "PF_CRASH_AT",
  PF_DAEMON_ID: "PF_DAEMON_ID",
  PF_DAEMON_SOCKET: "PF_DAEMON_SOCKET",
  PF_DEPLOY_ENV: "PF_DEPLOY_ENV",
  PF_LANE_DIR: "PF_LANE_DIR",
  PF_PARAM_: "PF_PARAM_",
  PF_PROFILE: "PF_PROFILE",
  PF_PYTHON: "PF_PYTHON",
  PF_ROUND: "PF_ROUND",
  PF_SCRATCH_DIR: "PF_SCRATCH_DIR",
  PF_SCRATCH_RAW_DIR: "PF_SCRATCH_RAW_DIR",
  PF_SERVER: "PF_SERVER",
  PF_SHARED_DIR: "PF_SHARED_DIR",
  PF_SPAWN: "PF_SPAWN",
  PF_STEP: "PF_STEP",
  PF_SUBAGENT_ID: "PF_SUBAGENT_ID",
  PF_SUBAGENT_KILL_WAIT_MS: "PF_SUBAGENT_KILL_WAIT_MS",
  PF_SUBAGENT_TERM_GRACE_MS: "PF_SUBAGENT_TERM_GRACE_MS",
  PF_TASK_ID: "PF_TASK_ID",
  PF_TOOL_WINDOW_MS: "PF_TOOL_WINDOW_MS",
  PF_USER_ID: "PF_USER_ID",
  PF_WI_ID: "PF_WI_ID",
} as const;

export type PfEnvName = keyof typeof PfEnv;
