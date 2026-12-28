import type { StationServices } from '../services.ts';
import type { cli } from '@polyforge/contract/host';
import type { Router } from '@polyforge/identity';
import type { EngineLaunch } from './launch.ts';

export const ENGINE_EXIT = Object.freeze({
  OK: 0,
  FAILURE: 1,
  USAGE: 2,
  NEEDS_OPERATOR: 78,
} as const);

export interface EngineOptions {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  cwd: string;
  log(line: string): void;
  now?: () => Date;
  hostPausedOnStart?: () => boolean;
  harnesses?: ((cell: HarnessCell) => Promise<Record<string, cli.HarnessStatus>>) | null;
  piEnv?: (() => Readonly<Record<string, string>>) | null;
}

export interface HarnessCell {
  piBin: string;
  claudeBin: string;
  harnessRoot: string;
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
  start(): Promise<void>;
  readonly done: Promise<number>;
  shutdown(cause: string): Promise<void>;
}

export async function createEngine(launch: EngineLaunch, opts: EngineOptions, services: StationServices): Promise<EngineHost> {
  const { assembleStation } = await import('./station.ts');
  return assembleStation(launch, opts, services);
}
