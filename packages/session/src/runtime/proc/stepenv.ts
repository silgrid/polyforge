// stepenv.ts — the environment of every step and task process: the daemon-owned
// step env and the sanitize point
// (envSanitizer.childEnv), joined with supervisor/env.go's allow-list (env.ts).
//
// stepEnv is the ONE place a step or task process's environment is built, in this order:
//   1. the station's own environment passes the allow-list (env.ts daemonEnvAllowed) — in Go the
//      daemon's environment was already that list (`pf daemon ensure`/`pf supervise`); the station
//      is started with more (PF_STATION_PASSWORD, the launcher's own variables), so the list moves
//      here;
//   2. every PF_* and POLYFORGE_* name is stripped, and any entry whose VALUE equals a configured
//      secret, so even a renamed variable cannot smuggle it; a name the additions set is dropped too
//      (the additions' value replaces it);
//   3. the additions are appended. A PF_* or POLYFORGE_* name in them must be one the contract
//      names (STEP_ENV_PF_NAMES), a PF_PARAM_<NAME>, or a dispatch token — never a PF_* glob: the
//      station's own environment carries PF_STATION_PASSWORD (A1 H3). Any other name (PATH, TMPDIR,
//      the harness's own switches) is the spawner's to set.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readdir, readlink, rename, rm, stat, symlink } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';

import { PfError, lookPath } from '@polyforge/kernel';
import { EnvScratchDir, EnvScratchRawDir } from '@polyforge/workspace';

import {
  EnvCapsule, EnvCell, EnvCellServer, EnvCellTargets, EnvCommitTrailer, EnvContainerEngine, EnvDeployEnv, EnvLaneDir, EnvParamPrefix,
  EnvPython, EnvRound, EnvSharedDir, EnvSpawn, EnvStep, EnvStepAccess, EnvToolWindow, envParamName,
} from '../../spawn/index.ts';
import { EnvStepToken, EnvTaskToken } from '@polyforge/identity';
import { agyManagedEnv, daemonEnvAllowed, envNameRe } from './env.ts';

/**
 * The PF_* names a step or task process may carry — closed, never a glob:
 * - docs/reference/workflow-contract.md "The step interface" → Environment and "Scripts":
 *   PF_WI_ID … PF_CONTAINER_ENGINE (PF_PARAM_<NAME> is EnvParamPrefix + the upper-cased name);
 * - the task agent's identity PF_TASK_ID (docs/reference/uds-routes.md:8, task/dispatch.go taskEnv) and its scratch
 *   pair PF_SCRATCH_DIR / PF_SCRATCH_RAW_DIR (task/dispatch.go taskEnv);
 * - the dispatch tokens PF_STEP_TOKEN / PF_TASK_TOKEN (plan-arch §3, TS-SPLIT F4);
 * - a pi step's compiled access PF_STEP_ACCESS (workflow-contract.md "Environment"): the step
 *   guard's input, not a credential.
 * - a step's commit signature line PF_COMMIT_TRAILER (workflow-contract.md "Environment"): the model's name, not a
 *   credential.
 * - the registered workspace paths PF_STATION_WORKSPACES (JSON array): sub-agent worktree isolation needs them, and
 *   they name no credential.
 * - the station's own POLYFORGE_CONFIG_DIR: a step's `pf step …` loads the configuration (kernel run.ts) and the
 *   caller identity falls back to config.hub[profile].user_id, so the dispatch hands the station's value over — without
 *   it a step's pf would read the account's ~/.config/polyforge/config.toml, which the host never reads.
 * The names K0's spawn and token modules declare are taken from there.
 */
export const STEP_ENV_PF_NAMES: readonly string[] = Object.freeze([
  'PF_WI_ID', 'PF_DAEMON_ID', 'PF_DAEMON_SOCKET', EnvRound, EnvStep, EnvSpawn, EnvToolWindow,
  EnvCapsule, EnvLaneDir, EnvSharedDir, EnvPython,
  EnvCell, EnvCellServer, EnvDeployEnv, EnvCellTargets, EnvContainerEngine,
  'PF_TASK_ID', EnvScratchDir, EnvScratchRawDir,
  EnvStepToken, EnvTaskToken, EnvStepAccess, EnvCommitTrailer, 'POLYFORGE_CONFIG_DIR', 'PF_STATION_WORKSPACES',
  'PF_STEP_WORKSPACE_RULES',
]);

/** A step param's variable prefix (common/spawn EnvParamPrefix, K0's): PF_PARAM_ + the name upper-cased. */
export { EnvParamPrefix };

