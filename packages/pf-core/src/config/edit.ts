// edit.ts — the byte-preserving cli.toml editor and the texts pf itself
// writes into a cli.toml (Go: internal/polyforge/cli/config_edit.go, the
// rendering half of verbs_config.go runConfigSet/runConfigUnset/
// configSetValue, verbs_cell.go's new Cell file, config_policy.go's default
// memory_policy block, config_write.go's writer).
//
// Every edit is a line-level rewrite: a set on an existing key replaces
// exactly that statement; an unset removes exactly that statement (or a
// whole section); every other byte survives. The editor does NOT validate —
// the caller re-parses the result through the one parser (load.ts) and
// writes only when that accepts. Text is a Go string (go/text.ts), so an
// untouched line keeps its bytes even when they are not valid UTF-8.
//
// The Go writer serialized writers with a flock on <file>.lock; dev.29's
// CLI and station share one writer section instead (withConfigWriter): the
// read-modify-write is serialized per path inside the process and across
// processes by the mkdir lock directory of writelock.ts (F16, ruling R1).
// The on-disk format and the atomic replace (temp + fsync + rename + dir
// fsync, mode kept, a new file 0600) are unchanged.

import { readFileSync } from 'node:fs';
import { write, writeHooked, readMode } from '../atomicfile/index.ts';
import * as crashpoint from '../crashpoint/index.ts';
import { WrappedError } from '../errors/index.ts';
import { decodeGoString, encodeGoString, fsPath, goQuote, trimSpace, containsAny } from '../gostd/text.ts';
import { isNotExist, readFileError } from '../gostd/oserr.ts';
import { parseSectionHeader, parseTableHeader, stripTOMLComment, arrayClosed, isBareName, StepTiersSection } from './toml.ts';
import { normalizeSummarizeModels } from './tables.ts';
import { parseModelList } from './yamledit.ts';
import { parseConfigKey, type ConfigKey } from './keys.ts';
import { DefaultKey, defaultMemoryPolicy, type PolicyEntry } from './memorypolicy.ts';
import { mappingWriteConflict, parseConfigText, projectTakenError, validateConfigForDaemon, type Config } from './load.ts';
import type { Plan } from './mapping.ts';
import { pathFor, loadWorkspaceYAMLBytes } from './wsyaml.ts';
import { withWriteLock } from './writelock.ts';

/** The mutable line view of one file. */
export class ConfigLines {
  lines: string[];

  constructor(text: string) {
    this.lines = text.split('\n');
  }

  toString(): string {
    return this.lines.join('\n');
  }

  private trimmed(i: number): string {
    return trimSpace(this.lines[i]!);
  }

  private isHeader(i: number): boolean {
    const t = this.trimmed(i);
    return t.startsWith('[') && t.endsWith(']');
  }

  /** The `key` of a `key = ...` line, "" otherwise. */
  private lineKey(i: number): string {
    const t = this.trimmed(i);
    if (t === '' || t.startsWith('#') || this.isHeader(i)) return '';
    const eq = t.indexOf('=');
    if (eq < 0) return '';
    return trimSpace(t.slice(0, eq));
  }

  private findFlat(key: string): number {
    for (let i = 0; i < this.lines.length; i++) if (this.lineKey(i) === key) return i;
    return -1;
  }

  private findDaemonHeader(): number {
    for (let i = 0; i < this.lines.length; i++) if (this.trimmed(i) === '[daemon]') return i;
    return -1;
  }

  private firstSection(): number {
    for (let i = 0; i < this.lines.length; i++) if (this.isHeader(i)) return i;
    return this.lines.length;
  }

  private insertAt(i: number, ...newLines: string[]): void {
    this.lines.splice(i, 0, ...newLines);
  }

  private remove(from: number, to: number): void {
    this.lines.splice(from, to - from);
  }

  /** A block separated by one blank line; the file stays newline-terminated. */
  appendBlock(...block: string[]): void {
    const n = this.lines.length;
    if (n > 0 && this.lines[n - 1] === '') this.lines.pop();
    if (this.lines.length > 0) this.lines.push('');
    this.lines.push(...block, '');
  }

