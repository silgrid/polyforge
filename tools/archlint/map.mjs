import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path/posix';

export const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 << 20 });
export const read = path => readFileSync(path, 'utf8');
export const lines = text => text.split('\n').filter(line => line && !line.startsWith('#'));
export const tracked = () => new Set(git('ls-files', '-z').split('\0').filter(Boolean));
export const code = /\.[cm]?[jt]sx?$/;
let typescript;
export function loadTs() {
  typescript ??= createRequire(import.meta.url)('typescript');
  return typescript;
}

export function parseSource(file, text, setParentNodes = false) {
  const ts = loadTs();
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, setParentNodes);
}

export const rules = new Map();
if (existsSync('.polyforge/arch.tsv')) {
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
}

const common = { api: 'contract', atomicfile: 'kernel', capsule: 'execution', crashpoint: 'kernel', machinesign: 'hub', secretpat: 'kernel' };

export function owner(path) {
  for (const [name, { prefix }] of rules) if (path.startsWith(prefix)) return name;
  if (path.startsWith('internal/')) {
    const [, name, dir] = path.split('/');
    if (name === 'common') return common[dir];
    return rules.has(name) ? name : 'apps';
  }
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
