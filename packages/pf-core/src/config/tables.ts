// tables.ts — the cli.toml table families beside [daemon] (Go:
// internal/polyforge/cli/config_tables.go [summarize] and
// [memory_policy."<path>".<entry>], step_tiers.go [step_tiers],
// config_validate.go [model] and checkFileRole). Every refusal names the
// file, the line, the table and the key with Go's texts.

import { base as basename } from './go/filepath.ts';
import { atoi } from './go/strconv.ts';
import { goQuote, trimSpace, containsAny } from './go/text.ts';
import { isAbs } from './go/filepath.ts';
import { normalizeCandidate } from './candidate.ts';
import { HostFileName, hostOnly, hostOnlyKeyNames, profileOfFile, validNamedProfile } from './cellcfg.ts';
import type { Plan } from './mapping.ts';
import {
  DefaultKey, DefaultSummarizeIntervalSec, DefaultSummarizeLanguage, MaxSummarizeIntervalSec, MinSummarizeIntervalSec,
  type PolicyEntry, type SummarizeSettings,
} from './memorypolicy.ts';
import { coreFlatKeys, parseQuotedArray, parseQuotedValue, StepTiersSection, type ParsedConfig, type TableBlock, type WorkspaceSection } from './toml.ts';

const summarizeTableKeys = ['models', 'language', 'interval_sec'];
const policyEntryKeys = ['record', 'skip'];

/** The typed refusal of one table row: file, line, table and key. */
export class TableKeyError extends Error {
  readonly file: string;
  readonly line: number;
  readonly table: string;
  readonly key: string;
  readonly reason: string;
  constructor(file: string, line: number, table: string, key: string, reason: string) {
    super(`config ${file}: line ${line}: ${table}${key !== '' ? ' ' + key : ''}: ${reason}`);
    this.name = 'TableKeyError';
    this.file = file;
    this.line = line;
    this.table = table;
    this.key = key;
    this.reason = reason;
  }
}

/** A refusal reason, or the value. */
type Checked<T> = { ok: true; value: T } | { ok: false; reason: string };

/** parseSummarizeTable: null = absent; models mandatory; language and interval_sec optional. */
export function parseSummarizeTable(file: string, t: TableBlock | null): SummarizeSettings | null {
  if (t === null) return null;
  const table = '[summarize]';
  const s: SummarizeSettings = { models: [], language: '', intervalSec: 0 };
  const seen = new Set<string>();
  let hasModels = false;
  for (const kv of t.rows) {
    const refuse = (reason: string) => new TableKeyError(file, kv.line, table, kv.key, reason);
    if (seen.has(kv.key)) throw refuse('duplicate key');
    seen.add(kv.key);
    switch (kv.key) {
      case 'models': {
        const r = parseModelsValue(kv.val, kv.line);
        if (!r.ok) throw refuse(r.reason);
        s.models = r.value;
        hasModels = true;
        break;
      }
      case 'language': {
        const r = parseLanguageValue(kv.val, kv.line);
        if (!r.ok) throw refuse(r.reason);
        s.language = r.value;
        break;
      }
      case 'interval_sec': {
        const r = parseIntervalValue(kv.val);
        if (!r.ok) throw refuse(r.reason);
        s.intervalSec = r.value;
        break;
      }
      default:
        if (coreFlatKeys.has(kv.key)) {
          throw refuse('a top-level key: move it above the [summarize] header (every key below the header belongs to the table)');
        }
        throw refuse('unknown key (the [summarize] table carries only ' + summarizeTableKeys.join(', ') + ')');
    }
  }
  if (!hasModels) {
    throw new TableKeyError(file, t.line, table, '', '`models` is mandatory (the table\'s keys are ' + summarizeTableKeys.join(', ') + '; remove the table to turn the summarize lane off)');
  }
  return s;
}

function parseModelsValue(val: string, ln: number): Checked<string[]> {
  let items: string[];
  try {
    items = parseQuotedArray(val, ln);
  } catch (err) {
    return { ok: false, reason: 'must be a non-empty array of quoted `<harness>:<model>` candidates: ' + (err as Error).message };
  }
  if (items.length === 0) return { ok: false, reason: 'is empty — name at least one `<harness>:<model>` candidate, or remove the table' };
  return normalizeSummarizeModels(items);
}