  /** A flat key line (strconv.Quote'd value), replaced in place or inserted before the first section. */
  setFlat(key: string, value: string): void {
    const line = `${key} = ${goQuote(value)}`;
    const at = this.findFlat(key);
    if (at >= 0) {
      this.lines[at] = line;
      return;
    }
    let i = this.firstSection();
    if (i === this.lines.length && i > 0 && this.lines[i - 1] === '') i--;
    this.insertAt(i, line);
  }

  unsetFlat(key: string): void {
    const i = this.findFlat(key);
    if (i >= 0) this.remove(i, i + 1);
  }

  private findDaemonBody(): [number, number] | null {
    const h = this.findDaemonHeader();
    if (h < 0) return null;
    let end = this.lines.length;
    for (let i = h + 1; i < this.lines.length; i++) {
      if (this.isHeader(i)) {
        end = i;
        break;
      }
    }
    return [h + 1, end];
  }

  /** A [daemon] key line (value as rendered), replaced, inserted at the table's end, or a new table. */
  setDaemon(key: string, value: string): void {
    const body = this.findDaemonBody();
    if (body !== null) {
      const [start, end] = body;
      for (let i = start; i < end; i++) {
        if (this.lineKey(i) === key) {
          this.lines[i] = `${key} = ${value}`;
          return;
        }
      }
      let insert = end;
      while (insert > start && this.lines[insert - 1] === '') insert--;
      this.insertAt(insert, `${key} = ${value}`);
      return;
    }
    this.appendBlock('[daemon]', `${key} = ${value}`);
  }

  unsetDaemon(key: string): void {
    const body = this.findDaemonBody();
    if (body === null) return;
    for (let i = body[0]; i < body[1]; i++) {
      if (this.lineKey(i) === key) {
        this.remove(i, i + 1);
        return;
      }
    }
  }

  private workspaceHeader(key: string): number {
    for (let i = 0; i < this.lines.length; i++) {
      if (!this.isHeader(i)) continue;
      let name: string;
      try {
        name = parseSectionHeader(this.trimmed(i), i + 1);
      } catch {
        continue;
      }
      if (name === key) return i;
    }
    return -1;
  }

  /** A whole [workspace."<key>"] section, replaced in place or appended. */
  setWorkspace(key: string, projects: readonly string[]): void {
    const block = [`[workspace.${goQuote(key)}]`, 'projects = [' + quoteList(projects) + ']'];
    const h = this.workspaceHeader(key);
    if (h >= 0) {
      let end = this.lines.length;
      for (let i = h + 1; i < this.lines.length; i++) {
        if (this.isHeader(i)) {
          end = i;
          break;
        }
      }
      while (end > h + 1 && this.lines[end - 1] === '') end--;
      this.lines = [...this.lines.slice(0, h), ...block, ...this.lines.slice(end)];
      return;
    }
    this.appendBlock(...block);
  }

  /** Removes a whole [workspace."<key>"] section (and one preceding blank line). */
  unsetWorkspace(key: string): void {
    let h = this.workspaceHeader(key);
    if (h < 0) return;
    let end = this.lines.length;
    for (let i = h + 1; i < this.lines.length; i++) {
      if (this.isHeader(i)) {
        end = i;
        break;
      }
    }
    if (h > 0 && this.lines[h - 1] === '') h--;
    this.remove(h, end);
  }

  private findTableHeader(match: (kind: string, path: string, entry: string) => boolean): number {
    for (let i = 0; i < this.lines.length; i++) {
      if (!this.isHeader(i)) continue;
      try {
        const t = parseTableHeader(this.trimmed(i), i + 1);
        if (match(t.kind, t.key, t.entry)) return i;
      } catch {
        // not a header the parser knows
      }
    }
    return -1;
  }

  private tableEnd(h: number): number {
    for (let i = h + 1; i < this.lines.length; i++) if (this.isHeader(i)) return i;
    return this.lines.length;
  }

