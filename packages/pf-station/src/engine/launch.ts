// launch.ts — the engine host's launch vocabulary (polyforge#286 dev.29 E6, frozen point F15/F20).
// Go: internal/polyforge/cli/daemon_flags.go DefineDaemonFlags, internal/polyforge/daemon/main.go flag handling.
//
// The flag vocabulary is R0's (test/engine_host_test.go:30-37): --socket, --server, --api-key, --machine-id,
// --data-dir, --workflows-dir, --pi-bin, --claude-bin, --config, --git-remote-base, --auto and the supervision bounds
// (--silence-window, --tool-window, --step-timeout, --stall-window, --model-error-grace), plus the rest of Go's
// DefineDaemonFlags set (test/dev knobs and the [daemon]-table overrides). Go flag syntax: `-name` or `--name`,
// `--name=value` or `--name value`, a bool takes only `--name` / `--name=false`; durations are Go duration strings.

/** The parsed launch: every Go DefineDaemonFlags flag, durations in ms (0 = the documented default). */
export interface EngineLaunch {
  /** --config: the Host file (default ~/.config/polyforge/cli.toml) */
  config: string;
  /** --socket: the station's unix socket ("" = env PF_DAEMON_SOCKET, else the Host file's daemon_socket, else the default) */
  socket: string;
  /** --server: the default Cell's AIHub base URL (test/dev; production reads the Host file) */
  server: string;
  /** --api-key: the default Cell's AIHub key (test/dev; pins the key) */
  apiKey: string;
  /** --machine-id: the default Cell's daemon id seed */
  machineId: string;
  /** --display-name (test/dev; default hostname) */
  displayName: string;
  /** --data-dir: the Host data dir (default env POLYFORGE_DATA_DIR, else ~/.local/share/polyforge) */
  dataDir: string;
  /** --workflows-dir (default ./workflows, made absolute) */
  workflowsDir: string;
  /** --pi-bin: the pi harness binary (test/dev injection point; default pi) */
  piBin: string;
  /** --claude-bin: the claude harness binary (pins claude_bin) */
  claudeBin: string;
  /** --harness-root ([daemon] harness_root) */
  harnessRoot: string;
  /** --operator-agent-dir ([daemon] operator_agent_dir) */
  operatorAgentDir: string;
  /** --git-remote-base (test/dev; default <server>/git) */
  gitRemoteBase: string;
  /** --launcher (claude|pi-web|non-interactive) */
  launcher: string;
  /** --max-concurrent-jobs ([daemon] max_concurrent_jobs; 0 = default 4) */
  maxConcurrentJobs: number;
  /** --recall-topk (test/dev; 0 = default 10) */
  recallTopK: number;
  /** --auto (null = not given: the persisted switch wins) */
  auto: boolean | null;
  /** --silence-window, --tool-window, --step-timeout, --stall-window, --model-error-grace, --ask-warm-window, --revalidate-every */
  silenceWindowMs: number;
  toolWindowMs: number;
  stepTimeoutMs: number;
  stallWindowMs: number;
  modelErrorGraceMs: number;
  askWarmWindowMs: number;
  revalidateEveryMs: number;
  /** --heartbeat-every (default 60 s; 0 disables) */
  heartbeatEveryMs: number;
  /** the flag names given on the command line (Go fs.Visit: flagWasSet, flagPinned, applyDaemonTable) */
  set: ReadonlySet<string>;
}

/** A command line the vocabulary does not accept (Go flag.ContinueOnError: exit 2, the message on stderr). */
export class EngineUsageError extends Error {
  override readonly name = 'EngineUsageError';
}

/** The default launch (no flag given). */
export function defaultLaunch(): EngineLaunch {
  throw new Error('unimplemented: defaultLaunch');
}

/** Parses the engine argv (the flags only; no subcommand). Throws EngineUsageError on an unknown flag, a bad value or a positional argument. */
export function parseEngineArgs(argv: readonly string[]): EngineLaunch {
  void argv;
  throw new Error('unimplemented: parseEngineArgs');
}

/** Parses a Go duration string ("90m", "1h30m", "500ms", "-1s", "0") into ms; throws EngineUsageError. */
export function parseGoDuration(s: string): number {
  void s;
  throw new Error('unimplemented: parseGoDuration');
}
