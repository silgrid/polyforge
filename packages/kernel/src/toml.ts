// toml.ts — the hand-written TOML subset of cli.toml / cli-<profile>.toml
// (Go: internal/polyforge/cli/config.go parseConfigTOML and its helpers).
// The grammar, the statement split and every refusal text are Go's:
//
//   - `key = "value"` flat string keys: the known set (server, api_key,
//     daemon_socket, user_id, claude_bin) is root-level wherever it appears
//     outside a table that owns its keys; any other top-level key is the
//     unknown-key refusal;
//   - `[workspace."<path>"]` sections (quoted key mandatory) holding only
//     `projects = ["a", "b"]`;
//   - one `[daemon]`, `[summarize]`, `[model]` and `[step_tiers]` table each,
//     and the `[memory_policy."<path>".<entry>]` family: their raw rows are
//     answered with their lines and validated by daemon.ts / tables.ts —
//     except `[summarize]`, the cut summarize lane's table, accepted and
//     never read (dev.30 D4);
//   - an array value may span lines until its closing `]`; items are quoted
//     strings, a comma inside quotes is data, one trailing comma is allowed;
//   - no escapes: a double-quoted value holding a backslash is refused; a `#`
//     inside quotes is data.
//
// Text is a Go string (text.ts: invalid UTF-8 bytes as lone surrogates).

import { diagnosticString } from './text.ts';

// Unlike trim(), config whitespace includes NEL but excludes the BOM.
const trimSpace = (s: string) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');

/** The known flat keys (root-level wherever they appear outside a table). */
export const coreFlatKeys: ReadonlySet<string> = new Set(['server', 'api_key', 'daemon_socket', 'user_id', 'claude_bin']);

/** Shared by memory policy and workspace step defaults. */
export const DefaultKey = 'default';

/** The catalog's section name. */
export const StepTiersSection = 'step_tiers';

/** The refusal of a top-level key outside the known set (not wrapped in "config <path>:"). */
export class UnknownKeyError extends Error {
  readonly key: string;
  readonly file: string;
  constructor(key: string, file: string) {
    super(`unknown key ${diagnosticString(key)} in ${file}`);
    this.name = 'UnknownKeyError';
    this.key = key;
    this.file = file;
  }
}

/** One raw `key = value` row of a table, with its line. */
export interface KV {
  key: string;
  val: string;
  line: number;
}

/** One parsed `[workspace."<key>"]` section. */
export interface WorkspaceSection {
  key: string;
  projects: string[];
  line: number;
}

/** One parsed table: its header line and raw rows (path/entry for a memory_policy table). */
export interface TableBlock {
  path: string;
  entry: string;
  line: number;
  rows: KV[];
}

/** One parse of a cli.toml: every documented shape with its lines, before value validation. */
export interface ParsedConfig {
  flat: Map<string, string>;
  flatLine: Map<string, number>;
  sections: WorkspaceSection[];
  daemon: KV[];
  summarize: TableBlock | null;
  policy: TableBlock[];
  model: TableBlock | null;
  stepTiers: TableBlock | null;
}

export type TableKind = 'workspace' | 'daemon' | 'summarize' | 'policy' | 'model' | 'step_tiers';