  /** The index after the statement starting at line i (past a multi-line array's `]`). */
  private statementEnd(i: number): number {
    const t = trimSpace(stripTOMLComment(this.lines[i]!));
    const eq = t.indexOf('=');
    if (eq < 0) return i + 1;
    let val = trimSpace(t.slice(eq + 1));
    let j = i + 1;
    while (val.startsWith('[') && !arrayClosed(val) && j < this.lines.length) {
      val += ' ' + trimSpace(stripTOMLComment(this.lines[j]!));
      j++;
    }
    return j;
  }

  /** key = value inside the table headed at h (h < 0: append the table with header). */
  private setTableKey(h: number, header: string, key: string, value: string): void {
    const line = key + ' = ' + value;
    if (h < 0) {
      this.appendBlock(header, line);
      return;
    }
    const end = this.tableEnd(h);
    for (let i = h + 1; i < end; i++) {
      if (this.lineKey(i) === key) {
        const stop = this.statementEnd(i);
        this.lines = [...this.lines.slice(0, i), line, ...this.lines.slice(stop)];
        return;
      }
    }
    let insert = end;
    while (insert > h + 1 && this.trimmed(insert - 1) === '') insert--;
    this.insertAt(insert, line);
  }

  /** Removes key's statement from the table at h, and the whole table when no key is left. */
  private unsetTableKey(h0: number, key: string): void {
    let h = h0;
    if (h < 0) return;
    let end = this.tableEnd(h);
    for (let i = h + 1; i < end; i++) {
      if (this.lineKey(i) === key) {
        this.remove(i, this.statementEnd(i));
        break;
      }
    }
    end = this.tableEnd(h);
    for (let i = h + 1; i < end; i++) if (this.lineKey(i) !== '') return;
    while (end > h + 1 && this.trimmed(end - 1) === '') end--;
    if (h > 0 && this.trimmed(h - 1) === '') h--;
    this.remove(h, end);
  }

  private findSummarizeHeader(): number {
    return this.findTableHeader((kind) => kind === 'summarize');
  }

  private findPolicyHeader(path: string, entry: string): number {
    return this.findTableHeader((kind, p, e) => kind === 'policy' && p === path && e === entry);
  }

  private findModelHeader(): number {
    return this.findTableHeader((kind) => kind === 'model');
  }

  private findStepTiersHeader(): number {
    return this.findTableHeader((kind) => kind === 'step_tiers');
  }

  setModel(name: string, value: string): void {
    this.setTableKey(this.findModelHeader(), '[model]', name, value);
  }

  unsetModel(name: string): void {
    this.unsetTableKey(this.findModelHeader(), name);
  }

  setStepTiers(tier: string, value: string): void {
    this.setTableKey(this.findStepTiersHeader(), stepTiersHeader, tier, value);
  }

  unsetStepTiers(tier: string): void {
    this.unsetTableKey(this.findStepTiersHeader(), tier);
  }

  setSummarize(name: string, value: string): void {
    this.setTableKey(this.findSummarizeHeader(), summarizeHeader, name, value);
  }

  unsetSummarize(name: string): void {
    this.unsetTableKey(this.findSummarizeHeader(), name);
  }

  setPolicyList(path: string, entry: string, list: string, items: readonly string[]): void {
    this.setTableKey(this.findPolicyHeader(path, entry), policyHeader(path, entry), list, '[' + quoteList(items) + ']');
  }

  unsetPolicyList(path: string, entry: string, list: string): void {
    this.unsetTableKey(this.findPolicyHeader(path, entry), list);
  }
}

const summarizeHeader = '[summarize]';
const stepTiersHeader = '[' + StepTiersSection + ']';

/** `["a", "b"]`'s inner body, every item strconv.Quote'd. */
export function quoteList(items: readonly string[]): string {
  return items.map(goQuote).join(', ');
}

/** One memory_policy entry table's header: the path always quoted, the entry bare when it is a bare name. */
export function policyHeader(path: string, entry: string): string {
  const e = entry !== '' && isBareName(entry) ? entry : goQuote(entry);
  return '[memory_policy.' + goQuote(path) + '.' + e + ']';
}

