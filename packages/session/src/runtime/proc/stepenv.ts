// stepEnv is the one place a step or task process's environment is built. The station's own environment passes the
// allow-list (env.ts); every PF_* and POLYFORGE_* name, and every entry whose value equals a configured secret, is
// dropped, so even a renamed variable cannot smuggle it; then the additions are appended. A PF_* or POLYFORGE_* name in
// them must be one the contract names, never a PF_* glob: the station's own environment carries PF_STATION_PASSWORD.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readdir, readlink, rename, rm, stat, symlink } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';

import { PfError, lookPath } from '@polyforge/kernel';
import { EnvScratchDir, EnvScratchRawDir } from '@polyforge/workspace';

import {
  EnvCapsule, EnvCell, EnvCellServer, EnvCellTargets, EnvCommitTrailer, EnvContainerEngine, EnvDeployEnv, EnvLaneDir,
  EnvPython, EnvRound, EnvSharedDir, EnvSpawn, EnvStep, EnvStepAccess, EnvToolWindow,
} from '../../spawn/index.ts';
import { EnvStepToken, EnvTaskToken } from '@polyforge/identity';
import { agyManagedEnv, daemonEnvAllowed, envNameRe } from './env.ts';

/**
 * Closed, never a glob, and documented in docs/reference/workflow-contract.md "The step interface". PF_STEP_ACCESS (a pi
 * step's compiled access), PF_COMMIT_TRAILER (the model's name) and PF_STATION_WORKSPACES (the workspace paths sub-agent
 * worktree isolation needs) hold no credential. POLYFORGE_CONFIG_DIR is the station's own: without it a step's
 * `pf step …` would read the account's ~/.config/polyforge/config.toml, which the host never reads.
 */
export const STEP_ENV_PF_NAMES: readonly string[] = Object.freeze([
  'PF_WI_ID', 'PF_DAEMON_ID', 'PF_DAEMON_SOCKET', EnvRound, EnvStep, EnvSpawn, EnvToolWindow,
  EnvCapsule, EnvLaneDir, EnvSharedDir, EnvPython,
  EnvCell, EnvCellServer, EnvDeployEnv, EnvCellTargets, EnvContainerEngine,
  'PF_TASK_ID', EnvScratchDir, EnvScratchRawDir,
  EnvStepToken, EnvTaskToken, EnvStepAccess, EnvCommitTrailer, 'POLYFORGE_CONFIG_DIR', 'PF_STATION_WORKSPACES',
  'PF_STEP_WORKSPACE_RULES',
]);

/** PF_PARAM_ and an upper-cased workflow param name (`^[a-z][a-z0-9_]{0,63}$`). */
export const envParamNameRe = /^PF_PARAM_[A-Z][A-Z0-9_]{0,63}$/;

export function isStepEnvPfName(name: string): boolean {
  return pfNames.has(name) || envParamNameRe.test(name);
}

const pfNames: ReadonlySet<string> = new Set(STEP_ENV_PF_NAMES);

/** Stripped from the base, admitted from the additions only by name. */
function isPolyforgeName(name: string): boolean {
  return name.startsWith('PF_') || name.startsWith('POLYFORGE_');
}

/**
 * The owner's Pi variables a pi step or task carries (设置 › Harness › 环境变量); a caller spreads them first, so what the
 * station sets itself wins. The allow-list's rule against credentials is for the station's own environment: these are the
 * operator's explicit choice for every Pi it starts, a secret included.
 */
export function ownerEnv(vars: Readonly<Record<string, string>> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(vars ?? {})) {
    if (envNameRe.test(name) && !isPolyforgeName(name) && typeof value === 'string') out[name] = value;
  }
  return out;
}

export interface StepEnvInput {
  base: Readonly<Record<string, string | undefined>>;
  /** They replace the base's copy. A PF_* / POLYFORGE_* name must pass isStepEnvPfName, else stepEnv throws. */
  additions: Readonly<Record<string, string>>;
  /** Configured secret values (the aihub api key, a push credential …); "" entries are ignored. */
  secrets: readonly string[];
}

