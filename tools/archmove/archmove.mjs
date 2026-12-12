import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path/posix';
import { code, git, mapping, read, relativePath, resolveImport, tracked, workspaces } from './map.mjs';

const [lane, flag] = process.argv.slice(2);
if (!/^M(?:0[1-9]|1[0-2])$/.test(lane) || (flag && flag !== '--plan')) {
  throw Error('usage: node tools/archmove/archmove.mjs M01 [--plan]');
}
const files = tracked();
const { rows, old, targets } = mapping(files);
const selected = rows.filter(r => r.lane === lane);
if (!selected.length) throw Error(`no moves for ${lane}`);
if (flag) {
  for (const { source, target } of selected) console.log(`${source}\t${target}`);
  process.exit(0);
}
const names = workspaces(files);
const active = new Map();
const output = new Set(files);
const known = new Set(files);
for (const { source, target, lane: move } of rows) {
  if (!move.startsWith('M')) continue;
  known.add(source);
  if (move !== lane && !files.has(target)) continue;
  active.set(source, target);
  if (files.has(source)) {
    if (files.has(target) || existsSync(target)) throw Error(`occupied target: ${target}`);
    output.delete(source);
    output.add(target);
  }
  if (source.endsWith('/package.json')) {
    const path = files.has(source) ? source : target;
    if (existsSync(path)) names.set(JSON.parse(read(path)).name, dirname(source));
  }
}
const dest = path => active.get(path) ?? path;
const roots = new Map();
for (const [source, target] of active) {
  if (source.endsWith('/package.json')) roots.set(dirname(source), dirname(target));
}

