import { basename, dirname, join, normalize } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

export function matches(pattern: string, value: string) {
  const source = pattern.replace(/[.+^${}()|\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.').replaceAll('[!', '[^');
  return new RegExp(`^${source}$`).test(value);
}
export function carries(text: string) {
  const globs = new Set<string>();
  for (const line of text.slice(0, 65536).split('\n')) {
    if (!line.trim()) continue;
    const m = /^\s*(?:\/{2,}|#+)!?\s*(.*)/.exec(line);
    if (!m) break;
    if (!/^carries(?:[^\w-]|$)/.test(m[1])) continue;
    const value = /^carries\s*:(.*)/.exec(m[1])?.[1].split(/[\s,]+/).filter(Boolean);
    if (!value?.length) throw new Error('malformed carries');
    for (const pattern of value) globs.add(pattern);
  }
  return [...globs];
}
export function declarations(text: string) {
  const lines: [string, string][] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*([a-z_0-9]+)=(.*)/.exec(line);
    if (m) lines.push([m[1], m[2].trim()]);
  }
  const all = (key: string) => lines.filter(([k]) => key === k).map(([, v]) => v);
  const one = (key: string) => all(key)[0];
  return { lines, all, one };
}
export type Declarations = ReturnType<typeof declarations>;
export type Scope = {
  root: string; files: string[]; paths: string[]; conf: Declarations; stack: string;
  diagnostics: string[]; full: boolean;
};
export function text(root: string, file: string) {
  return existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : '';
}
export const doc = (f: string) => /^(?:docs?\/|README|LICENSE|CHANGELOG)|\.(?:md|rst|txt)$/i.test(f);
function closure(initial: string[], edges: Map<string, Set<string>>) {
  const seen = new Set(initial);
  for (const item of seen) for (const next of edges.get(item) ?? []) seen.add(next);
  return [...seen].sort();
}
function edge(edges: Map<string, Set<string>>, from: string, to: string) {
  if (!edges.has(from)) edges.set(from, new Set());
  edges.get(from)!.add(to);
}
function globs(file: string, s: Scope, required = true) {
  try {
    const list = carries(text(s.root, file));
    if (list.length || !required) return list;
  } catch { /* An invalid declaration invalidates the selection, not the full tail. */ }
  s.diagnostics.push(`carries: missing or malformed in ${file}`);
  s.full = true;
  return [];
}
export function goScope(s: Scope) {
  const { files, conf, root, paths } = s;
  const harness = conf.one('go_harness');
  const module = /^module\s+([^\s]+)/m.exec(text(root, 'go.mod'))?.[1];
  if (!module) { s.full = true; s.diagnostics.push('cannot read go.mod'); }
  const packages = new Set<string>();
  const reverse = new Map<string, Set<string>>();
  const tests = new Map<string, Set<string>>();
  const acceptance = new Set<string>();
  for (const file of files.filter(f => f.endsWith('.go'))) {
    const dir = dirname(file);
    const body = text(root, file);
    const test = file.endsWith('_test.go');
    const e2e = harness && (dir === dirname(harness) || dir.startsWith(dirname(harness) + '/'));
    if (!e2e) {
      packages.add(dir);
      for (const [, imp] of body.matchAll(/^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"]+)"/gm)) {
        if (imp.startsWith(module + '/')) edge(reverse, imp.slice(module!.length + 1), dir);
        if (imp === module) edge(reverse, '.', dir);
      }
    }
    if (!test) continue;
    const patterns = e2e ? globs(file, s, false) : [];
    if (!paths.some(p => body.includes(p) || patterns.some(g => matches(g, p)))) continue;
    for (const [, name] of body.matchAll(/^func\s+(Test[A-Za-z0-9_]+)\s*\(/gm)) {
      if (e2e) acceptance.add(name);
      else edge(tests, dir, name);
    }
  }
  const dirs = closure(paths.filter(p => !doc(p)).map(dirname), reverse).filter(d => packages.has(d));
  const pkg = (dir: string) => dir === '.' ? '.' : `./${dir}`;
  const cmd = 'GOWORK=off go test -count=1';
  const commands = dirs.length ? [`${cmd} ${dirs.map(pkg).join(' ')}`] : [];
  for (const [d, names] of tests) if (!dirs.includes(d)) commands.push(`${cmd} -run '^(${[...names].sort().join('|')})$' ${pkg(d)}`);
  if (acceptance.size) commands.push(`E2E_RUN='^(${[...acceptance].sort().join('|')})$' sh ${harness}`);
  return commands;
}

export function suites(s: Scope) {
  const { stack, conf, files, root, paths } = s;
  const defaults = stack === 'npm' ? /^e2e\/[^/]*\.mjs$/ : stack === 'python' ? /^(tests\/)?e2e\/(.*\/)?(test_.*|.*_test)\.py$/ : /^tests\/[^/]+\.rs$/;
  const patterns = conf.all('suite_glob');
  const candidates = files.filter(f => patterns.length ? patterns.some(g => matches(g, f)) : defaults.test(f));
  const edges = new Map<string, Set<string>>();
  const visited = new Set<string>();
  function scan(f: string) {
    if (visited.has(f)) return;
    visited.add(f);
    const body = text(root, f);
    const imports = stack === 'npm' ? body.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)['"](\.[^'"]+)['"]/g)
      : stack === 'python' ? body.matchAll(/^\s*(?:from|import)\s+([.\w]+)/gm) : body.matchAll(/^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm);
    for (const [, ref] of imports) {
      const local = stack === 'python' ? ref.replace(/^\./, '').replaceAll('.', '/') : ref;
      const name = [normalize(join(dirname(f), local)), local].flatMap(n => [n, n + '.mjs', n + '.js', n + '.py', n + '.rs', n + '/mod.rs']).find(n => files.includes(n));
      if (name) { edge(edges, name, f); scan(name); }
      else if (stack === 'npm' || ref.startsWith('.')) { s.full = true; s.diagnostics.push(`carries: unresolved ${f} -> ${ref}`); }
    }
  }
  for (const file of candidates) scan(file);
  const runner = conf.one('e2e_runner');
  const all = candidates.filter(f => !edges.has(f) && !runner?.split(/\s+/).includes(f));
  const coverage = new Map(all.map(f => [f, globs(f, s)]));
  for (const line of conf.all('e2e_map')) {
    const [pattern, file, extra] = line.split('=');
    if (!coverage.has(file) || !pattern || extra !== undefined) { s.full = true; s.diagnostics.push(`carries: invalid e2e_map ${line}`); }
    else coverage.get(file)!.push(pattern);
  }
  const selected = new Set<string>();
  const uncovered: string[] = [];
  for (const path of paths) {
    const imported = closure([path], edges);
    const hit = all.filter(f => imported.includes(f) || coverage.get(f)!.some(g => matches(g, path)));
    for (const item of hit) selected.add(item);
    if (!hit.length && !doc(path)) uncovered.push(path);
  }
  const smoke = conf.all('smoke_suite');
  if (smoke.some(f => !all.includes(f))) { s.full = true; s.diagnostics.push('carries: invalid smoke_suite'); }
  function commands(names: string[], light: boolean) {
    if (!names.length) return [];
    const threshold = Number(conf.one('e2e_start_threshold'));
    const prefix = light && names.length > threshold && conf.one('e2e_start_prefix');
    if (runner) return [`${prefix ? prefix + ' ' : ''}${runner} ${names.join(' ')}`];
    return names.map(f => stack === 'npm' ? `node ${f}` : stack === 'python' ? `pytest ${f}` : `cargo test --test ${basename(f, '.rs')}`);
  }
  return { all, selected: [...selected].sort(), uncovered, smoke, commands };
}

export function sourceTests(s: Scope) {
  const { paths, stack, files, root } = s;
  const result: string[] = [];
  if (stack === 'python') {
    const modules = files.filter(f => f.endsWith('.py'));
    const edges = new Map<string, Set<string>>();
    for (const file of modules) {
      for (const [, mod] of text(root, file).matchAll(/^\s*(?:import|from)\s+([\w.]+)/gm)) {
        const suffix = mod.replace(/^\./, '').replaceAll('.', '/') + '.py';
        for (const source of modules) if (source === suffix || source.endsWith('/' + suffix)) edge(edges, source, file);
      }
    }
    const isTest = (f: string) => modules.includes(f) && /(^|\/)(test_.*|.*_test)\.py$/.test(f);
    for (const path of paths.filter(f => f.endsWith('.py'))) {
      if (!closure([path], edges).some(isTest)) {
        s.full = true;
        s.diagnostics.push(`No Python test reaches ${path}`);
      }
    }
    const tests = closure(paths, edges).filter(f => isTest(f) && !/(^|\/)e2e\//.test(f));
    if (tests.length) result.push(`pytest ${tests.join(' ')}`);
  }
  if (stack === 'rust') {
    const modules = files.filter(f => f.endsWith('.rs'));
    const source = new Map(modules.map(f => [f, text(root, f)]));
    const tree = new Map<string, Set<string>>();
    const uses = new Map<string, Set<string>>();
    const modPath = (f: string) => f.replace(/^src\//, '').replace(/(?:\/mod)?\.rs$/, '').replaceAll('/', '::');
    for (const [file, body] of source) {
      const base = /\/(lib|main|mod)\.rs$/.test(file) ? dirname(file) : file.slice(0, -3);
      for (const [, name] of body.matchAll(/\bmod\s+(\w+)\s*;/g)) {
        const child = [join(base, name + '.rs'), join(base, name, 'mod.rs')].find(f => source.has(f));
        if (child) edge(tree, file, child);
        else { s.full = true; s.diagnostics.push(`Missing module ${name}`); }
      }
      for (const mod of modules) if (body.includes(`crate::${modPath(mod)}`)) edge(uses, mod, file);
    }
    const lib = closure(['src/lib.rs'], tree), bin = closure(['src/main.rs'], tree);
    const filters = { lib: new Set<string>(), bins: new Set<string>() };
    for (const file of paths.filter(f => f.endsWith('.rs') && !f.startsWith('tests/'))) {
      const tests = closure([file], uses).filter(f => /#\[(test|cfg\(test\))\]/.test(source.get(f) ?? ''));
      if (file === 'src/lib.rs' || file === 'src/main.rs' || (!lib.includes(file) && !bin.includes(file)) || !tests.length) {
        s.full = true;
        s.diagnostics.push(`Cannot narrow Rust tests for ${file}`);
      } else for (const test of tests) filters[lib.includes(file) ? 'lib' : 'bins'].add(modPath(test) + '::');
    }
    for (const [kind, names] of Object.entries(filters)) if (names.size) result.push(`cargo test --${kind} -- ${[...names].sort().join(' ')}`);
  }
  return result;
}