/** A failure-classification pattern array's inner body (polyforge#51). */
export function quotePatternList(key: string, items: readonly string[]): string {
  return quoteLiteralList(key, 'pattern', 'a pattern is plain text: match a shorter part of the message that leaves the quote out', items);
}

/** RE2's metacharacters (Go regexp.QuoteMeta's set). */
const regexChars = /[\\.+*?()|[\]{}^$]/;

/**
 * patternListNote: the note a failure-classification list write says when items hold regular-expression characters.
 * Since dev.30 a pattern is plain text matched case-insensitively (liveconfig.ts); pf v0.3.0-dev.29 and older still
 * read the lists as RE2 and refuse the whole [daemon] table on one pattern RE2 cannot compile. Delete the note with
 * the rollback window to dev.29.
 */
function patternListNote(key: string, items: readonly string[]): string | undefined {
  const marked = items.filter((p) => regexChars.test(p));
  if (marked.length === 0) return undefined;
  return `note: ${key}: ${marked.map(goQuote).join(', ')} ${marked.length === 1 ? 'is' : 'are'} matched as plain text (case-insensitive), ` +
    'not as a regular expression; pf v0.3.0-dev.29 and older read these lists as RE2 regexes and refuse the whole [daemon] table ' +
    'if one is not valid RE2 — rewrite such a pattern before going back';
}

/** One [step_tiers] tier's candidate array inner body (polyforge#143). */
export function quoteCandidateList(key: string, items: readonly string[]): string {
  return quoteLiteralList(key, 'candidate', 'a model id cannot hold \' beside a backslash or a " — rewrite the id', items);
}

function quoteLiteralList(key: string, noun: string, escapeHint: string, items: readonly string[]): string {
  return items
    .map((s) => {
      if (containsAny(s, '\n\r')) throw new Error(`config set ${key}: ${noun} ${goQuote(s)} holds a line break — the cli.toml syntax is one line`);
      if (goQuote(s) === '"' + s + '"') return '"' + s + '"';
      if (s.includes("'")) {
        throw new Error(`config set ${key}: ${noun} ${goQuote(s)} holds ' beside a backslash, a " or a non-printable character, which the cli.toml syntax cannot express — ${escapeHint}`);
      }
      return "'" + s + "'";
    })
    .join(', ');
}

// ---------------------------------------------------------------------------
// The rendering half of `pf config set|unset` (verbs_config.go): the value
// text a key's line carries, and the edit applied to a file's text.

/** parseProjectsValue: `projects=a,b,c` (or `projects=[]`). */
export function parseProjectsValue(arg: string): string[] {
  let a = trimSpace(arg);
  const i = a.indexOf('=');
  if (i >= 0) {
    const key = trimSpace(a.slice(0, i));
    if (key !== 'projects') throw new Error(`config set [workspace]: the only section key is projects=<a,b,c> (got ${goQuote(key)})`);
    a = trimSpace(a.slice(i + 1));
  }
  if (a === '[]' || a === '') return [];
  return a.split(',').map(trimSpace).filter((p) => p !== '');
}

/**
 * json.Unmarshal(raw, &[]string): the list (null for a JSON null), or Go's
 * error text. Type errors carry encoding/json's exact words; a syntax error
 * carries Go's text for an empty input and a bad first character, and a
 * TS-worded text otherwise (dev.29 B2 deviation: no port of Go's JSON
 * scanner messages).
 */
export function unmarshalStringList(raw: string): { ok: true; items: string[] | null } | { ok: false; err: string } {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch (err) {
    const t = raw.replace(/^[ \t\r\n]+/, '');
    if (t === '') return { ok: false, err: 'unexpected end of JSON input' };
    const c = t[0]!;
    if (!'[{"-0123456789tfn'.includes(c)) return { ok: false, err: `invalid character ${goQuoteChar(c)} looking for beginning of value` };
    return { ok: false, err: `invalid JSON: ${(err as Error).message}` };
  }
  const kind = (x: unknown) => (x === null ? 'null' : Array.isArray(x) ? 'array' : typeof x === 'object' ? 'object' : typeof x === 'boolean' ? 'bool' : typeof x);
  if (v === null) return { ok: true, items: null };
  if (!Array.isArray(v)) return { ok: false, err: `json: cannot unmarshal ${kind(v)} into Go value of type []string` };
  const bad = v.find((x) => typeof x !== 'string' && x !== null);
  if (bad !== undefined) return { ok: false, err: `json: cannot unmarshal ${kind(bad)} into Go value of type string` };
  return { ok: true, items: v.map((x) => (x === null ? '' : (x as string))) };
}

