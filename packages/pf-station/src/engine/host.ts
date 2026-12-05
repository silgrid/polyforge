// host.ts — the engine host: createEngine assembles the whole station engine (every Cell's runtime, driver, observe,
// gitops, token registry and routes behind one Router) and EngineHost starts, drains, reports and stops it
// (polyforge#286 dev.29 E6, frozen point F20).
// Go: internal/polyforge/daemon/{main.go (Main's assembly), cells.go (NewHost, Run, startCell, Shutdown,
// statusRoute, opsConfigRoute), daemon.go (New, Run), upgradedrain.go, shutdown.go}.
//
// One EngineHost per station process (E0 listenStation refuses a second one on the same socket). Every Cell is one
// AIHub identity domain with its own engine; the default Cell is the baseline (its failure refuses the start), a
// named Cell that cannot load is isolated. Crash equals shutdown: every state change is durable when it happens, so
// shutdown() only stops the work (W72 order: refuse every new-work entry first, stop the analysis queue, wait for the
// task manager's in-flight work — OnTerminal writes and requeues included —, then the runtime actors, then exit).

import type { cli } from '@polyforge/pf-core/contract';
import type { Router } from '../routes/index.ts';
import type { EngineLaunch } from './launch.ts';

/** The exit codes of a station run (Go daemon/main.go; supervisor.NeedsOperatorExit). */
export const ENGINE_EXIT = Object.freeze({
  /** a clean shutdown */
  OK: 0,
  /** a run error (the socket died, a Cell crashed) */
  FAILURE: 1,
  /** a command line the vocabulary refuses */
  USAGE: 2,
  /** a startup refusal only an operator can fix (configuration, identity, workspace, on-disk state; EX_CONFIG) */
  NEEDS_OPERATOR: 78,
} as const);

/** The station's process-level inputs (never read from globals: tests pass a hermetic set). */
export interface EngineOptions {
  /** the station's environment (PF_DAEMON_SOCKET, POLYFORGE_DATA_DIR, PATH …); never expanded into a step's (D1b whitelist) */
  env: Readonly<Record<string, string | undefined>>;
  /** the home dir the default config, data dir and operator agent dir resolve under */
  home: string;
  /** the working dir the relative --workflows-dir / --data-dir resolve against */
  cwd: string;
  /** one stderr line ("daemon: …"), without the newline */
  log(line: string): void;
  /** the clock (default () => new Date()) */
  now?: () => Date;
  /**
   * GET /status?harnesses=1's provider (F3: apps/workstation/service harnesses.ts `statuses(cell)`, the one harness
   * inventory, cut-list M4): one Cell's harness facts in the cli.HarnessStatus shape. null/absent = none injected —
   * `harnesses` is then omitted (the dev entry injects none).
   */
  harnesses?: ((cell: HarnessCell) => Promise<Record<string, cli.HarnessStatus>>) | null;
}

/** One Cell's current harness settings, read anew at every GET /status?harnesses=1 (F3 HarnessCell's shape). */
export interface HarnessCell {
  /** the configured commands ('' = `pi` / `claude` on PATH); claudeBin is the live (reloaded) value */
  piBin: string;
  claudeBin: string;
  /** the Cell's harness root (step-agent, step-agent-sessions) */
  harnessRoot: string;
  /** the Cell's model-credential source directory (the default Cell's: the operator agent dir) */
  operatorAgentDir: string;
  /** '' for the default Cell */
  profile: string;
  /** the Cell's [model] source declaration: '', 'shared-default' or an absolute directory */
  modelSource: string;
}

/** A refused start (Go "pf daemon: refusing to start: …"): the message names the cause; exitCode is NEEDS_OPERATOR or FAILURE. */
export class EngineRefusal extends Error {
  override readonly name = 'EngineRefusal';
  readonly exitCode: number;
  constructor(message: string, exitCode: number = ENGINE_EXIT.NEEDS_OPERATOR, options?: ErrorOptions) {
    super(message, options);
    this.exitCode = exitCode;
  }
}

/** POST /ops/drain's request (Go opsDrainRoute). */
export interface DrainRequest {
  upgrade: boolean;
  force: boolean;
}

/** POST /ops/drain's 200 answer; a refusal (no --upgrade, busy Cells without --force) throws PfError DAEMON-400/409. */
export interface DrainAnswer {
  upgrading: true;
  forced: boolean;
  detail: string;
}

/** The assembled station engine. */
export interface EngineHost {
  /** the station's Router: the socket face serves it; F1 calls `router.dispatch(req, identity)` in process */
  readonly router: Router;
  /** the resolved socket path */
  readonly socket: string;
  /** the resolved Host data dir */
  readonly dataDir: string;
  /**
   * Go Host.Run up to its serving point: the data-dir lock, every Cell started (default first — its failure rejects
   * with EngineRefusal; a named Cell's isolates it), the socket bound (E0 listenStation). Call once.
   */
  start(): Promise<void>;
  /** Settles with the run's exit code (ENGINE_EXIT) once the run ended: a shutdown, the default Cell stopping, a dead socket. */
  readonly done: Promise<number>;
  /** Stops every Cell (in parallel) and then the socket, in the W72 order. Idempotent: later callers wait for the first. */
  shutdown(cause: string): Promise<void>;
  /** GET /status's Host aggregate (no profile): the default Cell's facts, every Cell's jobs and block, the Host counts. */
  status(q?: { harnesses?: boolean }): Promise<cli.StatusResponse>;
  /** POST /ops/drain: sets the Host-wide upgrade drain first, then judges every Cell. */
  drain(req: DrainRequest): Promise<DrainAnswer>;
}

/**
 * Assembles the station engine from a launch (Go daemon.Main up to NewHost): the Host file set, the data-dir layout
 * gate, each Cell's config, engine and routes. Nothing listens and no Cell runs yet (start()). Throws EngineRefusal.
 */
export async function createEngine(launch: EngineLaunch, opts: EngineOptions): Promise<EngineHost> {
  const { assembleStation } = await import('./station.ts');
  return assembleStation(launch, opts);
}