/** parseConfigTOML: the subset parse (throws Error or UnknownKeyError; texts carry no "config <path>:" prefix). */
export function parseConfigTOML(file: string, text: string): ParsedConfig {
  const p: ParsedConfig = {
    flat: new Map(), flatLine: new Map(), sections: [], daemon: [], summarize: null, policy: [], model: null, stepTiers: null,
  };
  let inWS = false;
  let daemonSeen = false;
  let curWS = -1;
  let curTable: KV[] | null = null;
  for (const ll of logicalTOMLLines(text)) {
    const ln = ll.line;
    const line = ll.text;
    if (line.startsWith('[')) {
      const { kind, key, entry } = parseTableHeader(line, ln);
      inWS = false;
      curWS = -1;
      curTable = null;
      switch (kind) {
        case 'daemon':
          if (daemonSeen) throw new Error(`line ${ln}: duplicate [daemon] table`);
          daemonSeen = true;
          curTable = p.daemon;
          break;
        case 'summarize':
          if (p.summarize !== null) throw new Error(`line ${ln}: duplicate [summarize] table (first at line ${p.summarize.line})`);
          p.summarize = { path: '', entry: '', line: ln, rows: [] };
          curTable = p.summarize.rows;
          break;
        case 'step_tiers':
          if (p.stepTiers !== null) throw new Error(`line ${ln}: duplicate [step_tiers] table (first at line ${p.stepTiers.line})`);
          p.stepTiers = { path: '', entry: '', line: ln, rows: [] };
          curTable = p.stepTiers.rows;
          break;
        case 'model':
          if (p.model !== null) throw new Error(`line ${ln}: duplicate [model] table (first at line ${p.model.line})`);
          p.model = { path: '', entry: '', line: ln, rows: [] };
          curTable = p.model.rows;
          break;
        case 'policy': {
          for (const t of p.policy) {
            if (t.path === key && t.entry === entry) {
              throw new Error(`line ${ln}: duplicate [memory_policy.${diagnosticString(key)}.${entry}] table (first at line ${t.line})`);
            }
          }
          const t: TableBlock = { path: key, entry, line: ln, rows: [] };
          p.policy.push(t);
          curTable = t.rows;
          break;
        }
        default:
          for (const s of p.sections) {
            if (s.key === key) throw new Error(`line ${ln}: duplicate [workspace] section for ${key}`);
          }
          p.sections.push({ key, projects: [], line: ln });
          curWS = p.sections.length - 1;
          inWS = true;
      }
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) throw new Error(`line ${ln}: expected \`key = "value"\`, got ${diagnosticString(redactConfigLine(line))}`);
    const key = trimSpace(line.slice(0, eq));
    const val = trimSpace(line.slice(eq + 1));
    if (key === '') throw new Error(`line ${ln}: empty key`);
    if (val.startsWith('{')) throw new Error(`line ${ln}: inline tables are not supported (${key})`);
    if (curTable !== null) {
      curTable.push({ key, val, line: ln });
      continue;
    }
    if (coreFlatKeys.has(key)) {
      let inner: string;
      try {
        inner = parseQuotedValue(val, ln);
      } catch (err) {
        if (key === 'api_key') throw new Error(`line ${ln}: api_key value must be a quoted string (value redacted)`);
        throw err;
      }
      if (p.flat.has(key)) throw new Error(`line ${ln}: duplicate key ${diagnosticString(key)}`);
      p.flat.set(key, inner);
      p.flatLine.set(key, ln);
      continue;
    }
    if (inWS) {
      const sec = p.sections[curWS]!;
      if (key !== 'projects') {
        throw new Error(`line ${ln}: unknown key ${diagnosticString(key)} in section [workspace.${diagnosticString(sec.key)}] (a workspace section carries only \`projects\`)`);
      }
      if (sec.projects.length > 0) throw new Error(`line ${ln}: duplicate projects array in the [workspace] section of ${sec.key}`);
      sec.projects.push(...parseStringArray(val, ln));
      continue;
    }
    if (key === 'projects') {
      throw new Error(`line ${ln}: \`projects\` belongs inside a [workspace."<path>"] section, not the top level`);
    }
    throw new UnknownKeyError(key, file);
  }
  return p;
}

/** One comment-stripped, trimmed, non-empty statement and the line it starts on. */
export interface LogicalLine {
  line: number;
  text: string;
}

/** The statement split: one per physical line, except an array value running on until its `]`. */
export function logicalTOMLLines(text: string): LogicalLine[] {
  const out: LogicalLine[] = [];
  const phys = text.split('\n');
  for (let i = 0; i < phys.length; i++) {
    let line = trimSpace(stripTOMLComment(phys[i]!));
    if (line === '') continue;
    const start = i + 1;
    if (!line.startsWith('[')) {
      const eq = line.indexOf('=');
      if (eq >= 0) {
        let val = trimSpace(line.slice(eq + 1));
        while (val.startsWith('[') && !arrayClosed(val)) {
          i++;
          if (i >= phys.length) throw new Error(`line ${start}: unterminated array (no closing \`]\`)`);
          const more = trimSpace(stripTOMLComment(phys[i]!));
          if (more === '') continue;
          val += ' ' + more;
          line += ' ' + more;
        }
      }
    }
    out.push({ line: start, text: line });
  }
  return out;
}

