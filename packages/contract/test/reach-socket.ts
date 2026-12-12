import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { root } from './reach-paths.ts';
import ts from 'typescript';
import type { Principal, Row } from './reach-rows.ts';

// Read declarations as contract inputs, without loading the station or its domain dependencies.
function source(path: string) {
  const text = readFileSync(join(root, path), 'utf8');
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}

function declarations(path: string, names: string[]) {
  const file = source(path);
  return names.map(name => {
    for (const node of file.statements) {
      if (ts.isFunctionDeclaration(node) && node.name?.text === name) return node.getText().replace(/^export /, '');
      if (ts.isVariableStatement(node) && node.declarationList.declarations[0].name.getText() === name) {
        return node.getText().replace(/^export /, '');
      }
    }
    throw new Error(`${path}: missing ${name}`);
  }).join('\n');
}

function evaluate(text: string, result: string, bindings: Record<string, unknown> = {}) {
  const { outputText } = ts.transpileModule(`(() => { ${text}\nreturn ${result}; })()`, {
    compilerOptions: { target: ts.ScriptTarget.ES2024 },
  });
  return runInNewContext(outputText, bindings);
}

interface Route {
  method: string;
  path: string;
  scope: 'host' | 'cell';
  handler: string;
}

function table(path: string, name: string): Route[] {
  const file = source(path);
  const rows: Route[] = [];
  function visit(node: ts.Node) {
    if (ts.isObjectLiteralExpression(node)) {
      const fields = new Map(node.properties.filter(ts.isPropertyAssignment).map(p => [p.name.getText(), p.initializer]));
      const literal = (field: string) => {
        const value = fields.get(field);
        assert.ok(value && ts.isStringLiteral(value), `${name}: ${field}`);
        return value.text;
      };
      const scope = literal('scope');
      assert.ok(scope === 'host' || scope === 'cell');
      rows.push({ method: literal('method'), path: literal('path'), scope, handler: fields.get('handler')!.getText() });
      return;
    }
    if (ts.isCallExpression(node) && node.expression.getText() === 'faceRoute') {
      const [method, path, handler] = node.arguments;
      assert.ok(ts.isStringLiteral(method) && ts.isStringLiteral(path));
      rows.push({ method: method.text, path: path.text, scope: 'cell', handler: handler.getText() });
      return;
    }
    ts.forEachChild(node, visit);
  }
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const decl = statement.declarationList.declarations[0];
    if (decl.name.getText() === name) visit(decl.initializer!);
  }
  assert.ok(rows.length, name);
  return rows;
}

const socket: Route[] = evaluate(declarations('packages/pf-station/src/engine/station.ts', ['STATION_ROUTES']), 'STATION_ROUTES', {
  CELLS_ROUTES: table('packages/pf-station/src/cells/index.ts', 'CELLS_ROUTES'),
  JOBS_ROUTES: table('packages/pf-station/src/jobs/index.ts', 'JOBS_ROUTES'),
  WATCH_ROUTES: table('packages/pf-station/src/watch/index.ts', 'WATCH_ROUTES'),
  STEP_ROUTES: table('packages/pf-station/src/step/index.ts', 'STEP_ROUTES'),
  ANALYSIS_ROUTES: table('packages/pf-station/src/analysis/index.ts', 'ANALYSIS_ROUTES'),
  PULL_ROUTES: table('packages/pf-station/src/engine/pull.ts', 'PULL_ROUTES'),
  ENVS_ROUTES: table('packages/pf-station/src/envs/routes.ts', 'ENVS_ROUTES'),
  ENGINE_ROUTES: table('packages/pf-station/src/engine/status.ts', 'ENGINE_ROUTES'),
});
export const socketPaths = socket.map(r => `${r.method || '*'} ${r.path}`);

const forbidden = Symbol('forbidden');
const missing = Symbol('missing');
const guard = evaluate(declarations('packages/pf-station/src/guard/index.ts', [
  'STEP_CALL_PATH', 'TASK_ANALYSIS_WRITE_PATH', 'identify', 'guardRefusal', 'taskOriginRefusal',
  'stepOriginRefusal', 'agentRefusal', 'stepCaller', 'taskCaller',
]), '({identify, guardRefusal, agentRefusal, stepOriginRefusal})', {
  ERROR_CODES: { ErrDaemonForbidden: forbidden }, PfError: class {
    code: symbol;
    constructor(code: symbol) { this.code = code; }
  },
});
const router = source('packages/pf-station/src/routes/index.ts');
const userOnly = router.statements.filter(ts.isClassDeclaration).flatMap(cls => cls.members.filter(ts.isMethodDeclaration))
  .find(method => method.name.getText() === 'registerRoute');
