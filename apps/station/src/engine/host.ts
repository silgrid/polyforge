import type { StationServices } from '../services.ts';
import type { cli } from '@polyforge/contract/host';
import type { Router } from '@polyforge/identity';
import type { EngineLaunch } from './launch.ts';

export const ENGINE_EXIT = Object.freeze({
  OK: 0,
  FAILURE: 1,
  USAGE: 2,
  /** A startup refusal only an operator can fix (EX_CONFIG). */
  NEEDS_OPERATOR: 78,
} as const);

/** The station's process-level inputs (never read from globals: tests pass a hermetic set). */
export interface EngineOptions {
  /** PF_DAEMON_SOCKET, POLYFORGE_DATA_DIR, PATH …; never expanded into a step's environment. */
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  /** What the relative --workflows-dir and --data-dir resolve against. */
  cwd: string;
  /** One stderr line, without the newline. */
  log(line: string): void;
  now?: () => Date;
  /** Read before starting any Cell; a persisted host operation keeps queued claims waiting for explicit resume. */
  hostPausedOnStart?: () => boolean;
  /** The harness facts of GET /status?harnesses=1, which omits `harnesses` without them. */
  harnesses?: ((cell: HarnessCell) => Promise<Record<string, cli.HarnessStatus>>) | null;
  /** The owner's Pi variables (设置 › Harness › 环境变量), read at each pi step's and pi task's start. */
  piEnv?: (() => Readonly<Record<string, string>>) | null;
}

/** Read anew at every GET /status?harnesses=1. */
export interface HarnessCell {
  /** '' = `pi` / `claude` on PATH; claudeBin is the reloaded value. */
  piBin: string;
  claudeBin: string;
  harnessRoot: string;
  /** '' for the default Cell. */
  profile: string;
}

export class EngineRefusal extends Error {
  override readonly name = 'EngineRefusal';
  readonly exitCode: number;
  constructor(message: string, exitCode: number = ENGINE_EXIT.NEEDS_OPERATOR, options?: ErrorOptions) {
    super(message, options);
    this.exitCode = exitCode;
  }
}

export interface EngineHost {
  readonly router: Router;
  readonly socket: string;
  readonly dataDir: string;
  /** Call once. The default Cell's failure rejects with EngineRefusal; a named Cell's only isolates that Cell. */
  start(): Promise<void>;
  /** Settles once the run ended: a shutdown, the default Cell stopping, a dead socket. */
  readonly done: Promise<number>;
  /** Stops every Cell, then the socket. Idempotent: later callers wait for the first. */
  shutdown(cause: string): Promise<void>;
}

/** Throws EngineRefusal. Nothing listens and no Cell runs before start(). */
export async function createEngine(launch: EngineLaunch, opts: EngineOptions, services?: StationServices): Promise<EngineHost> {
  const { assembleStation } = await import('./station.ts');
  if (services) return assembleStation(launch, opts, services);
  const { headless } = await import('../headless.ts');
  return assembleStation(launch, opts, headless(launch, opts));
}