/**
 * The shape of a step param's variable: EnvParamPrefix + an upper-cased workflow.ParamName
 * (registry.go:147 `^[a-z][a-z0-9_]{0,63}$`).
 */
export const envParamNameRe = /^PF_PARAM_[A-Z][A-Z0-9_]{0,63}$/;

/** Whether an addition may carry the PF_* or POLYFORGE_* name: STEP_ENV_PF_NAMES or a PF_PARAM_<NAME>. */
export function isStepEnvPfName(name: string): boolean {
  return pfNames.has(name) || envParamNameRe.test(name);
}

const pfNames: ReadonlySet<string> = new Set(STEP_ENV_PF_NAMES);

/** The families the sanitize point strips from the base and admits from the additions only by name. */
function isPolyforgeName(name: string): boolean {
  return name.startsWith('PF_') || name.startsWith('POLYFORGE_');
}

/**
 * The owner's Pi variables a pi step or task carries (设置 › Harness › 环境变量, the station's piEnv):
 * each shell-safe name that is not polyforge's own (PF_*, POLYFORGE_*), as additions under the ones the station sets
 * itself — a caller spreads them first. The allow-list's rule against credentials is the station's own environment's;
 * these are the operator's explicit choice for every Pi it starts, a secret included.
 */
export function ownerEnv(vars: Readonly<Record<string, string>> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(vars ?? {})) {
    if (envNameRe.test(name) && !isPolyforgeName(name) && typeof value === 'string') out[name] = value;
  }
  return out;
}

/** The input of stepEnv. */
export interface StepEnvInput {
  /** The station's own environment (process.env's shape); an undefined value is an unset name. */
  base: Readonly<Record<string, string | undefined>>;
  /**
   * What the spawner sets, appended in insertion order after the filtered base; a name here replaces
   * the base's copy. A PF_* / POLYFORGE_* name must pass isStepEnvPfName, else stepEnv throws a PfError (no
   * code: a programming error).
   */
  additions: Readonly<Record<string, string>>;
  /** Configured secret values (the aihub api key, a push credential …); "" entries are ignored. */
  secrets: readonly string[];
}

/** The step or task process's environment (see the file comment for the three stages). */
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

/**
 * The environment of a managed Antigravity step or task: the ordinary sanitized step environment plus the two
 * managed agy switches appended last. It adds no inherited names and no AIHub credential; the step still holds
 * only its dispatch's Station capability.
 */
export function agyStepEnv(input: StepEnvInput): Record<string, string> {
  return stepEnv({ ...input, additions: { ...input.additions, ...agyManagedEnv } });
}

/** Whether value equals one of the secrets, compared in constant time per secret (crypto/subtle in Go). */
function equalsASecret(value: string, secrets: readonly Buffer[]): boolean {
  const v = Buffer.from(value);
  let leak = false;
  for (const s of secrets) if (s.length === v.length && timingSafeEqual(s, v)) leak = true;
  return leak;
}

// ---------------------------------------------------------------------------
// The daemon-owned step env (stepenv.go:164-343)

/** One serving Cell's target facts (stepenv.go:170 CellTarget). */
export interface HubTarget {
  profile: string;
  server: string;
  deployEnv: string;
}

/** The daemon-owned step environment (stepenv.go:177 StepEnv); Config.stepEnv answers it live. */
export interface StepEnv {
  /** The live [daemon] command_path ("" = unset: a step keeps the PATH it inherits). */
  commandPath: string;
  /** The directory of the station's own pf executable, symlinks resolved ("" = unknown). */
  pfDir: string;
  /** The interpreter a step's scripts run under (PF_PYTHON). */
  python: string;
  /** The Cell the step's work item belongs to (PF_CELL). */
  hub: string;
  /** That Cell's AIHub base URL as configured (PF_CELL_SERVER). */
  hubServer: string;
  /** That Cell's deploy configuration file (PF_DEPLOY_ENV). */
  deployEnv: string;
  /** Every serving Cell's target facts, default first (PF_CELL_TARGETS); null = none. */
  hubTargets: readonly HubTarget[] | null;
  /** The resolved [daemon] container_engine ("" = unstated: PF_CONTAINER_ENGINE stays unset). */
  containerEngine: string;
}

/**
 * The harness-neutral entries of the step env (stepenv.go:236 Vars): PF_PYTHON, PF_CELL,
 * PF_CELL_SERVER, PF_DEPLOY_ENV, PF_CELL_TARGETS (empty values included), then PF_CONTAINER_ENGINE
 * only when stated.
 */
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

/**
 * The PATH a step process of the harness binary harnessBin starts with (stepenv.go:261 StepPath):
 * "" when commandPath is unset, else pfDir, the harness binary's directory (harnessDir) and
 * commandPath, each entry once. `path` is the PATH harnessBin resolves on (the station's own).
 */