/** The canonical candidate list, or the refusal: every item a candidate, no repeat. */
export function normalizeSummarizeModels(items: readonly string[]): Checked<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    let c: string;
    try {
      c = normalizeCandidate(items[i]!);
    } catch (err) {
      return { ok: false, reason: `item ${i}: ${(err as Error).message}` };
    }
    if (seen.has(c)) return { ok: false, reason: `item ${i}: repeats ${goQuote(c)}` };
    seen.add(c);
    out.push(c);
  }
  return { ok: true, value: out };
}

function parseLanguageValue(val: string, ln: number): Checked<string> {
  let v: string;
  try {
    v = parseQuotedValue(val, ln);
  } catch {
    return { ok: false, reason: 'must be a quoted single-line string (e.g. "English")' };
  }
  return checkLanguage(v);
}

/** A summarize language: trimmed, non-empty, single-line. */
export function checkLanguage(v: string): Checked<string> {
  const lang = trimSpace(v);
  if (lang === '') return { ok: false, reason: 'is empty — name a language, or remove the key (absent = ' + DefaultSummarizeLanguage + ')' };
  if (containsAny(lang, '\r\n')) return { ok: false, reason: 'must be a single line' };
  return { ok: true, value: lang };
}

function parseIntervalValue(val: string): Checked<number> {
  const n = atoi(trimSpace(val));
  if (n === null || n < MinSummarizeIntervalSec || n > MaxSummarizeIntervalSec) {
    return {
      ok: false,
      reason: `must be an unquoted integer in ${MinSummarizeIntervalSec}-${MaxSummarizeIntervalSec} (seconds; absent = ${DefaultSummarizeIntervalSec})`,
    };
  }
  return { ok: true, value: n };
}

/** workspace path → entry → declared lists. */
export type MemoryPolicyFamily = Map<string, Map<string, PolicyEntry>>;

/**
 * parsePolicyTables: the [memory_policy."<path>".<entry>] family against the
 * built mapping (null = no table). sections are the [workspace] sections in
 * file order (the plan keeps that order).
 */
export function parsePolicyTables(file: string, tables: readonly TableBlock[], sections: readonly WorkspaceSection[], plan: Plan): MemoryPolicyFamily | null {
  if (tables.length === 0) return null;
  const mapped = plan.workspaces();
  const resolve = new Map<string, string>();
  mapped.forEach((ws, i) => {
    resolve.set(ws, ws);
    if (i < sections.length) resolve.set(sections[i]!.key, ws);
  });
  const out: MemoryPolicyFamily = new Map();
  for (const t of tables) {
    const table = `[memory_policy.${goQuote(t.path)}.${t.entry}]`;
    const ws = resolve.get(t.path);
    if (ws === undefined) {
      throw new TableKeyError(file, t.line, table, '', `${t.path} is not a mapped workspace — map it with a [workspace.${goQuote(t.path)}] section first (mapped: ${mapped.join(', ')})`);
    }
    const projects = plan.projectsOf(ws) ?? [];
    if (t.entry !== DefaultKey && !projects.includes(t.entry)) {
      throw new TableKeyError(file, t.line, table, '', `entry ${goQuote(t.entry)} is neither ${goQuote(DefaultKey)} nor a project of ${ws} (it maps: ${projects.join(', ')})`);
    }
    const entry = parsePolicyEntry(file, table, t);
    if (out.get(ws)?.has(t.entry)) {
      throw new TableKeyError(file, t.line, table, '', 'duplicate entry (the same workspace is spelled twice)');
    }
    if (!out.has(ws)) out.set(ws, new Map());
    out.get(ws)!.set(t.entry, entry);
  }
  return out;
}

function parsePolicyEntry(file: string, table: string, t: TableBlock): PolicyEntry {
  const e: PolicyEntry = { record: null, skip: null };
  const seen = new Set<string>();
  for (const kv of t.rows) {
    const refuse = (reason: string) => new TableKeyError(file, kv.line, table, kv.key, reason);
    if (seen.has(kv.key)) throw refuse('duplicate key');
    seen.add(kv.key);
    if (kv.key !== 'record' && kv.key !== 'skip') {
      if (coreFlatKeys.has(kv.key)) {
        throw refuse('a top-level key: move it above the first table header (every key below a header belongs to that table)');
      }
      throw refuse('unknown key (an entry carries only ' + policyEntryKeys.join(', ') + ')');
    }
    let items: string[];
    try {
      items = parseQuotedArray(kv.val, kv.line);
    } catch (err) {
      throw refuse((err as Error).message);
    }
    const r = checkPolicyList(items);
    if (!r.ok) throw refuse(r.reason);
    if (kv.key === 'record') e.record = r.value;
    else e.skip = r.value;
  }
  if (seen.size === 0) {
    throw new TableKeyError(file, t.line, table, '', 'the entry declares no list — declare `record` and/or `skip`, or remove the table');
  }
  return e;
}