/** Go's quoteChar in encoding/json syntax errors. */
function goQuoteChar(c: string): string {
  if (c === "'") return "'\\''";
  if (c === '"') return "'\"'";
  const q = goQuote(c);
  return "'" + q.slice(1, -1) + "'";
}

/**
 * configSetValue: the text the editor writes for a key (and a workspace section's / policy list's items), and the note
 * the write says when it holds one (a pattern list with regular-expression characters).
 */
export function configSetValue(k: ConfigKey, args: readonly string[], apiKey?: string): { value: string; items: string[]; note?: string } {
  if (k.kind === 'workspace') {
    if (args.length !== 1) throw new Error(`config set ${k.raw}: expected one value, projects=<a,b,c>`);
    return { value: '', items: parseProjectsValue(args[0]!) };
  }
  if (k.kind === 'flat' && k.name === 'api_key') {
    if (args.length !== 0) {
      throw new Error('config set api_key: the value is accepted on stdin only (never as an argument) — pipe it, e.g. `printf %s "$KEY" | pf config set api_key`');
    }
    const val = apiKey ?? '';
    if (val === '') throw new Error('config set api_key: empty input — nothing was written');
    return { value: val, items: [] };
  }
  if (args.length !== 1) throw new Error(`config set ${k.raw}: expected exactly one value`);
  const val = args[0]!;
  switch (k.kind) {
    case 'summarize':
      return { value: summarizeTOMLValue(k.name, val), items: [] };
    case 'step_tiers': {
      const r0 = unmarshalStringList(val);
      if (!r0.ok) {
        throw new Error(`config set ${k.raw}: the value is a JSON list of \`<harness>:<model>\` candidates, e.g. '["pi:prov/model", "claude:sonnet"]': ${r0.err}`);
      }
      const items = r0.items ?? [];
      if (items.length === 0) throw new Error(`config set ${k.raw}: name at least one candidate, or unset the tier`);
      const r = normalizeSummarizeModels(items);
      if (!r.ok) throw new Error(`config set ${k.raw}: ${r.reason}`);
      return { value: '[' + quoteCandidateList(k.raw, r.value) + ']', items: [] };
    }
    case 'policy': {
      const r0 = unmarshalStringList(val);
      if (!r0.ok) throw new Error(`config set ${k.raw}: the value is a JSON list of strings, e.g. '["a note", "another"]': ${r0.err}`);
      return { value: '', items: r0.items ?? [] };
    }
    case 'model':
      return { value: goQuote(val), items: [] };
    case 'daemon':
      switch (k.name) {
        case 'transient_error_patterns':
        case 'model_error_patterns': {
          const r0 = unmarshalStringList(val);
          if (!r0.ok) throw new Error(`config set ${k.raw}: the value is a JSON list of texts, e.g. '["gateway timeout", "over quota"]': ${r0.err}`);
          const pats = r0.items ?? [];
          const note = patternListNote(k.raw, pats);
          return { value: '[' + quotePatternList(k.raw, pats) + ']', items: [], ...(note === undefined ? {} : { note }) };
        }
        case 'max_concurrent_jobs':
        case 'max_concurrent_tasks':
        case 'max_concurrent_bars':
        case 'bar_load_threshold':
        case 'cell_max_concurrent_jobs':
        case 'ask_auto_reply_enabled':
          return { value: trimSpace(val), items: [] };
        default:
          return { value: goQuote(val), items: [] };
      }
  }
  return { value: val, items: [] };
}

