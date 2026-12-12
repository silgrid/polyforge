import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import ts from 'typescript';

const base = ts.findConfigFile(process.cwd(), ts.sys.fileExists, 'tsconfig.base.json');
assert.ok(base, 'run in the repository or a workspace');
export const root = dirname(base);
const operations = new Set<string>();
const modules = new Map<string, ts.SourceFile>();

// The station uses literal tests and anchored regexes, including optional groups of actions.
function expand(source: string): string[] {
  const group = /\((?:\?:)?([^()]+)\)(\?)?/.exec(source);
  if (!group) {
    assert.match(source, /^\/api\/[a-z0-9/{}-]+$/, `unhandled HTTP pattern: ${source}`);
    return [source];
  }
  const alternatives = group[1].includes('[') ? ['{id}'] : group[1].split('|');
  if (group[2]) alternatives.push('');
  return alternatives.flatMap(value => expand(source.replace(group[0], value)));
}

export function shape(path: string): string {
  return path.replace(/\{\w+\}/g, '{id}');
}

function record(path: string, methods: string, face = 'http') {
  assert.ok(methods, `no method selector found for ${path}`);
  for (const method of methods.split(' ')) operations.add(`${face} ${method} ${path}`);
}

function comparisons(node: ts.Node): string {
  const methods = new Set<string>();
  function visit(child: ts.Node) {
    if (ts.isBinaryExpression(child) && ts.isStringLiteral(child.right) && /^(req\.)?method$/.test(child.left.getText())) {
      methods.add(child.right.text);
    }
    ts.forEachChild(child, visit);
  }
  visit(node);
  return [...methods].join(' ');
}

// A shared matcher may serve several methods, selected by the captured action or an optional id.
function methodsFor(path: string, file: ts.SourceFile): string {
  const last = path.split('/').at(-1);
  switch (file.fileName) {
    case 'devices.ts':
      if (last === 'devices') return 'GET';
      if (last === '{id}') return 'DELETE';
      return last === 'pairing' ? 'POST DELETE' : 'POST';
    case 'butler.ts':
      if (last === 'butler') return 'GET';
      if (last === 'handbook') return 'GET PUT';
      return last === 'settings' ? 'PUT' : 'POST';
    case 'files.ts':
      if (last === 'file-entry') return 'POST PATCH DELETE';
      return last === 'file-text' ? 'PUT' : 'GET HEAD';
    case 'projects.ts': case 'users.ts':
      return path.split('/').length === 4 ? 'GET POST' : 'GET';
    case 'lane-analysis.ts': return last === '{id}' ? 'GET' : 'GET POST';
    case 'team-messages.ts':
      if (path.startsWith('/api/team-groups')) return last === '{id}' ? 'DELETE' : 'POST';
      return last === '{id}' ? 'GET' : last === 'read' ? 'POST' : 'GET POST';
    case 'work-items.ts':
      return last === 'prep' ? 'POST' : last === 'override' || last === 'work-items' ? 'GET POST' : 'GET';
    case 'workspaces.ts':
      if (last === 'workspaces') return 'GET PATCH';
      return last === 'binding' ? 'PUT' : last === 'projects' ? 'GET' : 'POST';
    case 'workflows.ts':
      if (last === '{id}') return 'GET DELETE';
      if (last === 'factory' || last === 'save') return 'GET POST';
      return last === 'workflows' || last === 'diff' ? 'GET' : 'POST';
    case 'station.ts':
      if (path.includes('/agent/')) return 'POST';
      if (path.endsWith('/sessions/{id}')) return 'GET DELETE PATCH';
      if (last === 'permissions' || last === 'worktree') return 'GET POST';
      if (['stop', 'detach', 'steer', 'uploads', 'delete'].includes(last!)) return 'POST';
      return 'GET';
    default: return comparisons(file);
  }
}