export async function stepPath(e: Pick<StepEnv, 'pfDir' | 'commandPath'>, harnessBin: string, path?: string): Promise<string> {
  if (e.commandPath === '') return '';
  return joinPath(e.pfDir, await harnessDir(harnessBin, path), e.commandPath);
}

/**
 * The directory of the harness binary bin as the station starts it (stepenv.go:271 HarnessDir):
 * resolved on `path` like Go's exec.LookPath, symlinks kept, made absolute; "" when it does not
 * resolve. `path` defaults to process.env.PATH.
 */
export async function harnessDir(bin: string, path: string = process.env.PATH ?? ''): Promise<string> {
  if (bin === '') return '';
  const p = await lookPath(bin, path);
  return p === null ? '' : dirname(resolve(p));
}

/** PATH values joined into one, each entry once (first kept, order kept, empty dropped) — stepenv.go:287. */
export function joinPath(...paths: string[]): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (p === '') continue; // filepath.SplitList("") is empty
    for (const dir of p.split(delimiter)) {
      if (dir === '' || seen.has(dir)) continue;
      seen.add(dir);
      out.push(dir);
    }
  }
  return out.join(delimiter);
}

/** Where a step's temporary files live: <capsule>/artifacts/downloads/tmp. */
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

/** The part of the runtime Config stepEnvAdditions and stepToolWindowMs read (D1a core.ts Config). */
export interface StepEnvConfig {
  stepEnv?: (() => StepEnv) | null;
  toolWindowMs?: number;
}

/** The part of one derivation's SpawnParams stepEnvAdditions and stepToolWindowMs read. */
export interface StepEnvParams {
  capsuleDir?: string;
  laneDir?: string;
  round?: number;
  stepID?: string;
  spawnN?: number;
  params?: Readonly<Record<string, string>> | null;
  toolWindowMs?: number;
  /** the candidate the dispatch runs ("" = the harness's default model) and its harness, for PF_COMMIT_TRAILER */
  model?: string;
  harness?: string;
}

/**
 * The step-environment entries of one derivation (stepenv.go:317 stepEnvAdditions): the station's
 * step env when cfg binds a source (with its PATH composed for harnessBin), TMPDIR and PF_CAPSULE,
 * PF_LANE_DIR and PF_SHARED_DIR, PF_ROUND (round > 0), PF_STEP and PF_SPAWN (a named step with
 * spawnN > 0) and PF_PARAM_<NAME> per param in name order. `path` as in stepPath.
 */
export async function stepEnvAdditions(
  cfg: StepEnvConfig, p: StepEnvParams, harnessBin: string, path?: string,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (cfg.stepEnv) {
    const e = cfg.stepEnv();
    Object.assign(out, stepEnvVars(e));
    const composed = await stepPath(e, harnessBin, path);
    if (composed !== '') out.PATH = composed;
  }
  if (p.capsuleDir) {
    out.TMPDIR = stepTMPLink(p.capsuleDir);
    out[EnvCapsule] = p.capsuleDir;
  }
  if (p.laneDir) {
    out[EnvLaneDir] = p.laneDir;
    out[EnvSharedDir] = join(dirname(p.laneDir), '_shared');
  }
  if ((p.round ?? 0) > 0) out[EnvRound] = String(p.round);
  if (p.stepID && (p.spawnN ?? 0) > 0) {
    out[EnvStep] = p.stepID;
    out[EnvSpawn] = String(p.spawnN);
    out[EnvCommitTrailer] = commitTrailer(p.model ?? '', p.harness ?? '');
  }
  const params = p.params ?? {};
  for (const name of Object.keys(params).sort(byteOrder)) out[envParamName(name)] = params[name]!;
  return out;
}

/**
 * A step's commit signature line (EnvCommitTrailer): the candidate's model without its provider (a generated
 * provider name says nothing to a reader), "default model" when none is pinned.
 */
export function commitTrailer(model: string, harness: string): string {
  const name = model.slice(model.lastIndexOf('/') + 1) || 'default model';
  return `Co-Authored-By: ${name} via ${harness || 'pi'} <noreply@polyforge.invalid>`;
}

/** Go's slices.Sorted over string keys: byte-wise (the param names are ASCII). */
function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The tool window a derivation runs under (stepenv.go:349 stepToolWindow): the step's own when declared, else the global. */
export function stepToolWindowMs(cfg: StepEnvConfig, p: StepEnvParams): number {
  return (p.toolWindowMs ?? 0) > 0 ? p.toolWindowMs! : (cfg.toolWindowMs ?? 0);
}