/** summarizeTOMLValue: models a quoted array, language quoted (trimmed, one line), interval_sec bare. */
export function summarizeTOMLValue(key: string, raw: string): string {
  switch (key) {
    case 'summarize.models':
      return '[' + quoteList(parseModelList(raw)) + ']';
    case 'summarize.language':
      if (containsAny(raw, '\r\n')) throw new Error('summarize.language: must be a single line');
      return goQuote(trimSpace(raw));
    case 'summarize.interval_sec':
      return trimSpace(raw);
  }
  throw new Error(`config: unknown key ${goQuote(key)}`);
}

/** One `pf config set|unset` of a cli.toml key, as a pure text edit. */
export interface ConfigEdit {
  op: 'set' | 'unset';
  /** The key argument as given (`server`, `[daemon] step_timeout`, `[workspace."/w"]`, `memory_policy.default.record`, …). */
  key: string;
  /** set: the one value argument (none for api_key). */
  value?: string;
  /** set api_key: the key read from stdin. */
  apiKey?: string;
  /** memory_policy keys: the resolved workspace path whose entry is written. */
  workspace?: string;
}

/** The parsed key plus the function that applies the edit to a file's text. */
export function planConfigEdit(e: ConfigEdit): { key: ConfigKey; apply: (text: string) => string } {
  const k = parseConfigKey(e.key);
  if (k.kind === 'policy' && (e.workspace === undefined || e.workspace === '')) {
    throw new Error(`config ${e.op} ${k.raw}: --workspace <path> or --cwd <dir> is required (a memory_policy entry belongs to one mapped workspace path)`);
  }
  const ws = e.workspace ?? '';
  if (e.op === 'unset') {
    return {
      key: k,
      apply: (text) => {
        const c = new ConfigLines(text);
        switch (k.kind) {
          case 'workspace': c.unsetWorkspace(k.name); break;
          case 'daemon': c.unsetDaemon(k.name); break;
          case 'summarize': c.unsetSummarize(k.name.slice('summarize.'.length)); break;
          case 'model': c.unsetModel(k.name.slice('model.'.length)); break;
          case 'step_tiers': c.unsetStepTiers(k.name); break;
          case 'policy': c.unsetPolicyList(ws, k.name, k.list); break;
          default: c.unsetFlat(k.name);
        }
        return c.toString();
      },
    };
  }
  const args = e.value === undefined ? [] : [e.value];
  const { value, items } = configSetValue(k, args, e.apiKey);
  return {
    key: k,
    apply: (text) => {
      const c = new ConfigLines(text);
      switch (k.kind) {
        case 'workspace': c.setWorkspace(k.name, items); break;
        case 'daemon': c.setDaemon(k.name, value); break;
        case 'summarize': c.setSummarize(k.name.slice('summarize.'.length), value); break;
        case 'model': c.setModel(k.name.slice('model.'.length), value); break;
        case 'step_tiers': c.setStepTiers(k.name, value); break;
        case 'policy': c.setPolicyList(ws, k.name, k.list, items); break;
        default: c.setFlat(k.name, value);
      }
      return c.toString();
    },
  };
}

/** applyConfigEdit's text half: one edit applied to a file's text. */
export function editConfigText(text: string, e: ConfigEdit): string {
  return planConfigEdit(e).apply(text);
}

// ---------------------------------------------------------------------------
// Texts pf writes whole.

/** `pf cell add`'s new Cell file (verbs_cell.go). */
export function renderCellFile(o: { server: string; apiKey: string; modelSource?: string; workspace?: string; projects?: string }): string {
  let b = `server = ${goQuote(o.server)}\napi_key = ${goQuote(trimSpace(o.apiKey))}\n`;
  if (o.modelSource !== undefined && o.modelSource !== '') b += `\n[model]\nsource = ${goQuote(o.modelSource)}\n`;
  if (o.workspace !== undefined && o.workspace !== '') {
    const quoted = (o.projects ?? '').split(',').map(trimSpace).filter((p) => p !== '').map(goQuote);
    b += `\n[workspace.${goQuote(o.workspace)}]\nprojects = [${quoted.join(', ')}]\n`;
  }
  return b;
}