/** Whether the bracket opened at val[0] closes, counting brackets outside quotes only. */
export function arrayClosed(val: string): boolean {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < val.length; i++) {
    const c = val[i]!;
    if (quote !== '') {
      if (c === quote) quote = '';
      continue;
    }
    switch (c) {
      case '"':
      case "'":
        quote = c;
        break;
      case '[':
        depth++;
        break;
      case ']':
        depth--;
        if (depth === 0) return true;
        break;
    }
  }
  return false;
}

/** One `[...]` line → its kind, the quoted path key (workspace / memory_policy) and the entry. */
export function parseTableHeader(line: string, ln: number): { kind: TableKind; key: string; entry: string } {
  if (!line.endsWith(']')) throw new Error(`line ${ln}: malformed section header ${diagnosticString(line)}`);
  const inner = trimSpace(line.slice(1, line.length - 1));
  switch (inner) {
    case 'daemon':
      return { kind: 'daemon', key: '', entry: '' };
    case 'summarize':
      return { kind: 'summarize', key: '', entry: '' };
    case 'model':
      return { kind: 'model', key: '', entry: '' };
    case StepTiersSection:
      return { kind: 'step_tiers', key: '', entry: '' };
  }
  const policyPrefix = 'memory_policy.';
  if (inner.startsWith(policyPrefix)) {
    const q = scanQuotedKey(trimSpace(inner.slice(policyPrefix.length)), ln, '[memory_policy."<path>".<entry>]');
    const rest = trimSpace(q.rest);
    if (!rest.startsWith('.')) {
      throw new Error(`line ${ln}: a memory_policy table names the workspace path and the entry: [memory_policy."<path>".<default|project>]`);
    }
    const entry = parseTableEntryKey(trimSpace(rest.slice(1)), ln);
    return { kind: 'policy', key: q.key, entry };
  }
  return { kind: 'workspace', key: parseSectionHeader(line, ln), entry: '' };
}

/** One leading quoted key (no escapes) and the rest of s; shape names the header form. */
export function scanQuotedKey(s: string, ln: number, shape: string): { key: string; rest: string } {
  if (s.length < 2 || (s[0] !== '"' && s[0] !== "'")) {
    throw new Error(`line ${ln}: section key must be a QUOTED path: ${shape}`);
  }
  const end = s.indexOf(s[0]!, 1) - 1;
  if (end < 0) throw new Error(`line ${ln}: unterminated quoted key in ${shape}`);
  const key = s.slice(1, 1 + end);
  if (s[0] === '"' && /[\\\n]/.test(key)) throw new Error(`line ${ln}: escapes are not supported in section keys`);
  if (key === '') throw new Error(`line ${ln}: empty workspace key`);
  return { key, rest: s.slice(2 + end) };
}

/** A memory_policy header's entry segment: a bare name ([A-Za-z0-9_-]+) or one quoted key. */
export function parseTableEntryKey(s: string, ln: number): string {
  if (s !== '' && (s[0] === '"' || s[0] === "'")) {
    const q = scanQuotedKey(s, ln, '[memory_policy."<path>"."<entry>"]');
    if (trimSpace(q.rest) !== '') {
      throw new Error(`line ${ln}: a memory_policy table has exactly two key segments: [memory_policy."<path>".<entry>]`);
    }
    return q.key;
  }
  if (s === '') throw new Error(`line ${ln}: a memory_policy table names an entry: [memory_policy."<path>".<default|project>]`);
  if (!isBareName(s)) {
    throw new Error(`line ${ln}: a memory_policy table has exactly two key segments and a bare entry name is [A-Za-z0-9_-]: [memory_policy."<path>".<entry>] (got ${diagnosticString(s)})`);
  }
  return s;
}

/** Every character in [A-Za-z0-9_-]. */
export function isBareName(s: string): boolean {
  return /^[A-Za-z0-9_-]*$/.test(s);
}

