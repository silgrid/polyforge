import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readlink, rename, rm, stat, symlink } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';

import { PfError, lookPath } from '@polyforge/kernel';
import { EnvScratchDir, EnvScratchRawDir } from '@polyforge/workspace';

import {
  EnvCapsule, EnvCell, EnvCellServer, EnvCellTargets, EnvCommitTrailer, EnvContainerEngine, EnvDeployEnv, EnvLaneDir,
  EnvPython, EnvRound, EnvSharedDir, EnvSpawn, EnvStep, EnvStepAccess, EnvToolWindow,
} from '../spawn/step-env-names.ts';
import { EnvStepToken, EnvTaskToken } from '@polyforge/identity';
import { agyManagedEnv } from '@polyforge/contract';
import { daemonEnvAllowed, envNameRe } from './env.ts';

/** Closed, never a PF_* glob: the station's own environment carries PF_STATION_PASSWORD. */
export const STEP_ENV_PF_NAMES: readonly string[] = Object.freeze([
  'PF_WI_ID', 'PF_DAEMON_ID', 'PF_DAEMON_SOCKET', EnvRound, EnvStep, EnvSpawn, EnvToolWindow,
  EnvCapsule, EnvLaneDir, EnvSharedDir, EnvPython,
  EnvCell, EnvCellServer, EnvDeployEnv, EnvCellTargets, EnvContainerEngine,
  'PF_TASK_ID', EnvScratchDir, EnvScratchRawDir,
  EnvStepToken, EnvTaskToken, EnvStepAccess, EnvCommitTrailer, 'POLYFORGE_CONFIG_DIR', 'PF_STATION_WORKSPACES',
  'PF_STEP_WORKSPACE_RULES',
]);

export const envParamNameRe = /^PF_PARAM_[A-Z][A-Z0-9_]{0,63}$/;

export function isStepEnvPfName(name: string): boolean {
  return pfNames.has(name) || envParamNameRe.test(name);
}

const pfNames: ReadonlySet<string> = new Set(STEP_ENV_PF_NAMES);

function isPolyforgeName(name: string): boolean {
  return name.startsWith('PF_') || name.startsWith('POLYFORGE_');
}

export function ownerEnv(vars: Readonly<Record<string, string>> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(vars ?? {})) {
    if (envNameRe.test(name) && !isPolyforgeName(name) && typeof value === 'string') out[name] = value;
  }
  return out;
}

export interface StepEnvInput {
  base: Readonly<Record<string, string | undefined>>;
  additions: Readonly<Record<string, string>>;
  secrets: readonly string[];
}

export function stepEnv(input: StepEnvInput): Record<string, string> {
  const { base, additions } = input;
  for (const name of Object.keys(additions)) {
    if (isPolyforgeName(name) && !isStepEnvPfName(name)) {
      throw new PfError('', `stepEnv: ${name} is not a step environment name (workflow-contract.md "The step interface")`);
    }
  }
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || !daemonEnvAllowed(name)) continue;
    if (isPolyforgeName(name) || Object.hasOwn(additions, name)) continue;
    if (value === '' || !input.secrets.includes(value)) out[name] = value;
  }
  return Object.assign(out, additions);
}

export function agyStepEnv(input: StepEnvInput): Record<string, string> {
  return stepEnv({ ...input, additions: { ...input.additions, ...agyManagedEnv } });
}

export interface HubTarget {
  profile: string;
  server: string;
  deployEnv: string;
}

export interface StepEnv {
  commandPath: string;
  pfDir: string;
  python: string;
  hub: string;
  hubServer: string;
  deployEnv: string;
  hubTargets: readonly HubTarget[] | null;
  containerEngine: string;
}

export function stepEnvVars(e: StepEnv): Record<string, string> {
  const lines = (e.hubTargets ?? []).map((t) => `${t.profile}\t${t.server}\t${t.deployEnv}`);
  const vars: Record<string, string> = {
    [EnvPython]: e.python,
    [EnvCell]: e.hub,
    [EnvCellServer]: e.hubServer,
    [EnvDeployEnv]: e.deployEnv,
    [EnvCellTargets]: lines.join('\n'),
  };
  if (e.containerEngine !== '') vars[EnvContainerEngine] = e.containerEngine;
  return vars;
}

export async function stepPath(e: Pick<StepEnv, 'pfDir' | 'commandPath'>, harnessBin: string, path?: string): Promise<string> {
  if (e.commandPath === '') return '';
  return joinPath(e.pfDir, await harnessDir(harnessBin, path), e.commandPath);
}

export async function harnessDir(bin: string, path: string = process.env.PATH ?? ''): Promise<string> {
  if (bin === '') return '';
  const p = await lookPath(bin, path);
  return p === null ? '' : dirname(resolve(p));
}

export function joinPath(...paths: string[]): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (p === '') continue;
    for (const dir of p.split(delimiter)) {
      if (dir === '' || seen.has(dir)) continue;
      seen.add(dir);
      out.push(dir);
    }
  }
  return out.join(delimiter);
}

export function stepTMPDir(capsuleDir: string): string {
  return join(capsuleDir, 'artifacts', 'downloads', 'tmp');
}

export const StepTMPLinkRoot = '/tmp';

/** A unix socket path must fit sun_path (107 bytes); under a capsule's own path a test's socket does not. */
export function stepTMPLink(capsuleDir: string, root = StepTMPLinkRoot): string {
  const id = createHash('sha256').update(capsuleDir).digest('hex').slice(0, 12);
  return join(root, `pf-${process.getuid?.() ?? 'u'}`, id);
}

/** The root sits in the shared /tmp: only this user's own 0700 directory is safe. */
export async function linkStepTMP(capsuleDir: string, linkRoot = StepTMPLinkRoot): Promise<boolean> {
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  const link = stepTMPLink(capsuleDir, linkRoot);
  const root = dirname(link);
  const target = stepTMPDir(capsuleDir);
  try {
    await mkdir(root, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
    const st = await lstat(root);
    if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) return false;
    if (await readlink(link).catch(() => '') !== target) {
      const tmp = `${link}.${randomBytes(4).toString('hex')}`;
      await symlink(target, tmp);
      await rename(tmp, link).catch(async (err: unknown) => {
        await rm(tmp, { force: true });
        throw err;
      });
    }
    for (const name of await readdir(root)) {
      const p = join(root, name);
      if (p !== link && (await stat(p).then(() => false, () => true))) await rm(p, { force: true });
    }
    return true;
  } catch {
    return false;
  }
}

export function commitTrailer(model: string, harness: string): string {
  const name = model.slice(model.lastIndexOf('/') + 1) || 'default model';
  return `Co-Authored-By: ${name} via ${harness || 'pi'} <noreply@polyforge.invalid>`;
}