// A directory literal is unambiguous only when every child has the same new prefix.
const prefixes = new Map();
for (const row of rows) {
  if (!/^(?:apps|packages)\//.test(row.source)) continue;
  const path = dest(row.source);
  for (let parent = dirname(row.source); parent.includes('/'); parent = dirname(parent)) {
    const tail = row.source.slice(parent.length);
    const prefix = path.endsWith(tail) ? path.slice(0, -tail.length) : null;
    if (!prefixes.has(parent)) prefixes.set(parent, prefix);
    else if (prefixes.get(parent) !== prefix) prefixes.set(parent, null);
  }
}
const literals = new Map([...prefixes].filter(([a, b]) => b && a !== b));
if (active.has('packages/harness/src/frame/index.ts')) literals.set('packages/harness', 'packages/session');
for (const pair of [...roots, ...active]) literals.set(...pair);
if (roots.has('apps/workstation/service')) literals.set('apps/workstation', 'apps/station');
function relocated(path) {
  for (let parent = path; parent !== '.' && parent !== '/'; parent = dirname(parent)) {
    const match = literals.get(parent);
    if (match) return match + path.slice(parent.length);
  }
  return path;
}

function paths(text) {
  const joined = /(['"`])(?:packages|apps)\1(?:\s*,\s*\1[\w./-]+\1)+/g;
  return text.replace(joined, (match, q) => {
    const parts = match.slice(1, -1).split(/['"`]\s*,\s*['"`]/);
    const path = parts.join('/');
    const next = relocated(path);
    if (next === path) return match;
    const sep = match.match(/,\s*/)[0];
    return next.split('/').map(p => q + p + q).join(sep);
  }).replace(/(?:apps|packages)\/[\w./-]+/g, path => {
    const tail = path.match(/[./]+$/)?.[0] ?? '';
    return relocated(path.slice(0, path.length - tail.length)) + tail;
  });
}

function rewriteScript(text, before, after) {
  const original = targets.get(after)?.source ?? before;
  const moving = before !== after;
  // The verb loader concatenates the directory and leaf at runtime. Only the index files matter here.
  if (original.endsWith('/kernel/command.ts')) {
    const dirs = new Set(rows.filter(r => /\/src\/verbs\/[^/]+\/index\.ts$/.test(r.source))
      .map(r => dirname(dirname(dest(r.source)))));
    if (dirs.size > 1) throw Error('computed verb imports need one verbs directory');
    if (dirs.size) text = text.replace(/(['"])\.\.\/verbs\/\1(?=\s*\+\s*dir\b)/g,
      (_, q) => q + relativePath(after, [...dirs][0]) + '/' + q);
  }
  const specifier = spec => {
    const target = resolveImport(before, spec, names, known);
    if (target && active.has(target)) return relativePath(after, dest(target));
    if (!spec.startsWith('.')) return spec;
    if (!moving && (output.has(target) || (target && literals.has(target) === false && prefixes.has(target)))) return spec;
    const oldTarget = resolveImport(original, spec, names, known);
    const path = target && known.has(target) ? target : oldTarget;
    if (!path || (!known.has(path) && !literals.has(path) && !prefixes.has(path))) return spec;
    const next = relocated(path);
    if (next === path && !moving && before === original) return spec;
    const newSpec = relativePath(after, next);
    if (newSpec === relativePath(before, target) && next === target) return spec;
    return newSpec + (spec.endsWith('/') && !newSpec.endsWith('/') ? '/' : '');
  };
  // Named namespace imports through the core barrel must become direct imports before it goes away.
  if (lane === 'M01') {
    text = text.replace(/^import (type )?\{([^{}]+)\} from ['"]@polyforge\/pf-core['"];?/gm, (_, type, bindings) =>
      bindings.split(',').map(x => x.trim()).filter(Boolean).map(binding => {
        const [name, alias] = binding.split(/\s+as\s+/);
        return `import ${type ?? ''}* as ${alias ?? name} from '@polyforge/pf-core/${name}';`;
      }).join('\n'));
    text = text.replace(/import\(['"]@polyforge\/pf-core['"]\)\.(\w+)/g, "import('@polyforge/pf-core/$1')");
  }
  // Rewrite only when a path names a tracked file or known directory. Other strings may be wire values.
  return text.replace(/(['"`])((?:\.\.?\/|@polyforge\/)[\w./-]+)\1/g, (match, q, spec) => q + specifier(spec) + q);
}

function updateManifest(text, file) {
  const manifest = JSON.parse(text);
  if (file === 'package.json' && manifest.workspaces) {
    for (const target of roots.values()) {
      if (target.startsWith('apps/') && !manifest.workspaces.includes(target)) manifest.workspaces.push(target);
    }
  }
  if (roots.has('packages/shared')) {
    if (file === 'packages/contract/package.json') manifest.name = '@polyforge/contract';
    if (manifest.dependencies?.['@polyforge/shared']) {
      manifest.dependencies['@polyforge/contract'] = manifest.dependencies['@polyforge/shared'];
      delete manifest.dependencies['@polyforge/shared'];
    }
  }
  if (lane === 'M09' && manifest.dependencies?.['@polyforge/harness']) delete manifest.dependencies['@polyforge/harness'];
  if (file === 'packages/pf-core/package.json' && lane === 'M01' && manifest.exports) delete manifest.exports['.'];
  if (file === 'apps/station/package.json' && manifest.scripts?.start) {
    manifest.scripts.start = manifest.scripts.start.replace(/ src\.ts$/, ' src/src.ts');
  }
  return JSON.stringify(manifest) === JSON.stringify(JSON.parse(text)) ? text : JSON.stringify(manifest, null, 2) + '\n';
}

function replace(path, text) {
  const temp = path + '.archmove';
  writeFileSync(temp, text, { mode: gitMode.get(path) ?? 0o644 });
  renameSync(temp, path);
}
const gitMode = new Map();
for (const line of git('ls-files', '--stage', '-z').split('\0')) {
  const path = line.split('\t')[1];
  if (path && line.startsWith('100755')) gitMode.set(dest(path), 0o755);
}
let moved = 0;
for (const { source, target } of selected) {
  if (!files.has(source)) continue;
  mkdirSync(dirname(target), { recursive: true });
  git('mv', '--', source, target);
  moved++;
}
const newPackages = new Set();
for (const { target } of selected) {
  if (target.startsWith('packages/')) newPackages.add(target.split('/')[1]);
}
for (const pkg of newPackages) {
  const dir = `packages/${pkg}`;
  const manifest = `${dir}/package.json`;
  if (!existsSync(manifest)) {
    replace(manifest, JSON.stringify({
      name: `@polyforge/${pkg}`, version: '0.0.0', private: true, type: 'module',
      scripts: { 'test:unit': 'node --conditions=source --test "test/**/*.test.ts"', typecheck: 'tsc -p tsconfig.json' },
    }, null, 2) + '\n');
    git('add', manifest);
  }
  const config = `${dir}/tsconfig.json`;
  if (!existsSync(config)) {
    replace(config, JSON.stringify({
      extends: '../../tsconfig.base.json', compilerOptions: { noEmit: true, allowImportingTsExtensions: true, types: ['node'] },
      include: ['src', 'test', 'scripts'],
    }, null, 2) + '\n');
    git('add', config);
  }
}

function gate(text) {
  return text.replace(/bash tools\/test-unit\.sh [^\n]*/g, line => {
    const parts = new Set(line.split(' '));
    if (lane === 'M09') parts.delete('packages/harness');
    for (const pkg of newPackages) parts.add(`packages/${pkg}`);
    return [...parts].join(' ');
  });
}

let changed = 0;
for (const file of files) {
  if (/^(?:tools\/arch(?:move|lint)\/|\.polyforge\/arch|docs\/upgrade\.md$|deploy\/|\.github\/|workflows\/|test\/testdata\/)/.test(file)) continue;
  if (/^(?:conformance\/)/.test(file) && !file.endsWith('.meta.json') && !file.endsWith('.go')) continue;
  if (!/\.(?:[cm]?[jt]sx?|json|go|py|sh|tsv|conf|md|yaml|yml|toml|swift|kt|html|mk)$|(?:^|\/)(?:Makefile|Dockerfile[^/]*)$/.test(file) && !/^tools\/(?:gate|release)\/(?:[^/]+\/)*[^/.]+$/.test(file)) continue;
  if (file.endsWith('package-lock.json') || old.get(file)?.deletion === lane) continue;
  const target = dest(file);
  if (!existsSync(target)) continue;
  const text = read(target);
  let next = code.test(file) ? rewriteScript(text, file, target) : text;
  next = paths(next);
  if (/^(?:package\.json|(?:packages|apps)\/[^/]+\/package\.json|apps\/workstation\/service\/package\.json)$/.test(target)) {
    next = updateManifest(next, target);
  }
  if (target === 'apps/station/tsconfig.json') next = next.replace('../../../tsconfig.base.json', '../../tsconfig.base.json');
  if (target === 'packages/contract/tsconfig.json') next = next.replace(/"types":\s*\[\]/, '"types": ["node"]');
  if (target === 'apps/station/bundle/build-station.mjs') {
    const entry = dest('apps/workstation/service/src.ts');
    next = next.replace(/export const service = resolve\((?:here, '\.\.', 'service'|repo, '[^']+')\)/,
      `export const service = resolve(repo, '${dirname(entry)}')`);
  }
  if (file === 'tools/gate/groups.tsv') next = gate(next);
  if (file === 'tools/gate/ci-coverage.tsv' && lane === 'M09') next = next.replaceAll('packages/harness', 'packages/session');
  if (next !== text) {
    replace(target, next);
    changed++;
  }
}
for (const row of rows) {
  if (row.deletion === lane && row.lane === '-' && files.has(row.source)) git('rm', '--', row.source);
}
console.log(`${lane}: ${moved} moved, ${changed} rewritten. Review the diff and refresh the npm lockfile.`);