export function stepEnv(input: StepEnvInput): Record<string, string> {
  const { base, additions } = input;
  for (const name of Object.keys(additions)) {
    if (isPolyforgeName(name) && !isStepEnvPfName(name)) {
      throw new PfError('', `stepEnv: ${name} is not a step environment name (workflow-contract.md "The step interface")`);
    }
  }
  const secrets = input.secrets.filter((s) => s !== '').map((s) => Buffer.from(s));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || !daemonEnvAllowed(name)) continue;
    // an inherited copy of a name the additions set never reaches the child (the step env's PATH
    // replaces the station's)
    if (isPolyforgeName(name) || Object.hasOwn(additions, name)) continue;
    if (!equalsASecret(value, secrets)) out[name] = value;
  }
  return Object.assign(out, additions);
}

/** The ordinary step environment plus the managed agy switches: no other inherited name, no AIHub credential. */
export function agyStepEnv(input: StepEnvInput): Record<string, string> {
  return stepEnv({ ...input, additions: { ...input.additions, ...agyManagedEnv } });
}

/** Compared in constant time per secret. */
function equalsASecret(value: string, secrets: readonly Buffer[]): boolean {
  const v = Buffer.from(value);
  let leak = false;
  for (const s of secrets) if (s.length === v.length && timingSafeEqual(s, v)) leak = true;
  return leak;
}

export interface HubTarget {
  profile: string;
  server: string;
  deployEnv: string;
}

/** Config.stepEnv answers it live. */
export interface StepEnv {
  /** "" = unset: a step keeps the PATH it inherits. */
  commandPath: string;
  /** The directory of the station's own pf executable, symlinks resolved ("" = unknown). */
  pfDir: string;
  python: string;
  hub: string;
  /** As configured. */
  hubServer: string;
  deployEnv: string;
  /** Every serving Cell, default first; null = none. */
  hubTargets: readonly HubTarget[] | null;
  /** "" = unstated: PF_CONTAINER_ENGINE stays unset. */
  containerEngine: string;
}

/** Empty values are included, but PF_CONTAINER_ENGINE only when stated. */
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

/** "" when commandPath is unset. `path`: the PATH harnessBin resolves on (the station's own). */
export async function stepPath(e: Pick<StepEnv, 'pfDir' | 'commandPath'>, harnessBin: string, path?: string): Promise<string> {
  if (e.commandPath === '') return '';
  return joinPath(e.pfDir, await harnessDir(harnessBin, path), e.commandPath);
}

/** Symlinks are kept; "" when `bin` does not resolve. */
export async function harnessDir(bin: string, path: string = process.env.PATH ?? ''): Promise<string> {
  if (bin === '') return '';
  const p = await lookPath(bin, path);
  return p === null ? '' : dirname(resolve(p));
}

/** Each entry once: the first kept, in order, empty ones dropped. */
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

/** The directory holding the steps' short TMPDIR links: fixed, never the station's own $TMPDIR, which may be long. */
export const StepTMPLinkRoot = '/tmp';

/**
 * The TMPDIR a step is given: a short link to stepTMPDir, /tmp/pf-<uid>/<12 hex of the capsule path>. A unix socket
 * path must fit sun_path (107 bytes); under a capsule's own path a test's socket does not. The files stay in the
 * capsule; the link is made by linkStepTMP before the step starts.
 */
export function stepTMPLink(capsuleDir: string, root = StepTMPLinkRoot): string {
  const id = createHash('sha256').update(capsuleDir).digest('hex').slice(0, 12);
  return join(root, `pf-${process.getuid?.() ?? 'u'}`, id);
}

/**
 * Points stepTMPLink(capsuleDir) at stepTMPDir(capsuleDir), which must exist, and drops the links whose capsule is
 * gone. Answers false when no link is safe to use — the root is not this user's own 0700 directory (it sits in the
 * shared /tmp), or a write failed; the step then gets stepTMPDir itself.
 */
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

/**
 * A step's commit signature line (EnvCommitTrailer): the candidate's model without its provider (a generated
 * provider name says nothing to a reader), "default model" when none is pinned.
 */
export function commitTrailer(model: string, harness: string): string {
  const name = model.slice(model.lastIndexOf('/') + 1) || 'default model';
  return `Co-Authored-By: ${name} via ${harness || 'pi'} <noreply@polyforge.invalid>`;
}