assert.ok(userOnly);
const policy = userOnly.getText().match(/userOnly:\s*([^}]+)}/);
assert.ok(policy);
const hostOnly = evaluate('', `(scope, method, path) => ${policy[1]}`);

// Stop at the first domain dependency after each handler's own identity check.
const entered = Symbol('entered');
const stop = () => { throw entered; };
const handlers = evaluate([
  declarations('packages/pf-station/src/analysis/tasks.ts', ['taskProject', 'taskSearchRoute', 'taskMemoryRoute']),
  declarations('packages/pf-station/src/analysis/analysis_write.ts', ['taskAnalysisWriteRoute']),
  declarations('packages/pf-station/src/analysis/workitems_route.ts', ['taskWorkItemsRoute']),
  declarations('packages/pf-station/src/analysis/lane_analysis.ts', ['userOnly', 'laneAnalysisShowRoute', 'laneAnalysisListRoute']),
  declarations('packages/pf-station/src/envs/routes.ts', ['agentRefused', 'listRoute', 'showRoute']),
  declarations('packages/pf-station/src/step/stepmem.ts', ['notStep', 'stepCaller']),
  declarations('packages/pf-station/src/step/stepcall.ts', ['stepCallHandler']),
  declarations('packages/pf-station/src/watch/progresslookup.ts', ['artifactRoute']),
  declarations('packages/pf-station/src/watch/transcript.ts', ['transcriptRoute']),
].join('\n'), `({
  taskSearchRoute, taskMemoryRoute, taskAnalysisWriteRoute, taskWorkItemsRoute, laneAnalysisShowRoute, laneAnalysisListRoute,
  listRoute: listRoute(deps), showRoute: showRoute(deps), stepCallHandler: stepCallHandler(deps),
  artifactRoute: artifactRoute(deps), transcriptRoute: transcriptRoute(deps),
})`, {
  ...guard, ERROR_CODES: { ErrDaemonForbidden: forbidden, ErrDaemonNotFound: missing }, answerError: (code: symbol) => code,
  answerErrorOf: (error: unknown) => { throw error; }, StateRunning: 'running',
  deps: { context: stop, cell: () => ({ info: stop }) }, defaultDriverReadings: () => ({}), CapsuleLocks: class {},
  STEP_CALL_PATH: '/step/call', queryValues: stop, queryGet: stop, parseTranscriptQuery: stop,
  URLSearchParams: class { constructor() { stop(); } },
  idPattern: { test: stop }, decodeBody: stop, WriteRequest: {},
});

async function allows(route: Route, method: string, who: Principal) {
  const path = route.path.replace(/\{[^}]+\}/g, 'sample');
  // The headerless socket is already the local user; there is no anonymous socket principal.
  const authorization = who === 'host' ? undefined : who;
  let identity;
  try {
    identity = guard.identify(method, path, authorization, undefined, {
      resolve: (kind: string) => kind === 'step' || kind === 'task'
        ? { kind, cell: 'default', wi: 'wi', step: 'check', round: 1, spawnN: 1 } : null,
    });
  } catch (error) {
    assert.equal((error as { code: unknown }).code, forbidden);
    return false;
  }
  const host = route.scope === 'host' ? { ...route, userOnly: hostOnly(route.scope, route.method, route.path) } : null;
  if (guard.guardRefusal(method, path, identity, host)) return false;
  const handler = handlers[route.handler];
  if (!handler) return true;
  const req = { identity, method, path, params: { wi: 'wi', id: 'sample' }, cell: {} };
  const state = route.handler === 'taskAnalysisWriteRoute' ? 'running' : 'done';
  const face = { boundTasks: () => ({ show: async () => ({ state, spec: { analysis_of: 'wi' } }) }) };
  try {
    const result = await (handler.length === 2 ? handler(face, req) : handler(req));
    assert.ok(result === forbidden || result === missing, route.handler);
    return result !== forbidden;
  } catch (error) {
    if (error === entered) return true;
    throw error;
  }
}

export async function socketAllows(row: Row, who: Principal): Promise<boolean> {
  const route = socket.find(r => r.path === row.path && (r.method || '*') === row.method);
  assert.ok(route, `${row.method} ${row.path}`);
  const methods = row.method === '*' ? ['GET', 'HEAD', 'POST'] : row.method === 'GET' ? ['GET', 'HEAD'] : [row.method];
  const [first, ...others] = await Promise.all(methods.map(method => allows(route, method, who)));
  for (const other of others) assert.equal(other, first, `${row.path}: ${who} method parity`);
  return first;
}