function patternPaths(node: ts.RegularExpressionLiteral, file: ts.SourceFile) {
  const pattern = node.text.replaceAll('\\/', '/');
  if (!pattern.startsWith('/^/api/')) return;
  assert.ok(pattern.endsWith('$/'), pattern);
  for (const path of expand(pattern.slice(2, -2))) {
    // The shared optional id is accepted only by the work item and task branches.
    if (/^\/api\/polyforge\/[^/]+\/\{id\}$/.test(path) && !/^\/api\/polyforge\/(work-items|tasks)\//.test(path)) continue;
    record(path, methodsFor(path, file));
  }
}

function literalPath(node: ts.StringLiteralLike, file: ts.SourceFile) {
  const value = node.text;
  if (value.startsWith('/api/') && !value.endsWith('/')) {
    if (file.fileName !== 'station.ts') return record(value, methodsFor(value, file));
    if (value.endsWith('/maintenance')) return record(value, comparisons(find(file, 'changeMaintenance')));
    const branch = ts.findAncestor(node, ts.isIfStatement);
    if (!branch || !ts.isIfStatement(branch)) return;
    const condition = branch.expression.getText();
    if (condition.includes('||') && condition.includes("'/api/settings/config'")) return;
    record(value, comparisons(branch.expression) || comparisons(branch.thenStatement));
  }
  if (value === '/api/workflow-analyses/' && ts.isPropertyAccessExpression(node.parent)) record(`${value}{id}`, 'GET');
  if (value.startsWith('/frame/') && ts.isBinaryExpression(node.parent)) record(value, comparisons(file), 'preview');
  if (value === '/files' || value === '/files/') {
    for (const face of ['http', 'preview']) record(`${value}${value.endsWith('/') ? '{path...}' : ''}`, 'GET HEAD', face);
  }
  if (value === '/app' || value === '/app/') record(`${value}${value.endsWith('/') ? '{path...}' : ''}`, 'GET HEAD');
  if (value === '/' && ts.isBinaryExpression(node.parent) && node.parent.left.getText() === 'path') record('/', 'GET HEAD');
  if (value === '/preview/' && ts.isCallExpression(node.parent)) {
    for (const face of ['http', 'preview']) record('/preview/{path...}', '* UPGRADE', face);
  }
}

function find(file: ts.SourceFile, name: string) {
  const found: ts.Node[] = [];
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found.push(node);
    if (ts.isVariableDeclaration(node) && node.name.getText() === name) found.push(node);
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.equal(found.length, 1, `${file.fileName}: ${name}`);
  return found[0];
}

export function declaration(file: string, name: string): string {
  const node = find(modules.get(file)!, name);
  return ts.isVariableDeclaration(node) ? `const ${node.getText()};` : node.getText();
}

function inspect(path: string) {
  const source = readFileSync(path, 'utf8');
  if (!/\/api(?:\\)?\/|\/frame\/|\/files\/|\/preview\//.test(source)) return;
  if (path.startsWith(join(root, 'packages')) && !/url\.pathname|streamRoute|isFilesPath|\bRouteHandler\b.*workspace-index|\bhandleResources\(|\bhandleDebug\(|\bcreateDevices\(/.test(source)) return;
  const file = ts.createSourceFile(basename(path), source, ts.ScriptTarget.Latest, true);
  modules.set(file.fileName, file);
  function visit(node: ts.Node) {
    if (ts.isRegularExpressionLiteral(node)) patternPaths(node, file);
    if (ts.isStringLiteralLike(node)) literalPath(node, file);
    ts.forEachChild(node, visit);
  }
  visit(file);
}

for (const file of globSync(['apps/workstation/service/*.ts', 'apps/station/src/**/*.ts', 'packages/*/src/**/*.ts'], { cwd: root })) {
  inspect(join(root, file));
}
export const httpPaths = [...operations];

// A fixture directory is not itself a second station. Require a binding when it starts mounting operations.
export function scenarioOperations(): string[] {
  const dir = join(root, 'tools/scenario');
  if (!existsSync(dir)) return [];
  const mounts = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(file => {
    if (!/\.[cm]?[jt]s$/.test(file) || /(?:^|\/)(test|fixtures|node_modules)\//.test(file)) return false;
    return /\b(?:registerRoute|STATION_ROUTES|OPS|assembleStation)\b/.test(readFileSync(join(dir, file), 'utf8'));
  });
  assert.deepEqual(mounts, [], 'bind the mounted scenario operations to their own reach matrix');
  return [];
}
