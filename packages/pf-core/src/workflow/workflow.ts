// workflow.ts — the definition, placeholder and fragment rules the loader
// and the dispatch share (port of internal/common/workflow/workflow.go,
// polyforge#286 dev.29 B1; docs/reference/workflow-contract.md).

import {
  bytesOf, concatBytes, dir as goDir, GoPathError, indexBytes, isNotExist, join, readDir, sortedStrings, stat,
  trimRightASCII, trimRightBytes, type GoStr,
} from './gofs.ts';

/** SharedDir: the sibling of the bundles that holds shared step definitions and fragments. */
export const SharedDir = '_shared';

/** WorkflowFile: a lane's definition file. */
export const WorkflowFile = 'workflow.yaml';

/** Contract4File: the lane file of the earlier releases, refused with its rewrite. */
export const Contract4File = 'workflow.md';

/** stepDefinitionPath over an explicit shared tree. */
export function stepDefinitionPathIn(bundleDir: string, shared: string, stepID: string): string {
  const own = join(bundleDir, 'steps', stepID + '.md');
  if (!statFails(own, true)) return own;
  const sharedDef = join(shared, 'steps', stepID + '.md');
  if (!statFails(sharedDef, false)) return sharedDef;
  return own;
}

/**
 * statFails: whether os.Stat(p) fails — onlyNotExist: whether it fails with
 * a not-exist error (`!os.IsNotExist(err)` keeps a path whose stat errs
 * otherwise, as Go does).
 */
export function statFails(p: string, onlyNotExist: boolean): boolean {
  try {
    stat(p);
    return false;
  } catch (e) {
    if (!(e instanceof GoPathError)) throw e;
    return onlyNotExist ? isNotExist(e) : true;
  }
}

/**
 * StepDefinitionPath: the step definition file for stepID in the bundle at
 * bundleDir — its own steps/<id>.md when it exists, else the shared
 * ../_shared/steps/<id>.md when that exists, else the bundle's own path.
 */
export function stepDefinitionPath(bundleDir: string, stepID: string): string {
  return stepDefinitionPathIn(bundleDir, siblingShared(bundleDir), stepID);
}

/** SiblingShared: the shared tree beside the lane at bundleDir (../_shared). */
export function siblingShared(bundleDir: string): string {
  return join(goDir(bundleDir), SharedDir);
}

/** SharedFragment: the conventional path of one shared fragment, workflows/_shared/<name>.md. */
export function sharedFragment(bundleDir: string, name: string): string {
  return sharedFragmentIn(siblingShared(bundleDir), name);
}

/** sharedFragment: the fragment name of the shared tree at shared. */
export function sharedFragmentIn(shared: string, name: string): string {
  return join(shared, name + '.md');
}

/** PrinciplesVar/PrinciplesFile: the reserved shared fragment every definition may include. */
export const PrinciplesVar = 'principles';
export const PrinciplesFile = 'principles.md';

/** A {{name}} placeholder found in raw: [start, end) and its name. */
export interface PlaceholderMatch {
  start: number;
  end: number;
  name: string;
}

const isLower = (c: number) => c >= 0x61 && c <= 0x7a;
const isNameChar = (c: number) => isLower(c) || (c >= 0x30 && c <= 0x39) || c === 0x5f;

/**
 * The matches of the placeholder regexp `\{\{([a-z][a-z0-9_]*)\}\}` over
 * raw's bytes, leftmost first and non-overlapping (Go's ReplaceAllFunc).
 */
export function placeholders(raw: Uint8Array): PlaceholderMatch[] {
  const out: PlaceholderMatch[] = [];
  let i = 0;
  while (i + 5 <= raw.length) {
    if (raw[i] === 0x7b && raw[i + 1] === 0x7b && isLower(raw[i + 2]!)) {
      let j = i + 3;
      while (j < raw.length && isNameChar(raw[j]!)) j++;
      if (raw[j] === 0x7d && raw[j + 1] === 0x7d) {
        out.push({ start: i, end: j + 2, name: String.fromCharCode(...raw.subarray(i + 2, j)) });
        i = j + 2;
        continue;
      }
    }
    i++;
  }
  return out;
}

