// cas.ts — the expected-file-hash (CAS) precondition a `pf config set|unset`
// write may carry (polyforge#286 dev.29 C4; Go:
// internal/polyforge/cli/config_cas.go). The comparison runs inside the
// writer section (the cross-process writer lock, F16), immediately before
// the write, so two callers that read one hash cannot both win. The refusal
// is the typed CORE-409 envelope with a key-level listing; api_key is
// reported as changed only, never with a value.
//
// Not ported (TS-SPLIT §9.1 K-3, main-session ruling 12-04): --expect-state
// and its per-key snapshot — only pi-web sent it. --expect-hash stays.

import { ERROR_CODES, GoRawJSON, GoTyped, marshal, go } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import { configKeyDefs, parseConfigText, parseConfigTOML, type Config } from '@polyforge/pf-core/config';
import * as gostd from '@polyforge/pf-core/gostd';
import { daemonValue, memoryPolicyList, PolicyListEntry, summarizeValueOf } from './view.ts';
import { sha256Hex } from './common.ts';

/** A set/unset write's precondition (Go configExpectation without the state half). */
export interface ConfigExpectation {
  /** the --expect-hash value (a sha256 hex, or "absent") */
  hash: string;
  hashSet: boolean;
}

export const noExpectation: ConfigExpectation = { hash: '', hashSet: false };

/**
 * Go parseConfigWriteArgs: a set/unset tail's options apart from its
 * positionals. The verb stays flag-less so a value such as `-1m` remains a
 * positional; only the three explicit long options are consumed.
 */
export function parseConfigWriteArgs(args: readonly string[]): { pos: string[]; exp: ConfigExpectation; workspace: string; cwd: string } {
  const pos: string[] = [];
  const exp: ConfigExpectation = { hash: '', hashSet: false };
  let workspace = '';
  let cwd = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    switch (a) {
      case '--expect-hash':
        if (i + 1 >= args.length) throw new Error('--expect-hash needs <sha256|absent>');
        exp.hash = args[++i]!;
        exp.hashSet = true;
        break;
      case '--workspace':
        if (i + 1 >= args.length) throw new Error('--workspace needs a path');
        workspace = args[++i]!;
        break;
      case '--cwd':
        if (i + 1 >= args.length) throw new Error('--cwd needs a directory');
        cwd = args[++i]!;
        break;
      default:
        if (a.startsWith('--')) throw new Error(`config: unknown option ${gostd.goQuote(a)} (only --expect-hash, --workspace and --cwd)`);
        pos.push(a);
    }
  }
  return { pos, exp, workspace, cwd };
}

/** Go expectsAbsent: the expectation says the target file is absent (the one precondition a yaml may be created under). */
export function expectsAbsent(exp: ConfigExpectation): boolean {
  return exp.hashSet && gostd.trimSpace(exp.hash) === 'absent';
}

function expectationHashChanged(want: string, curHash: string, exists: boolean): boolean {
  if (want === 'absent') return exists;
  return !exists || want.toLowerCase() !== curHash.toLowerCase();
}

/** One listed key of a CORE-409 refusal (Go casDiffEntry; this port only lists current values). */
interface DiffEntry {
  key: string;
  current?: unknown;
  changed?: boolean;
}

const diffEntryType = go.struct<DiffEntry>('cli.casDiffEntry', () => [
  go.field('key', go.string),
  go.field('expected', go.any, 'omitempty'),
  go.field('current', go.any, 'omitempty'),
  go.field('changed', go.ptr(go.bool), 'omitempty'),
]);

/**
 * Go checkFileExpectation: refuses a cli.toml write whose expected hash
 * does not match the current bytes (called inside the writer section).
 */
export function checkFileExpectation(exp: ConfigExpectation, cur: string, exists: boolean): void {
  const raw = gostd.encodeGoString(cur);
  checkExpectation(exp, exists ? sha256Hex(raw) : '', exists, configSnapshotValues(cur, exists));
}

/**
 * Go checkExpectation (the hash half): the comparison both config files
 * (cli.toml and the workspace yaml) share. A moved hash lists the file's
 * current tracked values — the caller cannot say which key moved.
 */
export function checkExpectation(exp: ConfigExpectation, curHash: string, exists: boolean, curValues: Map<string, unknown>): void {
  if (!exp.hashSet) return;
  if (!expectationHashChanged(gostd.trimSpace(exp.hash), curHash, exists)) return;
  const diff: DiffEntry[] = [];
  for (const key of [...curValues.keys()].filter((k) => k !== 'api_key').sort(gostd.compareGo)) {
    const v = curValues.get(key);
    diff.push(v === null || v === undefined ? { key } : { key, current: v });
  }
  if (curValues.has('api_key')) diff.push({ key: 'api_key', changed: true });
  let detail = 'the file changed since it was read';
  if (diff.length > 0) {
    const parts = diff.map((d) => {
      if (d.key === 'api_key') return d.changed ? 'api_key: changed (value redacted)' : 'api_key: unchanged (value redacted)';
      if (d.current !== undefined) return `${d.key}: current ${sprintV(d.current)}`;
      return d.key + ': changed';
    });
    detail += ': ' + parts.join('; ');
  }
  const extra = marshal(go.any, { diff: diff.length === 0 ? null : diff.map((d) => new GoTyped(diffEntryType, d)) });
  throw new PfError(ERROR_CODES.ErrCoreConflict, detail, new GoRawJSON(extra));
}

/**
 * Go configSnapshotValues: the current file's key → value map a refusal
 * lists. api_key carries only {set: bool}; an unparsable file lists nothing.
 */
export function configSnapshotValues(text: string, exists: boolean): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (!exists) return out;
  let cfg: Config;
  let p;
  try {
    cfg = parseConfigText('', text);
    p = parseConfigTOML('', text);
  } catch {
    return out;
  }
  for (const key of configKeyDefs.filter((d) => d.kind === 'flat').map((d) => d.name)) {
    if (key === 'api_key') {
      out.set(key, { set: (p.flat.get(key) ?? '') !== '' });
      continue;
    }
    if (p.flat.has(key)) out.set(key, p.flat.get(key));
  }
  const seen = new Set(p.daemon.map((kv) => kv.key));
  for (const key of configKeyDefs.filter((d) => d.kind === 'daemon').map((d) => d.name)) {
    const val = daemonValue(cfg.daemon, key);
    if (val === '' && !seen.has(key)) continue;
    out.set(key, val);
  }
  for (const key of configKeyDefs.filter((d) => d.kind === 'summarize').map((d) => d.name)) out.set(key, summarizeValueOf(cfg.summarize, key).value);
  out.set('memory_policy', memoryPolicyList(cfg));
  return out;
}

/** fmt's %v of the values a snapshot holds (strings, ints, string lists, maps, the policy entry struct). */
export function sprintV(v: unknown): string {
  if (v === null || v === undefined) return '<nil>';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return '[' + v.map(sprintV).join(' ') + ']';
  if (v instanceof PolicyListEntry) return `{${sprintV(v.record)} ${sprintV(v.skip)} ${v.declared}}`;
  const entries = v instanceof Map ? [...v.entries()] : Object.entries(v as Record<string, unknown>);
  return 'map[' + entries.sort((a, b) => gostd.compareGo(String(a[0]), String(b[0]))).map(([k, x]) => `${k}:${sprintV(x)}`).join(' ') + ']';
}