const policyBlockComment = [
  '# memory_policy: what the workflow\'s last step puts into the work item\'s',
  '# experience.wrap summary memory for this workspace. record = worth',
  '# remembering, skip = never in it. A project entry\'s lists are appended',
  '# to default\'s: [memory_policy."<path>".<project>] record = [...] skip = [...]',
];

/** One entry table: its header and declared lists, one item per line. */
export function policyBlockLines(path: string, entry: string, e: PolicyEntry): string[] {
  const out = [policyHeader(path, entry)];
  for (const [name, items] of [['record', e.record], ['skip', e.skip]] as const) {
    if (items === null) continue;
    if (items.length === 0) {
      out.push(name + ' = []');
      continue;
    }
    out.push(name + ' = [');
    for (const item of items) out.push('  ' + goQuote(item) + ',');
    out.push(']');
  }
  return out;
}

/** `pf init`'s default memory_policy block for path: the comment and the built-in lists. */
export function defaultPolicyBlock(path: string): string[] {
  const builtin = defaultMemoryPolicy();
  return [...policyBlockComment, ...policyBlockLines(path, DefaultKey, { record: builtin.record, skip: builtin.skip })];
}

/** initMemoryPolicy's text half: the file text with the default block appended. */
export function appendDefaultPolicyBlock(text: string, workspace: string): string {
  const c = new ConfigLines(text);
  c.appendBlock(...defaultPolicyBlock(workspace));
  return c.toString();
}

// ---------------------------------------------------------------------------
// The writer.

/**
 * writeConfigAtomic: lands text through the one atomic-file primitive with
 * the config crashpoints (config.before-rename / config.after-rename); an
 * existing file keeps its mode, a new one is 0600.
 */
export function writeConfigAtomic(path: string, text: string): void {
  const mode = readMode(path);
  writeHooked(path, encodeGoString(text), mode ?? 0o600, () => crashpoint.at('config.before-rename'), () => crashpoint.at('config.after-rename'));
}

/** The current text of a config file and whether it exists (a missing file reads as ""). */
export function readConfigText(path: string): { text: string; exists: boolean } {
  try {
    return { text: decodeGoString(readFileSync(fsPath(path))), exists: true };
  } catch (err) {
    if (isNotExist(err)) return { text: '', exists: false };
    throw new Error(`config ${path}: ${readFileError(path, err).message}`);
  }
}

const chains = new Map<string, Promise<unknown>>();

/**
 * The one writer section of a config file (cli.toml, cli-<profile>.toml, a
 * workspace .polyforge.yaml): runs fn (read → edit → validate → write) for
 * path after every earlier writer of the same path in this process has
 * settled AND while this process holds the file's cross-process lock
 * (writelock.ts withWriteLock, F16), so two read-modify-writes of one file
 * never interleave — inside one process or across the CLI and the station.
 */
export function withConfigWriter<T>(path: string, fn: () => T | Promise<T>): Promise<T> {
  return serialized(path, fn, 'config');
}

/**
 * The writer section of path: after the earlier writers of path in this
 * process, under its cross-process lock. A failure to take the lock is Go's
 * `<scope>: lock <path>: <err>` (scope "config" for a cli.toml, "workspace"
 * for a yaml); fn's own throw passes unchanged.
 */
function serialized<T>(path: string, fn: () => T | Promise<T>, scope: string): Promise<T> {
  const locked = async (): Promise<T> => {
    let entered = false;
    try {
      return await withWriteLock(path, () => {
        entered = true;
        return fn();
      });
    } catch (err) {
      if (entered) throw err;
      throw new WrappedError(`${scope}: lock ${path}: `, err);
    }
  };
  const prev = chains.get(path) ?? Promise.resolve();
  const run = prev.then(locked, locked);
  const tail = run.then(() => undefined, () => undefined);
  chains.set(path, tail);
  void tail.then(() => {
    if (chains.get(path) === tail) chains.delete(path);
  });
  return run;
}

