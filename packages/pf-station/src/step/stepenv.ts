// stepenv.ts — the step environment a Cell owns and the command PATH it shares with the station's own in-process
// commands (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/stepenv.go). With [daemon] command_path set,
// every step process starts with that PATH behind the directories of the station's own pf and of the step's
// harness binary (D1b stepPath), and the git and gh the station runs in-process run under the key's value; unset,
// both run under the PATH of the environment the station hands its engine (`env`: the workstation service puts
// ~/.local/bin first on it), never this process's own. All facts are read live at every derivation, so a reload
// moves them.
//
// Reachability: station code only — no route serves it and no step agent reaches it (GET /status reports the step
// PATH, step_path, through stepPathNow).

import { dirname, join, resolve } from 'node:path';
import * as config from '@polyforge/pf-core/config';
import { stepEnv, stepPath, type CellTarget, type StepEnv } from '../../../session/src/runtime/proc/index.ts';

/** What a Cell's step environment is derived from (Go: the *Daemon fields stepEnv reads). */
export interface CellEnvSource {
  /** the live [daemon] command_path ("" = unset; a reload moves it) */
  commandPath(): string;
  /** the directory of the station's own pf ("" = unknown) */
  pfDir: string;
  /** the Python interpreter resolved at the station's start (PF_PYTHON) */
  python: string;
  /** this Cell's name (Go d.profile(); "" = the default Cell) */
  profile: string;
  /** this Cell's AIHub server as configured (PF_CELL_SERVER) */
  server: string;
  /** the Cell file named by --config ("" = the documented default) */
  configPath: string;
  /** the all-Cells target facts, read live (null = no source: none) */
  cellTargets: (() => readonly CellTarget[] | null) | null;
  /** the resolved container backend, read once at the start ("" = unstated) */
  containerEngine: string;
  /** the Cell's AIHub key (a secret the station's command environment never carries) */
  apiKey(): string;
  /** the environment the station hands its engine (HostServices.env): with command_path unset, its PATH is the PATH */
  env: Readonly<Record<string, string | undefined>>;
}

/** Go Daemon.stepEnv: the Cell-owned step environment (runtime Config.stepEnv binds it). */
export function cellStepEnv(src: CellEnvSource): StepEnv {
  return {
    commandPath: src.commandPath(),
    pfDir: src.pfDir,
    python: src.python,
    cell: src.profile === '' ? config.DefaultProfile : src.profile,
    cellServer: src.server,
    deployEnv: deployEnvPath(src),
    cellTargets: src.cellTargets === null ? null : src.cellTargets(),
    containerEngine: src.containerEngine,
  };
}

/** Go Daemon.configFile: the Cell file the station loaded — --config when stated, else the documented default. */
export function configFile(src: Pick<CellEnvSource, 'configPath'>): string {
  return src.configPath !== '' ? src.configPath : config.defaultConfigPath();
}

/**
 * Go Daemon.deployEnvPath: the deploy configuration file this Cell's deploys read — deploy.env (default Cell) or
 * deploy-<profile>.env beside the Cell file the station loaded, made absolute.
 */
export function deployEnvPath(src: Pick<CellEnvSource, 'configPath' | 'profile'>): string {
  return resolve(join(dirname(configFile(src)), config.deployEnvFileName(src.profile)));
}

/** Go Daemon.stepPathNow: the PATH a step process starts with, before its harness binary's directory. */
export async function stepPathNow(src: CellEnvSource): Promise<string> {
  const p = await stepPath(cellStepEnv(src), '');
  return p !== '' ? p : (src.env.PATH ?? '');
}

/** Go Daemon.commandPathNow: the PATH the station's in-process commands run under. */
export function commandPathNow(src: Pick<CellEnvSource, 'commandPath' | 'env'>): string {
  const p = src.commandPath();
  return p === '' ? (src.env.PATH ?? '') : p;
}

/**
 * Go Daemon.commandEnv: the environment the station's in-process commands start from — the engine's environment
 * sanitized as a step's (no PF_*, no secret value) with PATH set to the effective command PATH.
 */
export function commandEnv(src: Pick<CellEnvSource, 'commandPath' | 'apiKey' | 'env'>): Record<string, string> {
  const env = stepEnv({ base: src.env, additions: {}, secrets: [src.apiKey()] });
  const p = commandPathNow(src);
  if (p === '') return env;
  delete env.PATH;
  env.PATH = p;
  return env;
}
