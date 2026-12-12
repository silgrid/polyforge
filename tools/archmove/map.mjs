import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path/posix';

export const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 << 20 });
export const read = path => readFileSync(path, 'utf8');
export const lines = text => text.split('\n').filter(line => line && !line.startsWith('#'));
export const tracked = () => new Set(git('ls-files', '-z').split('\0').filter(Boolean));
export const code = /\.[cm]?[jt]sx?$/;
export const table = 'tools/archmove/files.tsv';
export const rules = new Map();
for (const line of lines(read('.polyforge/arch.tsv'))) {
  const [name, glob, layer, allowed] = line.split('\t');
  if (!allowed || rules.has(name) || !glob.endsWith('/**')) throw Error(line);
  rules.set(name, { prefix: glob.slice(0, -2), layer: Number(layer), allowed: allowed.split(' ') });
}
for (const { allowed } of rules.values()) {
  for (const dep of allowed) {
    if (!['-', '*', 'ui-*'].includes(dep) && !rules.has(dep.split('/')[0])) throw Error(`unknown module: ${dep}`);
  }
}

export function owner(path) {
  for (const [name, { prefix }] of rules) if (path.startsWith(prefix)) return name;
  if (path.startsWith('internal/')) {
    const name = path.split('/')[1];
    return rules.has(name) ? name : 'apps';
  }
}

export function mapping(files) {
  const rows = [], old = new Map(), targets = new Map(), errors = [];
  for (const line of lines(read(table))) {
    const [source, module, lane, target, deletion] = line.split('\t');
    const row = { source, module, lane, target, deletion };
    if (!deletion || old.has(source) || targets.has(target) ||
        (lane === '-') !== (source === target) || (lane.startsWith('M') && owner(target) !== module)) {
      errors.push(`invalid mapping: ${line}`);
    }
    old.set(source, row);
    targets.set(target, row);
    rows.push(row);
  }
  for (const file of files) {
    if (old.has(file) || targets.has(file)) continue;
    if (/^(?:packages\/|apps\/(?:workstation|client)\/|webui\/|workflows\/)/.test(file) &&
        !(file.startsWith('packages/') && owner(file)) && !/^workflows\/[^/]+\/LANE\.md$/.test(file)) {
      errors.push(`unmapped: ${file}`);
    }
  }
  if (errors.length) throw Error(errors.join('\n'));
  const canonical = file => old.get(file)?.target ?? file;
  const moduleOf = file => old.get(file)?.module ?? owner(file);
  return { rows, old, targets, canonical, moduleOf };
}

export function workspaces(files) {
  const names = new Map();
  for (const path of files) {
    if (!/^(packages\/[^/]+|apps\/(?:workstation\/service|[^/]+))\/package\.json$/.test(path) || !existsSync(path)) continue;
    const { name, exports } = JSON.parse(read(path));
    if (!name) continue;
    names.set(name, dirname(path));
    if (!exports || typeof exports !== 'object') continue;
    for (const [key, entry] of Object.entries(exports)) {
      if (!key.startsWith('./') || key.includes('*')) continue;
      const target = typeof entry === 'string' ? entry : entry?.source ?? entry?.default;
      if (typeof target === 'string' && target.startsWith('./')) names.set(name + key.slice(1), target);
    }
  }
  return names;
}

export function resolveImport(file, spec, names, known) {
  let path;
  if (spec.startsWith('.')) path = join(dirname(file), spec);
  else {
    const match = /^(@polyforge\/([^/]+))(?:\/(.+))?$/.exec(spec);
    if (!match) return;
    const [, name, pkg, sub] = match;
    const root = names.get(name) ?? `packages/${pkg}`;
    if (sub && names.has(spec)) {
      const target = join(root, names.get(spec));
      if (known.has(target)) return target;
    }
    path = join(root, 'src', sub || 'index');
    if (sub && known.has(`${path}/index.ts`)) return `${path}/index.ts`;
  }
  if (known.has(path)) return path;
  if (/\.[cm]?js$/.test(path)) {
    const ts = path.replace(/js$/, 'ts');
    if (known.has(ts)) return ts;
  }
  for (const suffix of ['.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.js']) {
    if (known.has(path + suffix)) return path + suffix;
  }
  if (spec.startsWith('@polyforge/') && !code.test(path)) return path.endsWith('/index') ? `${path}.ts` : `${path}/index.ts`;
  return path;
}

export function relativePath(file, target) {
  const path = relative(dirname(file), target);
  return path.startsWith('.') ? path : './' + path;
}