/**
 * editConfigFileLocked without the CLI's CAS expectation and daemon
 * notification: under the single writer, re-read the file, apply the edit,
 * parse and validate the result (a mapping write also against the other
 * Cells on disk) and land it atomically; a refusal writes nothing. check
 * runs on the current text first (the CLI's --expect preconditions);
 * workspaceKey (a [workspace."<key>"] write) restates a project already
 * mapped elsewhere in the file as Go's projectTakenError does.
 */
export function editConfigFile(
  path: string,
  apply: (text: string) => string,
  opts: { touchesMapping?: boolean; workspaceKey?: string; check?: (current: string, exists: boolean) => void } = {},
): Promise<Config> {
  return withConfigWriter(path, () => {
    const cur = readConfigText(path);
    opts.check?.(cur.text, cur.exists);
    const final = apply(cur.text);
    let finalCfg: Config;
    try {
      finalCfg = parseConfigText(path, final);
    } catch (err) {
      throw projectTakenError(path, opts.workspaceKey ?? null, err);
    }
    validateConfigForDaemon(finalCfg);
    if (opts.touchesMapping || opts.workspaceKey !== undefined) {
      let before: Plan | null = null;
      if (cur.exists) {
        try {
          before = parseConfigText(path, cur.text).mapping;
        } catch {
          before = null;
        }
      }
      mappingWriteConflict(path, before, finalCfg.mapping);
    }
    try {
      writeConfigAtomic(path, final);
    } catch (err) {
      throw new Error(`config: write ${path}: ${(err as Error).message}`);
    }
    return finalCfg;
  });
}

/**
 * editWorkspaceYAMLFile: the locked section of a workspace `.polyforge.yaml`
 * write (Go: config_yaml_edit.go runWorkspaceWrite, from lockConfigFile to
 * atomicfile.Write) — under the cross-process writer lock of the yaml
 * (writelock.ts: `.polyforge.wlock` beside it), re-read the file, run check
 * on the current text (the CLI's --expect-hash and its absent-yaml rule),
 * apply the edit, judge the result with the one strict workspace loader
 * and land it atomically (an existing file keeps its mode, a new one is
 * 0o644). A refusal writes nothing. ws is the mapped workspace root.
 */
export function editWorkspaceYAMLFile(
  ws: string,
  apply: (text: string) => string,
  opts: { check?: (current: string, exists: boolean) => void } = {},
): Promise<void> {
  const path = pathFor(ws);
  return serialized(path, () => {
    let text = '';
    let exists = true;
    try {
      text = decodeGoString(readFileSync(fsPath(path)));
    } catch (err) {
      if (!isNotExist(err)) throw new Error(`workspace ${path}: ${readFileError(path, err).message}`);
      exists = false;
    }
    opts.check?.(text, exists);
    const final = apply(text);
    loadWorkspaceYAMLBytes(final, path);
    try {
      write(path, encodeGoString(final), readMode(path) ?? 0o644);
    } catch (err) {
      throw new Error(`workspace: write ${path}: ${(err as Error).message}`);
    }
  }, 'workspace');
}

/**
 * initMemoryPolicy: writes the built-in default memory_policy block for ws
 * into the cli.toml at path once — "unmapped" when ws is not mapped there,
 * "unchanged" when the path already declares an entry, else "inserted".
 */
export function initMemoryPolicy(path: string, ws: string): Promise<'inserted' | 'unchanged' | 'unmapped'> {
  return withConfigWriter(path, () => {
    const cur = readConfigText(path);
    const cfg = parseConfigText(path, cur.text);
    if (cfg.mapping.projectsOf(ws) === null) return 'unmapped';
    if ((cfg.memoryPolicy?.get(ws)?.size ?? 0) > 0) return 'unchanged';
    const proposed = appendDefaultPolicyBlock(cur.text, ws);
    try {
      parseConfigText(path, proposed);
    } catch (err) {
      throw new Error(`the default memory_policy block would not load: ${(err as Error).message}`);
    }
    try {
      writeConfigAtomic(path, proposed);
    } catch (err) {
      throw new Error(`config: write ${path}: ${(err as Error).message}`);
    }
    return 'inserted';
  });
}