function checkPolicyList(items: readonly string[]): Checked<string[]> {
  const list: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const s = trimSpace(items[i]!);
    if (s === '') return { ok: false, reason: `item ${i} is empty` };
    if (list.includes(s)) return { ok: false, reason: `item ${i} repeats ${goQuote(s)}` };
    list.push(s);
  }
  return { ok: true, value: list };
}

/** The lane tier grammar a catalog tier name follows. */
export const stepTierName = /^[a-z][a-z0-9-]{0,39}$/;

/** Why name is not a legal catalog tier name ("" = legal). */
export function stepTierNameProblem(name: string): string {
  if (!stepTierName.test(name)) return `${goQuote(name)} is not a tier name (^[a-z][a-z0-9-]{0,39}$, the lane tier grammar)`;
  return '';
}

/** parseStepTiersTable: null = absent; a table with no rows = an empty catalog. */
export function parseStepTiersTable(file: string, t: TableBlock | null): Map<string, string[]> | null {
  if (t === null) return null;
  const table = '[' + StepTiersSection + ']';
  const out = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const kv of t.rows) {
    const refuse = (reason: string) => new TableKeyError(file, kv.line, table, kv.key, reason);
    if (!stepTierName.test(kv.key)) throw refuse(`${goQuote(kv.key)} is not a tier name (^[a-z][a-z0-9-]{0,39}$, the lane tier grammar)`);
    if (seen.has(kv.key)) throw refuse('duplicate key');
    seen.add(kv.key);
    let items: string[];
    try {
      items = parseQuotedArray(kv.val, kv.line);
    } catch (err) {
      throw refuse('must be a non-empty array of quoted `<harness>:<model>` candidates: ' + (err as Error).message);
    }
    if (items.length === 0) throw refuse('is empty — name at least one candidate, or unset the tier');
    const r = normalizeSummarizeModels(items);
    if (!r.ok) throw refuse(r.reason);
    out.set(kv.key, r.value);
  }
  return out;
}

/** The [model] source value that shares the default Cell's model-credential source. */
export const ModelSourceShared = 'shared-default';

/** parseModelTable: exactly the source key, `shared-default` or an absolute directory ("" = absent). */
export function parseModelTable(path: string, t: TableBlock | null): string {
  if (t === null) return '';
  let src = '';
  for (const kv of t.rows) {
    const refuse = (reason: string) => new Error(`config ${path}: line ${kv.line}: [model] ${kv.key}: ${reason}`);
    if (kv.key !== 'source') throw refuse('unknown key (the [model] table carries only source)');
    if (src !== '') throw refuse('duplicate key');
    let v: string;
    try {
      v = parseQuotedValue(kv.val, kv.line);
    } catch {
      throw refuse('must be a quoted string: "shared-default" or an absolute directory');
    }
    if (v !== ModelSourceShared && !isAbs(v)) throw refuse(`${goQuote(v)} is neither "shared-default" nor an absolute directory`);
    src = v;
  }
  return src;
}

/**
 * checkFileRole: the Host/Cell key partition applied to one parsed file; its
 * role comes from its name (a cli-<profile>.toml is a named Cell, any other
 * file a Host file).
 */
export function checkFileRole(path: string, p: ParsedConfig): void {
  const base = basename(path);
  const profile = profileOfFile(base);
  if (profile === null || base === HostFileName) {
    if (p.model !== null) {
      throw new Error(`config ${path}: line ${p.model.line}: [model] declares a named Cell's model credentials; the default Cell's come from [daemon] operator_agent_dir — move [model] into a cli-<profile>.toml`);
    }
    return;
  }
  const nameErr = validNamedProfile(profile);
  if (nameErr !== '') throw new Error(`config ${path}: ${nameErr}`);
  const refuse = (line: number, key: string) =>
    new Error(`config ${path}: line ${line}: ${key} is a Host-only key: it belongs in ${HostFileName} (the Host file), never in a named Cell's file (the Host-only keys are ${hostOnlyKeyNames().join(', ')})`);
  for (const [key, line] of p.flatLine) {
    if (hostOnly('', key)) throw refuse(line, key);
  }
  for (const kv of p.daemon) {
    if (hostOnly('daemon', kv.key)) throw refuse(kv.line, '[daemon] ' + kv.key);
  }
  if (p.stepTiers !== null) throw refuse(p.stepTiers.line, '[' + StepTiersSection + ']');
}
