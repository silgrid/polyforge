// stepagentdir.ts — Go: internal/polyforge/runtime/stepagentdir.go (polyforge#286 dev.29 D1c, TS-SPLIT F22): the
// dedicated step agent directory (addendum 2 / owner ruling A) and the harness-root map. A pi step runs with
// PI_CODING_AGENT_DIR = <harness-root>/step-agent, a MINIMAL snapshot the station owns (frozen format):
//
//   auth.json            COPY of the operator agent dir's (0600)
//   models.json          COPY (source mode kept), only when the source has one
//   agents/              station-owned embed (agents/worker.md)
//   extensions/subagent/ station-owned embed (the subagent tool)
//   extensions/guard/    station-owned embed (the step guard: index.ts, rules.ts)
//
// and nothing else: no settings.json, no other extension. The allowlisted members are refreshed before every spawn;
// everything else is pruned only at station start (syncStepAgentDir). Sessions live in the sibling
// <harness-root>/step-agent-sessions. A claude step has no dir under the root: it runs on the operator's
// $HOME/.claude (claudeConfigDir).
//
// The embedded resources are compiled into the station (./stepagentassets.ts, a byte-for-byte twin of Go's
// stepagentassets embed set). Not ported: mirrorStepAgentTree / copyStepAgentTree (no caller — deadcode-pf.txt
// :37-38), SummarizeCwdDir (summarize only, cut-list D4), Config.FillDefaults (= runtime/core fill, D1d).
//
// Added (no Go counterpart, G7 plan a): NODE_COMPILE_CACHE for every step/task process — a fixed cache dir under the
// data dir, so the step's own `pf` calls start warm.

import type { Dirent } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, unlink, utimes } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { PfError } from '@polyforge/pf-core/errors';
import type { Config } from '../state/index.ts';
import { PiDispatchError, PiReasonResources } from './picompat.ts';
import { stepAgentAssets } from './stepagentassets.ts';

/** Go: the dedicated directories' names under the harness root. */
export const StepAgentDirName = 'step-agent';
export const StepAgentSessionsDirName = 'step-agent-sessions';

// Go: the minimal-set file names (owner ruling A2).
const stepAgentAuthFile = 'auth.json';
const stepAgentModelsFile = 'models.json';
const stepAgentAgentsDir = 'agents';
const stepAgentExtDir = 'extensions';

// Go: stepAgentExtensions — the extension allowlist: exactly these directories under extensions/, each a
// station-owned embed (the subagent tool, the step guard).
const stepAgentExtensions: readonly string[] = ['subagent', 'guard'];

/** The part of the runtime Config the step agent directory reads. */
export type StepAgentConfig = Pick<Config, 'harnessRoot' | 'operatorAgentDir' | 'operatorAgentDirExplicit'>;

/** Go: Config.StepAgentDir — <harness-root>/step-agent (never inside a capsule). */
export function stepAgentDir(cfg: Pick<Config, 'harnessRoot'>): string {
  return join(cfg.harnessRoot ?? '', StepAgentDirName);
}