/** Replace every placeholder of raw with what repl answers (null keeps it). */
export function replacePlaceholders(raw: Uint8Array, repl: (name: string) => Uint8Array | null): Uint8Array {
  const parts: Uint8Array[] = [];
  let last = 0;
  for (const m of placeholders(raw)) {
    const r = repl(m.name);
    if (r === null) continue;
    parts.push(raw.subarray(last, m.start), r);
    last = m.end;
  }
  if (last === 0) return raw;
  parts.push(raw.subarray(last));
  return concatBytes(parts);
}

/** Go's fmt %v of a []string: `[a b]`. */
export function goList(xs: string[]): string {
  return '[' + xs.join(' ') + ']';
}

/**
 * RenderStepVars substitutes every {{name}} placeholder of a step
 * definition with vars[name] (a trailing newline dropped, never
 * re-scanned). Throws (Go's error text) on a placeholder without a var and
 * on a var no placeholder uses.
 */
export function renderStepVars(raw: Uint8Array, vars: ReadonlyMap<string, GoStr> | null): Uint8Array {
  const used = new Set<string>();
  const seen = new Set<string>();
  const missing: string[] = [];
  const out = replacePlaceholders(raw, (name) => {
    const v = vars?.get(name);
    if (v === undefined) {
      if (!seen.has(name)) {
        seen.add(name);
        missing.push(name);
      }
      return null;
    }
    used.add(name);
    return trimRightBytes(bytesOf(v), '\n');
  });
  if (missing.length > 0) {
    throw new Error(`step definition uses undeclared vars ${goList(missing)} (declare them in the workflow.yaml step entry's vars or vars_files)`);
  }
  const unused = sortedStrings([...(vars?.keys() ?? [])].filter((n) => !used.has(n)));
  if (unused.length > 0) throw new Error(`step entry declares vars ${goList(unused)} the step definition never uses`);
  return out;
}

const NL_FENCE = new Uint8Array([0x0a, 0x2d, 0x2d, 0x2d]); // "\n---"
const latin1 = new TextDecoder('latin1');

/**
 * SplitFrontmatter splits a Markdown document into its YAML frontmatter
 * block and the body after the closing fence (byte for byte as Go's). The
 * file must begin with a `---` line; ok false when it does not.
 */
export function splitFrontmatter(content: Uint8Array): { front: Uint8Array | null; body: Uint8Array | null; ok: boolean } {
  const no = { front: null, body: null, ok: false };
  const nl = content.indexOf(0x0a);
  if (nl < 0) return no;
  if (trimRightASCII(latin1.decode(content.subarray(0, nl)), ' \r') !== '---') return no;
  const rest = content.subarray(nl + 1);
  const end = indexBytes(rest, NL_FENCE);
  if (end < 0) return no;
  const block = rest.subarray(0, end + 1);
  let tail = rest.subarray(end + 4);
  let after: Uint8Array = new Uint8Array(0);
  const nl2 = tail.indexOf(0x0a);
  if (nl2 >= 0) {
    after = tail.subarray(nl2 + 1);
    tail = tail.subarray(0, nl2);
  }
  if (trimRightASCII(latin1.decode(tail), ' \r') !== '') return no;
  return { front: block, body: after, ok: true };
}

/** RetiredHarnessHint: the rewrite instruction of a refused `harness` key. */
export const RetiredHarnessHint = 'the `harness` key was removed — move it into each model candidate\'s prefix, e.g. [claude:claude-opus-5-5, pi:example-gateway/model-a]';

/**
 * LaneDirs: the lane directories under a lanes root, in name order — every
 * subdirectory not beginning with `_`. Throws the os error of an
 * unreadable root.
 */
export function laneDirs(root: string): string[] {
  return readDir(root).filter((e) => e.isDir && !e.name.startsWith('_')).map((e) => join(root, e.name));
}

/**
 * LanePresent: whether the lanes root carries a lane named name — a
 * directory of that name, not `_`-prefixed, holding a regular
 * workflow.yaml or workflow.md.
 */
export function lanePresent(root: string, name: string): boolean {
  if (name === '' || name.startsWith('_') || name.includes('/') || name.includes('\\')) return false;
  for (const f of [WorkflowFile, Contract4File]) {
    try {
      if (stat(join(root, name, f)).isRegular) return true;
    } catch (e) {
      if (!(e instanceof GoPathError)) throw e;
    }
  }
  return false;
}

