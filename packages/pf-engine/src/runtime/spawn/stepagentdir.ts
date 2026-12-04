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

import { PfError } from '@polyforge/pf-core/errors';
import type { Config } from '../state/index.ts';

/** Go: the dedicated directories' names under the harness root. */
export const StepAgentDirName = 'step-agent';
export const StepAgentSessionsDirName = 'step-agent-sessions';

/** The part of the runtime Config the step agent directory reads. */
export type StepAgentConfig = Pick<Config, 'harnessRoot' | 'operatorAgentDir' | 'operatorAgentDirExplicit'>;

/** Go: Config.StepAgentDir — <harness-root>/step-agent (never inside a capsule). */
export function stepAgentDir(cfg: Pick<Config, 'harnessRoot'>): string {
  void cfg;
  throw new Error('unimplemented: stepAgentDir');
}

/** Go: Config.StepAgentSessionsDir — <harness-root>/step-agent-sessions (the pi steps' session store). */
export function stepAgentSessionsDir(cfg: Pick<Config, 'harnessRoot'>): string {
  void cfg;
  throw new Error('unimplemented: stepAgentSessionsDir');
}

/**
 * Go: ClaudeConfigDir — the Claude Code config dir of every claude process the station spawns: $HOME/.claude of the
 * station (HOME unset or empty: the account's home from the password database); "" when neither is known.
 */
export function claudeConfigDir(): string {
  throw new Error('unimplemented: claudeConfigDir');
}

/** Go: OperatorAgentDirDefault — the operator's own agent directory, $HOME/.pi/agent (".pi/agent" without HOME). */
export function operatorAgentDirDefault(): string {
  throw new Error('unimplemented: operatorAgentDirDefault');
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
export function refreshStepAgentMinimalSet(src: string, dst: string): Promise<void> {
  void src, dst;
  throw new Error('unimplemented: refreshStepAgentMinimalSet');
}

/** Go: pruneStepAgentDir — removes everything under dst outside the minimal set (station start only). */
export function pruneStepAgentDir(dst: string): Promise<void> {
  void dst;
  throw new Error('unimplemented: pruneStepAgentDir');
}

/**
 * Go: installEmbeddedTree — installs the embedded tree under source ("agents", "extensions/subagent", …) into dst,
 * atomically per file (0644), skipping a file whose bytes already match.
 */
export function installEmbeddedTree(source: string, dst: string): Promise<void> {
  void source, dst;
  throw new Error('unimplemented: installEmbeddedTree');
}

/**
 * Go: copyStepAgentFile — src → dst when the pair differs by size or mtime (dst's mtime then set to src's), with
 * mode (0 = the source's permission bits).
 */
export function copyStepAgentFile(src: string, dst: string, mode: number): Promise<void> {
  void src, dst, mode;
  throw new Error('unimplemented: copyStepAgentFile');
}

/**
 * Go: validateEmbeddedStepAgentDir — every embedded file must be present in dir with the embedded bytes; else a
 * PiDispatchError of class pi_resources naming the file.
 */
export function validateEmbeddedStepAgentDir(dir: string): Promise<void> {
  void dir;
  throw new Error('unimplemented: validateEmbeddedStepAgentDir');
}

/** Go: Config.SyncStepAgentDir — the station-start sync: refresh the allowlisted members, then prune. */
export function syncStepAgentDir(cfg: StepAgentConfig): Promise<void> {
  void cfg;
  throw new Error('unimplemented: syncStepAgentDir');
}

/**
 * Go: Config.refreshStepAgentDir — the per-spawn re-check (no prune): an explicit operator agent dir without a
 * readable auth.json refuses; the implicit default without one warns and carries on.
 */
export function refreshStepAgentDir(cfg: StepAgentConfig): Promise<void> {
  void cfg;
  throw new Error('unimplemented: refreshStepAgentDir');
}

/** The variable that points a step/task process's node at its compile cache (G7 plan a). */
export const EnvNodeCompileCache = 'NODE_COMPILE_CACHE';
/** The compile cache's fixed directory name under the data dir. */
export const NodeCompileCacheDirName = 'node-compile-cache';

/** <dataDir>/node-compile-cache: what a step or task process gets as NODE_COMPILE_CACHE (not a secret). */
export function nodeCompileCacheDir(dataDir: string): string {
  void dataDir;
  throw new Error('unimplemented: nodeCompileCacheDir');
}
