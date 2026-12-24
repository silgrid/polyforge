// carries: apps/desktop/src/main/index.ts, apps/desktop/src/main/darwin-host.ts
// A dead owner's local host-op.json waits for resume or clean instead of blocking start forever: the view, the
// action answers and the stale-record rename are the same decisions the launcher sees.
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { cleanupInterruptedOp, darwinHostPaths } from '../src/main/darwin-host.ts';
import { parseHostOpState } from '../src/main/hostop-transport.ts';

const file = new URL('../src/main/index.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
function named(name: string): ts.FunctionDeclaration {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
  }
  throw new Error(`${name} not found in main/index.ts`);
}
const state = { v: 1, id: 'op-fixture', kind: 'install', cmd: [], client: 'app', phase: 'running', step: 'host-files',
  touched: false, created: [], startedAt: '2026-12-16T00:00:00.000Z', attempt: 1, pid: 1, pidStart: '', bootId: '',
  from: '0.3.0-rc.4', to: '0.3.0-rc.5' };
const paths = { hostOp: '/tmp/host-op.json', hostDir: '/tmp' };

function interruptedFactory(alive: boolean, present = true) {
  return new Function('existsSync', 'darwinPaths', 'parseHostOpState', 'readFileSync', 'isHostOpOwnerAlive', 'localKinds',
    `${stripTypeScriptTypes(named('localHostInterrupted').getText(source))}\nreturn localHostInterrupted;`)(
    () => present, paths, () => ({ ...state }), () => '{}', () => alive, new Set(['install', 'upgrade', 'rollback', 'uninstall']));
}

test('a dead owner record is the launcher interrupted view; alive or absent records are not', () => {
  assert.deepEqual(interruptedFactory(false)(), { kind: 'install', startedAt: state.startedAt, step: 'host-files',
    interrupted: { id: 'op-fixture', kind: 'install', step: 'host-files', startedAt: state.startedAt,
      from: '0.3.0-rc.4', to: '0.3.0-rc.5', resumable: true } });
  assert.equal(interruptedFactory(true)(), null);
  assert.equal(interruptedFactory(false, false)(), null);
  // A stuck record is an unfinished install (darwin-host-app.ts), never one to resume or clean.
  const stuck = new Function('existsSync', 'darwinPaths', 'parseHostOpState', 'readFileSync', 'isHostOpOwnerAlive', 'localKinds',
    `${stripTypeScriptTypes(named('localHostInterrupted').getText(source))}\nreturn localHostInterrupted;`)(
    () => true, paths, () => ({ ...state, phase: 'stuck' }), () => '{}', () => false, new Set(['install']));
  assert.equal(stuck(), null);
});

function actionFactory(opts: { present?: boolean; alive?: boolean; resume?: boolean; cleanError?: string } = {}) {
  const calls: string[] = [];
  const action = new Function('darwinPaths', 'existsSync', 'readFileSync', 'parseHostOpState', 'isHostOpOwnerAlive', 'failText',
    'WORKSTATION_COPY', 'cleanupInterruptedOp', 'announce', 'notFound',
    `${stripTypeScriptTypes(named('localHostAction').getText(source))}\nreturn localHostAction;`)(
    paths, () => opts.present ?? true, () => '{}', () => ({ ...state }), () => opts.alive ?? false,
    { busy: '本机正在启动或更新，请稍候。' }, { localHost: { startInterrupted: '上次本机主机操作中断；请选择续跑或清理记录。',
      cannotResume: '这条中断记录不能续跑；请清理记录后重试。' }, manage: { failed: '操作失败，请重试。' } },
    () => { calls.push('clean'); if (opts.cleanError) throw new Error(opts.cleanError); },
    () => { calls.push('announce'); },
    () => ({ ok: false, code: 'not-found', message: '找不到。' }),
  );
  const local = { actions: { install: () => { calls.push('install'); },
    resume: () => { calls.push('resume'); return opts.resume ?? true; } }, supervise: async () => { calls.push('supervise'); } };
  return { action, calls, local };
}

test('start refuses a dead owner with the interrupted message and resumes or cleans the record', async () => {
  const dead = actionFactory({ present: true, alive: false });
  assert.deepEqual(await dead.action('start', dead.local), { ok: false, code: 'busy', message: '上次本机主机操作中断；请选择续跑或清理记录。' });
  assert.deepEqual(dead.calls, ['announce']);
  const alive = actionFactory({ present: true, alive: true });
  assert.deepEqual(await alive.action('start', alive.local), { ok: false, code: 'busy', message: '本机正在启动或更新，请稍候。' });
  assert.deepEqual(alive.calls, []);
  const clear = actionFactory({ present: false });
  assert.deepEqual(await clear.action('start', clear.local), { ok: true });
  assert.deepEqual(clear.calls, ['supervise', 'announce']);
  const resumed = actionFactory({ resume: true });
  assert.deepEqual(await resumed.action('resume', resumed.local), { ok: true });
  assert.deepEqual(resumed.calls, ['resume', 'announce']);
  const stuck = actionFactory({ resume: false });
  assert.deepEqual(await stuck.action('resume', stuck.local), { ok: false, code: 'busy', message: '这条中断记录不能续跑；请清理记录后重试。' });
  assert.deepEqual(stuck.calls, ['resume']);
  const cleaned = actionFactory();
  assert.deepEqual(await cleaned.action('clean', cleaned.local), { ok: true });
  assert.deepEqual(cleaned.calls, ['clean', 'announce']);
  const refused = actionFactory({ cleanError: '无法读取记录。' });
  assert.deepEqual(await refused.action('clean', refused.local), { ok: false, code: 'busy', message: '无法读取记录。' });
});

test('cleaning a dead record renames host-op.json to host-op.stale-<id>.json', () => {
  const home = mkdtempSync(join(tmpdir(), 'pf-local-interrupted-'));
  try {
    const paths = darwinHostPaths(home);
    writeFileSync(join(home, 'host-op.json'), JSON.stringify(state));
    const hostPaths = { ...paths, hostDir: home, hostOp: join(home, 'host-op.json') };
    cleanupInterruptedOp(hostPaths);
    assert.equal(existsSync(hostPaths.hostOp), false);
    assert.equal(existsSync(join(home, 'host-op.stale-op-fixture.json')), true);
    // No record is fine.
    cleanupInterruptedOp(hostPaths);
    assert.equal(parseHostOpState(JSON.stringify(state)).id, 'op-fixture');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
