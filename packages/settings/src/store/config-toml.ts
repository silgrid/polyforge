import type { RuntimeConfig, Section } from '../model/config-file.ts';

import { userHomeDir } from '../config/host.ts';

export function workspaceKey(path: string): string {
  if (path !== '~' && !path.startsWith('~/')) return path;
  const home = userHomeDir();
  if (!home) throw new Error(`Cannot expand ${path}: home directory unknown`);
  return home.replace(/\/$/, '') + path.slice(1);
}

type Table = Record<string, unknown>;
export const parts = (section: Section) => section === 'host' ? ['host'] :
  'hub' in section ? ['hub', section.hub] : ['workspace', section.workspace];
const quoted = (s: string) => JSON.stringify(s).replaceAll('\x7f', '\\u007f');
const key = (s: string) => /^[\w-]+$/.test(s) ? s : quoted(s);
const header = (names: string[]) => names.map(key).join('.');

function encode(value: unknown): string {
  if (typeof value === 'string') return quoted(value);
  if (Array.isArray(value)) return `[${value.map(encode).join(', ')}]`;
  if (value && typeof value === 'object') return `{ ${rows(value).join(', ')} }`;
  return String(value);
}

function rows(table: object) {
  return Object.entries(table).map(([name, v]) => `${key(name)} = ${encode(v)}`);
}

export function render(section: Section, value: object | undefined): string {
  if (!value) return '';
  const name = header(parts(section));
  const { project, ...fields } = value as Table;
  const lines = [`[${name}]`, ...rows(fields)];
  for (const [id, entry] of Object.entries(project ?? {})) {
    const { step, ...settings } = entry as Table;
    lines.push('', `[${name}.project.${key(id)}]`, ...rows(settings));
    for (const [id, v] of Object.entries(step ?? {})) lines.push(`step.${key(id)} = ${encode(v)}`);
  }
  return lines.join('\n') + '\n';
}

// Keep raw spans: a section can have children on either side of an unrelated table.
export function parse(text: string) {
  const root: Table = {};
  const spans: { section: string; start: number; end: number }[] = [];
  const declared = new Set<string>();
  const sealed = new WeakSet<object>();
  const dotted = new WeakSet<object>();
  // Keep offsets, not source excerpts: the line may contain a credential.
  const offsets = new Map<string, number>();
  const line = (offset: number) => text.slice(0, offset).split('\n').length;
  function lineOf(key: string) {
    const offset = offsets.get(key);
    return offset === undefined ? undefined : line(offset);
  }
  let pos = 0;
  function invalid(): never {
    throw new Error(`Invalid config.toml at line ${line(pos)}`);
  }
  function take(re: RegExp) {
    re.lastIndex = pos;
    const match = re.exec(text);
    if (match) pos = re.lastIndex;
    return match?.[0];
  }
  function spaces() { take(/[ \t]+/y); }
  function gap() { take(/(?:[ \t]|\r?\n|#[^\r\n]*)+/y); }
  function string() {
    const literal = take(/'[^'\x00-\x08\x0a-\x1f\x7f]*'/y);
    if (literal) return literal.slice(1, -1);
    const raw = take(/"(?:[^"\\\x00-\x08\x0a-\x1f\x7f]|\\(?:["\\btnfr]|u[\da-fA-F]{4}|U[\da-fA-F]{8}))*"/y);
    if (!raw) invalid();
    try {
      const decoded: string = JSON.parse(raw.replaceAll('\t', '\\t').replace(/\\\\|\\U([\da-fA-F]{8})/g,
        (all, code) => code ? quoted(String.fromCodePoint(parseInt(code, 16))).slice(1, -1) : all));
      if (decoded.isWellFormed()) return decoded;
    } catch { /* No source excerpts: an invalid line may contain a key. */ }
    return invalid();
  }
  function names() {
    const path: string[] = [];
    do {
      spaces();
      path.push(take(/[\w-]+/y) ?? string());
      spaces();
    } while (take(/\./y));
    return path;
  }
  function descend(table: Table, path: string[], assignment = false): Table {
    for (const name of path) {
      if (!Object.hasOwn(table, name)) Object.defineProperty(table, name, { value: {}, enumerable: true, configurable: true, writable: true });
      const v = table[name];
      if (!v || typeof v !== 'object' || Array.isArray(v) || sealed.has(v)) invalid();
      if (assignment) dotted.add(v);
      table = v as Table;
    }
    return table;
  }
  function assign(table: Table, prefix: string) {
    const start = pos;
    const path = names();
    const key = `${prefix}.${path.join('.')}`;
    offsets.set(key, start);
    const field = path.pop()!;
    const parent = descend(table, path, true);
    if (Object.hasOwn(parent, field) || !take(/=/y)) invalid();
    spaces();
    Object.defineProperty(parent, field, { value: value(key), enumerable: true, configurable: true, writable: true });
  }
  function value(key: string): unknown {
    if (take(/\[/y)) {
      const items: unknown[] = [];
      gap();
      while (!take(/\]/y)) {
        const item = `${key}[${items.length}]`;
        offsets.set(item, pos);
        items.push(value(item));
        gap();
        if (take(/\]/y)) break;
        if (!take(/,/y)) invalid();
        gap();
      }
      return items;
    }
    if (take(/\{/y)) {
      const inline = {};
      spaces();
      if (!take(/\}/y)) {
        do { assign(inline, key); spaces(); } while (take(/,/y));
        if (!take(/\}/y)) invalid();
      }
      sealed.add(inline);
      return inline;
    }
    const bool = take(/true|false/y);
    if (bool) return bool === 'true';
    const number = take(/[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y);
    if (number) return Number(number);
    return string();
  }

  let current: Table | undefined;
  let prefix = '';
  gap();
  while (pos < text.length) {
    const start = pos;
    if (take(/\[/y)) {
      const path = names();
      const size = path[0] === 'host' ? 1 : 2;
      if (!take(/\]/y)) invalid();
      if (path.length < size) throw new Error(`Invalid config.toml table [${header(path)}] at line ${line(start)}`);
      if (path[0] === 'workspace') path[1] = workspaceKey(path[1]);
      prefix = `config.${path.join('.')}`;
      offsets.set(prefix, start);
      if (declared.has(header(path))) throw new Error(`Duplicate table ${header(path)} at line ${line(start)}`);
      declared.add(header(path));
      current = descend(root, path);
      if (dotted.has(current)) invalid();
      spans.push({ section: header(path.slice(0, size)), start, end: pos });
    } else {
      if (!current) throw new Error(`unknown key ${quoted(names()[0])}`);
      assign(current, prefix);
    }
    spaces();
    take(/#[^\r\n]*/y);
    if (pos < text.length && !take(/\r?\n/y)) invalid();
    spans.at(-1)!.end = pos;
    gap();
  }
  const config = { host: {}, hub: {}, workspace: {}, ...root } as RuntimeConfig;
  // A setting that is gone: older files still name it. Delete this line in the first release after v0.3.0.
  delete (config.host as Table).heavy_load_threshold;
  function section(id: Section) {
    const name = header(parts(id));
    const selected = spans.filter(s => s.section === name);
    const raw = selected.map(s => text.slice(s.start, s.end)).join('');
    function replace(next: string) {
      if (!selected.length) return text + (text && !text.endsWith('\n') ? '\n' : '') + next;
      let result = '', offset = 0;
      for (const { start, end } of selected) {
        result += text.slice(offset, start) + (offset === 0 ? next : '');
        offset = end;
      }
      return result + text.slice(offset);
    }
    return { raw, replace };
  }
  return { config, section, lineOf };
}
