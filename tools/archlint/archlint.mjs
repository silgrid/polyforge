import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { builtinModules } from 'node:module';
import ts from 'typescript';
import { read, tracked, mapping, workspaces, resolveImport, code, rules, owner } from '../archmove/map.mjs';

const files = tracked();
const { canonical, moduleOf } = mapping(files);
const names = workspaces(files);
const violations = new Set();
const copies = new Map();
const edges = new Map();
const metrics = new Map();
const note = (...fields) => violations.add(fields.join('\t'));
if (existsSync('.polyforge/arch-pending.tsv')) note('retired', '.polyforge/arch-pending.tsv');
const part = path => path.match(/\/(model|service|store)(?:\/|\.)/)?.[1];
const root = path => path.split('/').slice(0, 2).join('/');
const id = /(?:^Test|\b)(?:PF|W|D|C|A|M|R|B|G|S|I|N|T|L|H|K|E)\d+(?=[A-Z]|\b|_|[a-d]\b)|(?:polyforge)?#\d+|\b(?:lane|车道)[ -]?[a-z]+\d+/i;

function named(file, name) {
  if (id.test(name)) note('name', file, JSON.stringify(name));
}

function checkEdge(file, path, go = false, spec = '') {
  const from = canonical(file), to = canonical(path);
  const a = moduleOf(file), b = moduleOf(path);
  if (!rules.has(a)) return;
  const model = part(from) === 'model';
  if (path.startsWith('node:') || builtinModules.includes(path)) {
    if (model) note('model', from, path);
    if (a !== 'apps' && /^(?:node:)?https?$/.test(path)) note('http', from, path);
    return;
  }
  if (model && ['service', 'store'].includes(part(to))) note('model', from, to);
  if (part(from) === 'store' && part(to) === 'service') note('store', from, to);
  if (!b || b === 'repo') return;
  const sub = /^@polyforge\/ui\/([a-z-]+(?:\/[a-z-]+)*)$/.exec(spec)?.[1];
  const uiEntry = sub && b === `ui-${sub.split('/')[0]}` && names.get(spec) === `./src/${sub}/index.ts`
    && to === `packages/ui/src/${sub}/index.ts` && files.has(to);
  const pkg = /^@polyforge\/([a-z][a-z0-9-]*)\/model$/.exec(spec)?.[1];
  const modelEntry = pkg && b === pkg && rules.get(a).allowed.includes(`${pkg}/model`)
    && names.get(spec) === './src/model/index.ts' && to === `packages/${pkg}/src/model/index.ts` && files.has(to);
  if (!go && !uiEntry && !modelEntry && root(from) !== root(to) && to.startsWith('packages/') && !/^packages\/[^/]+\/(?:src\/)?index\.[cm]?[jt]sx?$/.test(to)) {
    note('deep', from, to);
  }
  // Apps assemble; an application's production code (its src tree) imports
  // no other application — test harnesses and build scripts boot the apps they
  // test — and another package's src is reached through its name or its
  // declared exports, never by a relative path.
  if (/^apps\/[^/]+\/src\//.test(from) && to.startsWith('apps/') && root(from) !== root(to)) note('app', from, to);
  if (spec.startsWith('.') && root(from) !== root(to)
      && /^(?:apps|packages)\//.test(from) && /^packages\/[^/]+\/src\//.test(to)) note('relative', from, to);
  if (a === b) return;
  const { allowed, layer } = rules.get(a);
  const info = [a, from, b, to];
  if (!edges.has(a)) edges.set(a, []);
  edges.get(a).push(info);
  if (allowed.includes('*') || allowed.includes(b) || (layer > 0 && rules.get(b)?.layer === 0)) return;
  if (allowed.includes('ui-*') && b.startsWith('ui-')) return;
  if (allowed.includes(`${b}/model`) && (part(to) === 'model' || /\/src\/index\.ts$/.test(to))) return;
  note('edge', ...info);
}

function scanScript(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const dest = canonical(file);
  const test = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:spec|test)\./.test(file);
  function visit(node) {
    let literal;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) literal = node.moduleSpecifier;
    const bindings = node.importClause?.namedBindings;
    if (literal?.text === '@polyforge/pf-core' && bindings && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements) {
        const name = (item.propertyName ?? item.name).text;
        checkEdge(file, resolveImport(file, `${literal.text}/${name}`, names, files));
      }
      return;
    }
    if (ts.isImportTypeNode(node)) literal = node.argument.literal;
    if (ts.isExternalModuleReference(node)) literal = node.expression;
    if (ts.isCallExpression(node)) {
      const call = node.expression;
      if (call.kind === ts.SyntaxKind.ImportKeyword || call.text === 'require') literal = node.arguments[0];
      if (test && /^(?:(?:t\.)?test|it|describe|suite)(?:\.(?:only|skip|todo|fixme|describe|serial|parallel))*$/.test(call.getText(source))) {
        const name = node.arguments[0];
        if (name && (ts.isStringLiteralLike(name) || ts.isTemplateExpression(name))) named(dest, name.getText(source));
      }
    }
    if (literal && ts.isStringLiteralLike(literal)) {
      let spec = literal.text;
      if (spec === '@polyforge/pf-core' && ts.isImportTypeNode(node) && node.qualifier) {
        spec += '/' + node.qualifier.getText(source).split('.')[0];
      }
      checkEdge(file, resolveImport(file, spec, names, files) ?? spec, false, spec);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function scanGo(file, text) {
  if (file.endsWith('_test.go')) {
    for (const [, name] of text.matchAll(/^func\s+(Test\w+)\s*\(/gm)) named(file, name);
    for (const [, name] of text.matchAll(/\bt\.Run\(\s*"([^"\n]+)"/g)) named(file, name);
  } else if (file.startsWith('internal/')) {
    for (const [block] of text.matchAll(/^import\s+(?:\([^)]*\)|[^\n]+)/gm)) {
      for (const [, path] of block.replace(/\/\/.*$/gm, '').matchAll(/["`](?:[^"`]*\/)?(internal\/[^"`]+)["`]/g)) {
        checkEdge(file, path + '/', true);
      }
    }
  }
}

for (const file of files) {
  if (!/\.(?:[cm]?[jt]sx?|go|py|swift|kt|sh|css)$/.test(file) || !existsSync(file)) continue;
  const text = read(file);
  if (!text || file.includes('/testdata/')) continue;
  const dest = canonical(file);
  const hash = createHash('sha256').update(text).digest('hex');
  const matches = copies.get(hash) ?? [];
  for (const other of matches) note('duplicate', ...[other, dest].sort());
  matches.push(dest);
  copies.set(hash, matches);
  if (file.endsWith('.go')) scanGo(file, text);
  if (code.test(file)) scanScript(file, text);
  if (file.endsWith('.py')) {
    for (const [, name] of text.matchAll(/^\s*def\s+test_(\w+)\(/gm)) named(file, name);
  }
  const module = moduleOf(file);
  if (rules.has(module)) {
    const m = metrics.get(module) ?? { lines: 0, roots: new Set() };
    m.lines += text.split('\n').length - 1;
    m.roots.add(root(file));
    metrics.set(module, m);
  }
}
for (const [a, imports] of edges) {
  for (const info of imports) {
    const b = info[2];
    if (rules.get(a).layer === rules.get(b)?.layer && edges.get(b)?.some(([, , target]) => target === a)) note('cycle', ...info);
  }
}

function print(rows) {
  return [...rows].sort().map(row => row + '\n').join('');
}

switch (process.argv[2]) {
  case '--list': process.stdout.write(print(violations)); break;
  case '--report':
    console.log('module\tlines\troots\tedges');
    for (const [name, { lines, roots }] of metrics) console.log([name, lines, roots.size, edges.get(name)?.length ?? 0].join('\t'));
    break;
  case undefined:
    if (violations.size) {
      process.stderr.write(print(violations));
      process.exitCode = 1;
    } else console.log(`archlint: ${files.size} tracked files, 0 pending`);
    break;
  default: throw Error('usage: archlint.mjs [--list|--report]');
}
