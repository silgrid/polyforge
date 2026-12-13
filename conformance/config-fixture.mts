import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { asError } from '@polyforge/kernel';
import { ApiError, DaemonKeyError, TableKeyError } from '../packages/settings/src/index.ts';
import { AmbiguityError, DuplicateError, KeyError, type Entry } from '../packages/workspace/src/index.ts';
import { AmbiguousCwdError, type IndexEntry, type Party } from '@polyforge/hub';
import { diagnosticString } from '@polyforge/kernel';
import { tempDir } from '../packages/settings/test/config-helpers.ts';

export type Answer = Record<string, unknown>;
export interface Step { op: 'set' | 'unset'; key: string; value?: string; workspace?: string; apiKey?: string }
/** One frozen cli.Run: exit code, stdout, stderr; file is the written file after it as a Go string (null: absent). */
export interface PfRun { code: number; stdout: string; stderr: string; file: string | null }
interface Table {
  read: { path: string; text: string; go: Answer }[];
  write: { steps: Step[]; bases: { base: string; text: string; runs: (PfRun & { argv: string[]; stdin: string })[]; go_reads_final: Answer }[] };
  cells: {
    cases: { profile: string; server: string; key: string; model: string; ws: string; projects: string; argv: string[]; go: PfRun }[];
    init: { host: string; argv: string[]; go: PfRun };
    config_dir: Record<string, { mode: string; text: string }>;
    hostset: Answer;
  };
  host_sets: { files: Record<string, string>; hostset: Answer; discover: Answer; validate: { file: string; go: Answer }[] };
  cellcfg: {
    normalize_server: { raw: string; go: Answer }[];
    match_cwd: { index: IndexEntry[]; queries: { cwd: string; project: string; go: Answer }[] };
    conflicts: { def: Party | null; named: Party[]; go: Answer }[];
    mapping: { entries: Entry[]; cwd: string; go: Answer }[];
    memory_policy_for: { path: string; text: string; cwd: string; cases: { project: string; go: Answer }[] };
  };
  wsyaml: { path: string; cases: { text: string; go: Answer }[] };
}

export const table = JSON.parse(readFileSync(join(import.meta.dirname, 'tables', 'b2-config-xval-vectors.json'), 'utf8')) as Table;

const root = realpathSync(tempDir('b2-xv-'));
/** A directory of the frozen layout under the root. */
export const sub = (name: string) => {
  const d = join(root, name);
  mkdirSync(d);
  return d;
};
export const env = { HOME: join(sub('b2-xh-x'), 'home'), XDG_CONFIG_HOME: sub('b2-xx-x'), POLYFORGE_DATA_DIR: sub('b2-xd-x') };
mkdirSync(env.HOME);
Object.assign(process.env, env);

/** v with every from in its strings (keys and values) replaced by to. */
function swap<V>(v: V, from: string, to: string): V {
  if (typeof v === 'string') return v.split(from).join(to) as V;
  if (Array.isArray(v)) return v.map((x: unknown) => swap(x, from, to)) as V;
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [swap(k, from, to), swap(x, from, to)])) as V;
  return v;
}
/** A TS answer with this run's root written as the table's <root>. */
export const norm = <V,>(v: V): V => swap(v, root, '<root>');
/** A table input with <root> as this run's root. */
export const expand = <V,>(v: V): V => swap(v, '<root>', root);

export const q = diagnosticString;

function errTypes(err: unknown): string[] {
  const out: string[] = [];
  for (const [name, cls] of [['AmbiguityError', AmbiguityError], ['DuplicateError', DuplicateError], ['KeyError', KeyError],
    ['DaemonKeyError', DaemonKeyError], ['TableKeyError', TableKeyError], ['AmbiguousCwdError', AmbiguousCwdError]] as const) {
    if (asError(err, cls as never)) out.push(name);
  }
  return out;
}

export function tsAnswer(fn: () => Answer): Answer {
  try {
    return fn();
  } catch (err) {
    const a: Answer = { ok: false, error: q((err as Error).message), types: errTypes(err) };
    if (err instanceof ApiError) a.code = q(err.code);
    return a;
  }
}
