import { mkdir, readFile, readdir, rm, stat, unlink, utimes } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { writeAsync, PfError, errorText } from '@polyforge/kernel';
type Config = { harnessRoot?: string; operatorAgentDir?: string; operatorAgentDirExplicit?: boolean };
const isNotExist = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
export const StepAgentDirName = 'step-agent';


// Go: the minimal-set file names (owner ruling A2).
const stepAgentAuthFile = 'auth.json';
const stepAgentModelsFile = 'models.json';
/** The part of the runtime Config the step agent directory reads. */
export type StepAgentConfig = Pick<Config, 'harnessRoot' | 'operatorAgentDir' | 'operatorAgentDirExplicit'>;

/** Go: Config.StepAgentDir — <harness-root>/step-agent (never inside a capsule). */
export function stepAgentDir(cfg: Pick<Config, 'harnessRoot'>): string {
  return join(cfg.harnessRoot ?? '', StepAgentDirName);
}

/**
 * Go: ClaudeConfigDir — the Claude Code config dir of every claude process the station spawns: $HOME/.claude of the
 * station (HOME unset or empty: the account's home from the password database); "" when neither is known.
 */
export function claudeConfigDir(): string {
  let home = process.env.HOME ?? '';
  if (home === '') {
    try {
      home = userInfo().homedir;
    } catch {
      return '';
    }
    if (home === '') return '';
  }
  return join(home, '.claude');
}

/** Go: OperatorAgentDirDefault — the operator's own agent directory, $HOME/.pi/agent (".pi/agent" without HOME). */
export function operatorAgentDirDefault(): string {
  const home = process.env.HOME ?? '';
  return home === '' ? join('.pi', 'agent') : join(home, '.pi', 'agent');
}

/**
 * Go: StepAgentDirError — the loud refusal of the dedicated-directory sync (the spawn or the station start that hit
 * it is refused, never degraded). Message (no code): "runtime: the dedicated step agent directory <dir> could not be
 * synced from the operator agent dir — the spawn is refused rather than run degraded: <cause>".
 */
export class StepAgentDirError extends PfError {
  readonly dir: string;
  readonly err: unknown;

  constructor(dir: string, err: unknown) {
    super('', `runtime: the dedicated step agent directory ${dir} could not be synced from the operator agent dir — the spawn is refused rather than run degraded: ${errorText(err)}`, undefined, { cause: err });
    this.name = 'StepAgentDirError';
    this.dir = dir;
    this.err = err;
  }
}

export async function refreshStepAgentMinimalSet(src: string, dst: string): Promise<void> {
  try {
    await mkdir(dst, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new StepAgentDirError(dst, err);
  }
  // auth.json: the one mandatory member whenever the source can present it. Missing source file ⇒ no copy (the
  // caller warned); unreadable source file ⇒ the loud refusal.
  const srcAuth = join(src, stepAgentAuthFile);
  if (await sourcePresent(srcAuth, dst)) await copyStepAgentFile(srcAuth, join(dst, stepAgentAuthFile), 0o600);
  // models.json: only when the source has one (source mode kept); a stale destination copy is removed so "only if
  // present in the source" holds both ways.
  const srcModels = join(src, stepAgentModelsFile);
  const dstModels = join(dst, stepAgentModelsFile);
  if (await sourcePresent(srcModels, dst)) {
    await copyStepAgentFile(srcModels, dstModels, 0);
  } else {
    try {
      await unlink(dstModels);
    } catch (err) {
      if (!isNotExist(err)) throw new StepAgentDirError(dst, err);
    }
  }
}
// Go's `os.Stat(p)` triage in refreshStepAgentMinimalSet: present → true, not exist → false, any other failure → the
// loud refusal naming dst.
async function sourcePresent(p: string, dst: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch (err) {
    if (isNotExist(err)) return false;
    throw new StepAgentDirError(dst, err);
  }
}

/** Go: pruneStepAgentDir — removes everything under dst outside the minimal set (station start only). */
export async function pruneStepAgentDir(dst: string): Promise<void> {
  const keepTop = new Set([stepAgentAuthFile, stepAgentModelsFile]);
  try {
    for (const e of await readdir(dst)) {
      if (!keepTop.has(e)) await rm(join(dst, e), { recursive: true, force: true });
    }
  } catch (err) {
    throw new StepAgentDirError(dst, err);
  }
}

export async function copyStepAgentFile(src: string, dst: string, mode: number): Promise<void> {
  try {
    const ss = await stat(src, { bigint: true });
    if (mode === 0) mode = Number(ss.mode & 0o777n);
    const srcMs = ss.mtimeNs / 1_000_000n;
    const ds = await stat(dst, { bigint: true }).catch(() => null);
    if (ds !== null && ds.size === ss.size && ds.mtimeNs / 1_000_000n === srcMs) return; // unchanged since the last sync
    const raw = await readFile(src);
    await writeAsync(dst, raw, mode);
    const t = (Number(srcMs) + 0.5) / 1000;
    await utimes(dst, t, t);
  } catch (err) {
    throw new StepAgentDirError(dirname(dst), err);
  }
}
// Go: warnStepAgentDirNoCredentials — the implicit default source without auth.json (the harness adapter may hold
// credentials elsewhere).
function warnStepAgentDirNoCredentials(src: string): void {
  process.stderr.write(`runtime: the operator agent dir ${src} carries no auth.json — the dedicated step agent directory is synced without model service credentials (the harness adapter may hold them elsewhere)\n`);
}

/** Go: Config.SyncStepAgentDir — the station-start sync: refresh the allowlisted members, then prune. */
export async function syncStepAgentDir(cfg: StepAgentConfig): Promise<void> {
  await refreshStepAgentDir(cfg);
  await pruneStepAgentDir(stepAgentDir(cfg));
}

/**
 * Go: Config.refreshStepAgentDir — the per-spawn re-check (no prune): an explicit operator agent dir without a
 * readable auth.json refuses; the implicit default without one warns and carries on.
 */
export async function refreshStepAgentDir(cfg: StepAgentConfig): Promise<void> {
  const src = cfg.operatorAgentDir ?? '';
  try {
    await stat(join(src, stepAgentAuthFile));
  } catch (err) {
    if (!isNotExist(err)) throw new StepAgentDirError(stepAgentDir(cfg), err);
    if (cfg.operatorAgentDirExplicit === true) {
      throw new StepAgentDirError(stepAgentDir(cfg), new Error(`the configured operator agent dir ${src} carries no readable auth.json — a step agent without credentials is a dead end, never a silent degradation`));
    }
    warnStepAgentDirNoCredentials(src);
  }
  await refreshStepAgentMinimalSet(src, stepAgentDir(cfg));
}

/** The variable that points a step/task process's node at its compile cache (G7 plan a). */
export const EnvNodeCompileCache = 'NODE_COMPILE_CACHE';
/** The compile cache's fixed directory name under the data dir. */
export const NodeCompileCacheDirName = 'node-compile-cache';

/** <dataDir>/node-compile-cache: what a step or task process gets as NODE_COMPILE_CACHE (not a secret). */
export function nodeCompileCacheDir(dataDir: string): string {
  return join(dataDir, NodeCompileCacheDirName);
}
