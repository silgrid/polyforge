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

export function planDeclarations(body: string, diagnostics: string[]) {
  const conf = declarations(body);
  const seen = new Set<string>();
  let full = false;
  const reject = (key: string) => {
    diagnostics.push(`invalid declaration: ${key}`);
    full = true;
  };
  const single = (key: string, value: string, valid: boolean) => {
    if (seen.has(key)) diagnostics.push(`conf ignores a second ${key}`);
    else if (!value) diagnostics.push(`conf rejects an empty ${key}`);
    else if (!valid) diagnostics.push(`conf rejects ${key} '${value}'`);
    else { seen.add(key); return true; }
    return false;
  };
  const relativePath = (v: string) => !!v && !/\s|^\/|(?:^|\/)\.\.(?:\/|$)/.test(v);
  const substitution = /^(?:\$\(|`)/;
  const accepted = conf.lines.filter(([key, value]) => {
    let keep = true;
    switch (key) {
      case 'stack': keep = single(key, value, ['npm', 'python', 'go', 'rust', 'none'].includes(value)); break;
      case 'audit_prod_level': keep = single(key, value, ['low', 'moderate'].includes(value)); break;
      case 'e2e_start_threshold': keep = single(key, value, /^\d+$/.test(value) && Number(value) > 0 && Number.isSafeInteger(Number(value))); break;
      case 'e2e_start_prefix': keep = single(key, value, !substitution.test(value)); break;
      case 'e2e_runner':
        keep = single(key, value, !substitution.test(value));
        if (!keep) reject(key);
        break;
      case 'smoke_suite': case 'suite_glob':
        keep = relativePath(value);
        if (!keep) reject(key);
        break;
      case 'e2e_map': {
        const parts = value.split('=');
        keep = parts.length === 2 && parts.every(relativePath);
        if (!keep) reject(key);
        break;
      }
      case 'check': case 'release_check': case 'check_capability': case 'check_timeout': case 'check_requires_cmd': case 'check_requires_env': case 'report': case 'heavy': case 'exclusive': case 'host': {
        const name = value.split('|')[0];
        if (/^audit(?:-|$)/.test(name)) {
          diagnostics.push(key === 'check' || key === 'release_check'
            ? `conf rejects check name '${name}' (reserved for the engine's dependency-audit gate)`
            : `conf ignores ${key} for '${name}'`);
          keep = false;
        }
        break;
      }
      case 'fast_gate': case 'full_command': case 'scoped_command': case 'go_harness': case 'forced_full':
      case 'exclude': case 'module_root': case 'group': break;
      default:
        if (!/^(?:component|epic_(?:files|units|components)|env_(?:tool|umask)|host_requires|handoff_(?:rule|rule_off|check|exempt)|golden_path|relax_path|test_glob|not_runnable_rule|base_setup|runner|rerun|full_parallel)$/.test(key)) {
          diagnostics.push(`conf ignores unknown key ${key}`);
        }
        return true;
    }
    return keep;
  });
  conf.lines.splice(0, conf.lines.length, ...accepted);
  return { conf, full };
}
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
  const module = /^module\s+["`]?([^\s"`]+)/m.exec(text(root, 'go.mod'))?.[1];
  if (!module) { s.full = true; s.diagnostics.push('cannot read go.mod'); }
  const packages = new Set<string>();
  const available = new Set(files.filter(f => f.endsWith('.go')).map(dirname));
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
      if (module) for (const [, block] of body.matchAll(/^\s*import\s+(\([^)]*\)|[^\n]+)/gm)) {
        for (const [, imp] of block.matchAll(/(?:^|[\s(])["`]([^"`\n]+)["`]/g)) {
          if (imp !== module && !imp.startsWith(module + '/')) continue;
          const dep = imp === module ? '.' : imp.slice(module.length + 1);
          if (!available.has(dep)) {
            s.full = true;
            s.diagnostics.push(`go list failed: no required module provides package ${imp}; falling back to the full tier`);
          }
          edge(reverse, dep, dir);
        }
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
  const owners = new Set<string>();
  for (const path of paths) {
    if (doc(path)) continue;
    let dir = dirname(path);
    while (!available.has(dir) && dir !== '.') dir = dirname(dir);
    if (packages.has(dir)) owners.add(dir);
  }
  const dirs = closure([...owners], reverse).filter(d => packages.has(d));
  const pkg = (dir: string) => dir === '.' ? '.' : `./${dir}`;
  const cmd = 'GOWORK=off go test -count=1';
  const commands = dirs.length ? [`${cmd} ${dirs.map(pkg).join(' ')}`] : [];
  for (const [d, names] of tests) if (!dirs.includes(d)) commands.push(`${cmd} -run '^(${[...names].sort().join('|')})$' ${pkg(d)}`);
  if (acceptance.size) commands.push(`E2E_RUN='^(${[...acceptance].sort().join('|')})$' sh ${harness}`);
  return commands;
}

export function suites(s: Scope, scripts: Record<string, string>) {
  const { stack, conf, files, root, paths } = s;
  const defaults = stack === 'npm' ? /^e2e\/[^/]*\.mjs$/ : stack === 'python' ? /^(tests\/)?e2e\/(.*\/)?(test_.*|.*_test)\.py$/ : /^tests\/[^/]+\.rs$/;
  const patterns = conf.all('suite_glob');
  const runner = conf.one('e2e_runner');
  const words = runner?.split(/\s+/) ?? [];
  if (['npm', 'pnpm', 'yarn'].includes(words[0]) && words[1] === 'run') words.push(...(scripts[words[2]] ?? '').split(/\s+/));
  const targets = new Set(words.map(word => word.replace(/^\.\//, '')));
  const candidates = files.filter(f => !targets.has(f) && (patterns.length ? patterns.some(g => matches(g, f)) : defaults.test(f)));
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
  const coverage = new Map<string, string[]>();
  for (const line of conf.all('e2e_map')) {
    const [pattern, file] = line.split('=');
    if (!candidates.includes(file)) { s.full = true; s.diagnostics.push(`carries: invalid e2e_map ${line}`); }
    else coverage.set(file, [...coverage.get(file) ?? [], pattern]);
  }
  for (const file of candidates) {
    if (coverage.has(file)) continue;
    const patterns = globs(file, s, !edges.has(file));
    if (patterns.length || !edges.has(file)) coverage.set(file, patterns);
  }
  const all = [...coverage.keys()].sort();
  const selected = new Set<string>();
  const uncovered: string[] = [];
  for (const path of paths) {
    const imported = closure([path], edges);
    const hit = all.filter(f => imported.includes(f) || coverage.get(f)!.some(g => matches(g, path)));
    for (const item of hit) selected.add(item);
    if (all.length && !hit.length && !doc(path)) uncovered.push(path);
  }
  const smoke = conf.all('smoke_suite');
  if (smoke.some(f => !all.includes(f))) { s.full = true; s.diagnostics.push('carries: invalid smoke_suite'); }
  for (const path of uncovered) {
    s.diagnostics.push(`carries: changed path ${path} is covered by no carries: declaration`);
    if (!smoke.length) s.full = true;
  }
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
    const manifest = text(root, 'Cargo.toml').split(/^\s*\[package\]\s*$/m)[1]?.split(/^\s*\[/m)[0];
    const crate = /^\s*name\s*=\s*['"]([\w-]+)['"]/m.exec(manifest ?? '')?.[1].replaceAll('-', '_');
    const filters = { lib: new Set<string>(), bins: new Set<string>() };
    for (const file of paths.filter(f => f.endsWith('.rs') && !f.startsWith('tests/'))) {
      const affected = closure([file], uses);
      const tests = affected.filter(f => /#\[(test|cfg\(test\))\]/.test(source.get(f) ?? ''));
      const external = crate && modules.some(f => f.startsWith('tests/') && affected.some(mod =>
        new RegExp(`\\b${crate}::${modPath(mod)}\\b`).test(source.get(f)!)));
      if (file === 'src/lib.rs' || file === 'src/main.rs' || (!lib.includes(file) && !bin.includes(file)) || (!tests.length && !external)) {
        s.full = true;
        s.diagnostics.push(`Cannot narrow Rust tests for ${file}`);
      } else for (const test of tests) filters[lib.includes(file) ? 'lib' : 'bins'].add(modPath(test) + '::');
    }
    for (const [kind, names] of Object.entries(filters)) if (names.size) result.push(`cargo test --${kind} -- ${[...names].sort().join(' ')}`);
  }
  return result;
}