/** Go: Config.StepAgentSessionsDir — <harness-root>/step-agent-sessions (the pi steps' session store). */
export function stepAgentSessionsDir(cfg: Pick<Config, 'harnessRoot'>): string {
  return join(cfg.harnessRoot ?? '', StepAgentSessionsDirName);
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

/** Go's os.IsNotExist. */
function isNotExist(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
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
    super('', `runtime: the dedicated step agent directory ${dir} could not be synced from the operator agent dir — the spawn is refused rather than run degraded: ${errText(err)}`, undefined, { cause: err });
    this.name = 'StepAgentDirError';
    this.dir = dir;
    this.err = err;
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Go: refreshStepAgentMinimalSet — refreshes the allowlisted members of dst from src (auth.json 0600 when the source
 * has one; models.json mirrored both ways; agents/ and the two extensions from the embed). Never touches anything
 * else.
 */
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
  // agents and the allowlisted extensions are station-owned embedded assets; operator content is never used for
  // either resource family.
  await installEmbeddedTree(stepAgentAgentsDir, join(dst, stepAgentAgentsDir));
  for (const ext of stepAgentExtensions) {
    await installEmbeddedTree(stepAgentExtDir + '/' + ext, join(dst, stepAgentExtDir, ext));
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
  const keepTop = new Set([stepAgentAuthFile, stepAgentModelsFile, stepAgentAgentsDir, stepAgentExtDir]);
  try {
    for (const e of await readdir(dst)) {
      if (!keepTop.has(e)) await rm(join(dst, e), { recursive: true, force: true });
    }
  } catch (err) {
    throw new StepAgentDirError(dst, err);
  }
  const extDir = join(dst, stepAgentExtDir);
  let exts: Dirent[];
  try {
    exts = await readdir(extDir, { withFileTypes: true });
  } catch (err) {
    if (isNotExist(err)) return;
    throw new StepAgentDirError(dst, err);
  }
  try {
    let keep = false;
    for (const e of exts) {
      if (stepAgentExtensions.includes(e.name) && e.isDirectory()) {
        keep = true;
        continue;
      }
      await rm(join(extDir, e.name), { recursive: true, force: true });
    }
    if (!keep) await rm(extDir, { recursive: true, force: true });
  } catch (err) {
    throw new StepAgentDirError(dst, err);
  }
}

/**
 * Go: installEmbeddedTree — installs the embedded tree under source ("agents", "extensions/subagent", …) into dst,
 * atomically per file (0644), skipping a file whose bytes already match.
 */
export async function installEmbeddedTree(source: string, dst: string): Promise<void> {
  try {
    await mkdir(dst, { recursive: true, mode: 0o755 });
    const prefix = source + '/';
    let found = false;
    for (const [path, content] of stepAgentAssets) {
      if (!path.startsWith(prefix)) continue;
      found = true;
      const target = join(dst, path.slice(prefix.length));
      await mkdir(dirname(target), { recursive: true, mode: 0o755 });
      const data = Buffer.from(content, 'utf8');
      const old = await readFile(target).catch(() => null);
      if (old !== null && old.equals(data)) continue;
      await writeAsync(target, data, 0o644);
    }
    // Go's fs.WalkDir over a source the embed lacks: "open <source>: file does not exist"
    if (!found) throw Object.assign(new Error(`open ${source}: file does not exist`), { code: 'ENOENT' });
  } catch (err) {
    throw new StepAgentDirError(dst, err);
  }
}

/**
 * Go: copyStepAgentFile — src → dst when the pair differs by size or mtime (dst's mtime then set to src's), with
 * mode (0 = the source's permission bits).
 *
 * Go compares and sets the mtime to the nanosecond (os.Chtimes); node's utimes takes a double of seconds that libuv
 * truncates to the microsecond, so the pair is compared to the MILLISECOND and dst's times are set to the middle of
 * src's millisecond — a whole-millisecond Date would land one millisecond short about half the time (the double
 * x.123 is x.12299…), re-copying an unchanged pair on every sync.
 */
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

/**
 * Go: validateEmbeddedStepAgentDir — every embedded file must be present in dir with the embedded bytes; else a
 * PiDispatchError of class pi_resources naming the file.
 */
export async function validateEmbeddedStepAgentDir(dir: string): Promise<void> {
  for (const [path, content] of stepAgentAssets) {
    const detail = 'embedded resource validation failed: ' + path;
    let got: Buffer;
    try {
      got = await readFile(join(dir, path));
    } catch (err) {
      throw new PiDispatchError({ kind: PiReasonResources, detail, target: dir, stage: 'resources', cause: err });
    }
    if (!got.equals(Buffer.from(content, 'utf8'))) {
      throw new PiDispatchError({ kind: PiReasonResources, detail, target: dir, stage: 'resources' });
    }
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