/** One `[workspace."<key>"]` header (quoted key mandatory); any other header is the unknown-section refusal. */
export function parseSectionHeader(line: string, ln: number): string {
  if (!line.endsWith(']')) throw new Error(`line ${ln}: malformed section header ${diagnosticString(line)}`);
  const inner = trimSpace(line.slice(1, line.length - 1));
  const wsPrefix = 'workspace.';
  if (!inner.startsWith(wsPrefix)) {
    throw new Error(`line ${ln}: unknown section ${diagnosticString(line)} — only [workspace."<path>"] sections, [memory_policy."<path>".<entry>] tables and the [daemon], [summarize], [model] and [step_tiers] tables are supported`);
  }
  const keyExpr = trimSpace(inner.slice(wsPrefix.length));
  if (goByteLen(keyExpr) < 2) throw new Error(`line ${ln}: section key must be a quoted path: [workspace."<path>"]`);
  const quote = keyExpr[0]!;
  if ((quote !== '"' && quote !== "'") || keyExpr[keyExpr.length - 1] !== quote) {
    throw new Error(`line ${ln}: section key must be a QUOTED path: [workspace."<path>"]`);
  }
  const key = keyExpr.slice(1, keyExpr.length - 1);
  if (quote === '"' && /[\\\n]/.test(key)) throw new Error(`line ${ln}: escapes are not supported in section keys`);
  if (key === '') throw new Error(`line ${ln}: empty workspace key`);
  return key;
}

/** `["a", "b"]` — the projects array of a workspace section. */
export function parseStringArray(val: string, ln: number): string[] {
  try {
    return parseQuotedArray(val, ln);
  } catch (err) {
    throw new Error(`line ${ln}: projects must be an array of quoted strings: projects = ["a", "b"]: ${(err as Error).message}`);
  }
}

/** One array of quoted strings (no line prefix in the refusal: the caller names line and key). */
export function parseQuotedArray(val: string, ln: number): string[] {
  if (goByteLen(val) < 2 || val[0] !== '[' || val[val.length - 1] !== ']') {
    throw new Error(`must be an array of quoted strings, got ${diagnosticString(val)}`);
  }
  const body = trimSpace(val.slice(1, val.length - 1));
  const out: string[] = [];
  if (body === '') return out;
  const items: string[] = [];
  let quote = '';
  let last = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quote !== '') {
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === ',') {
      items.push(body.slice(last, i));
      last = i + 1;
    }
  }
  const tail = trimSpace(body.slice(last));
  if (tail !== '' || items.length === 0) items.push(tail);
  for (const raw of items) {
    const item = trimSpace(raw);
    if (item === '') throw new Error('an empty array item (two commas in a row)');
    let s: string;
    try {
      s = parseQuotedValue(item, ln);
    } catch (err) {
      throw new Error(`items must be quoted strings: ${(err as Error).message}`);
    }
    out.push(s);
  }
  return out;
}

/** One `"value"` (or single-quoted literal); no escapes, no multi-line strings. */
export function parseQuotedValue(val: string, ln: number): string {
  if (goByteLen(val) < 2) throw new Error(`line ${ln}: value must be a quoted string`);
  const quote = val[0]!;
  if ((quote !== '"' && quote !== "'") || val[val.length - 1] !== quote) {
    throw new Error(`line ${ln}: value must be a quoted string, got ${diagnosticString(val)}`);
  }
  const inner = val.slice(1, val.length - 1);
  if (inner.includes(quote)) throw new Error(`line ${ln}: one quoted string expected, got ${diagnosticString(val)}`);
  if (quote === '"' && /[\\\n]/.test(inner)) throw new Error(`line ${ln}: escapes and multi-line strings are not supported`);
  return inner;
}

/** An api_key line with its value replaced by <redacted> (a parser error never echoes the secret). */
export function redactConfigLine(line: string): string {
  const t = trimSpace(line);
  if (!t.startsWith('api_key')) return line;
  const i = t.indexOf('=');
  if (i >= 0) return trimSpace(t.slice(0, i)) + ' = <redacted>';
  return 'api_key <redacted>';
}

/** The line cut at the first `#` outside any quoted string (a backslash escapes inside double quotes). */
export function stripTOMLComment(line: string): string {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote !== '') {
      if (quote === '"' && c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '#') return line.slice(0, i);
  }
  return line;
}

/**
 * len(s) < 2 in Go counts bytes: a one-character string of a multi-byte
 * rune is "long enough" there. Only the < 2 comparisons need it.
 */
function goByteLen(s: string): number {
  if (s.length >= 2) return s.length; // ≥ 2 UTF-16 units is ≥ 2 bytes
  if (s.length === 0) return 0;
  const c = s.charCodeAt(0);
  if (c < 0x80) return 1;
  if (c >= 0xdc80 && c <= 0xdcff) return 1; // an escaped invalid byte
  return c < 0x800 ? 2 : 3;
}
