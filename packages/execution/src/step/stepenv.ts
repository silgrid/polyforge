// Station only. In-process commands and steps share the live host PATH, never the caller's shell.
import { dirname, resolve } from 'node:path';
import { defaultConfigPath, DefaultProfile, deployEnvFileName } from '@polyforge/settings';
import { stepEnv, stepPath, type HubTarget, type StepEnv } from '@polyforge/session/service';

export interface HubEnvSource {
  /** Live host.command_path; empty inherits the engine's PATH. */
  commandPath(): string;
  /** the directory of the station's own pf ("" = unknown) */
  pfDir: string;
  /** this Cell's name (Go d.profile(); "" = the default Cell) */
  profile: string;
  /** this Cell's AIHub server as configured (PF_CELL_SERVER) */
  server: string;
  /** Shared by all hubs. */
  configPath: string;
  /** the all-Cells target facts, read live (null = no source: none) */
  hubTargets: (() => readonly HubTarget[] | null) | null;
  /** the resolved container backend, read once at the start ("" = unstated) */
  containerEngine: string;
  /** the Cell's AIHub key (a secret the station's command environment never carries) */
  apiKey(): string;
  /** the environment the station hands its engine (HostServices.env): with command_path unset, its PATH is the PATH */
  env: Readonly<Record<string, string | undefined>>;
}

/** Go Daemon.stepEnv: the Cell-owned step environment (runtime Config.stepEnv binds it). */
export function hubStepEnv(src: HubEnvSource): StepEnv {
  return {
    commandPath: src.commandPath(),
    pfDir: src.pfDir,
    python: '',
    hub: src.profile === '' ? DefaultProfile : src.profile,
    hubServer: src.server,
    deployEnv: deployEnvPath(src),
    hubTargets: src.hubTargets === null ? null : src.hubTargets(),
    containerEngine: src.containerEngine,
  };
}

export function deployEnvPath(src: Pick<HubEnvSource, 'configPath' | 'profile'>): string {
  return resolve(dirname(src.configPath || defaultConfigPath()), deployEnvFileName(src.profile));
}

/** Go Daemon.stepPathNow: the PATH a step process starts with, before its harness binary's directory. */
export async function stepPathNow(src: HubEnvSource): Promise<string> {
  const p = await stepPath(hubStepEnv(src), '');
  return p !== '' ? p : (src.env.PATH ?? '');
}

/** Go Daemon.commandPathNow: the PATH the station's in-process commands run under. */
export function commandPathNow(src: Pick<HubEnvSource, 'commandPath' | 'env'>): string {
  const p = src.commandPath();
  return p === '' ? (src.env.PATH ?? '') : p;
}

/**
 * Go Daemon.commandEnv: the environment the station's in-process commands start from — the engine's environment
 * sanitized as a step's (no PF_*, no secret value) with PATH set to the effective command PATH.
 */
export function commandEnv(src: Pick<HubEnvSource, 'commandPath' | 'apiKey' | 'env'>): Record<string, string> {
  const env = stepEnv({ base: src.env, additions: {}, secrets: [src.apiKey()] });
  const p = commandPathNow(src);
  if (p === '') return env;
  delete env.PATH;
  env.PATH = p;
  return env;
}
