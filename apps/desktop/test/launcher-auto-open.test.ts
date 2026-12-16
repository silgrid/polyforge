// carries: apps/desktop/src/main/index.ts
// The launcher's local row (LOCAL_OP): a committed install opens the host by itself exactly once, and only while
// the launcher's page is the one the user is looking at — a host page on top of it, the hidden window or another
// app in front all mean they are not. The committed view is consumed with its push, so a reopened page repeats
// neither the end state nor the open, while a failed view stays (its row offers 重试).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';

const file = new URL('../src/main/index.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true);
function named(name: string): ts.FunctionDeclaration {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
  }
  throw new Error(`${name} not found in main/index.ts`);
}
const announceFactory = new Function('allHosts', 'CLIENT_WORKSTATIONS', 'workstationRows', 'onLauncherPage', 'launcher',
  'WORKSTATIONS_CHANGED', 'launcherRows', 'LOCAL_OP', 'darwinLocal', 'localHostInterrupted', 'launcherForeground', 'openHost', 'LOCAL_ID',
  `${stripTypeScriptTypes(named('announce').getText(source))}\nreturn announce;`);
const foregroundFactory = new Function('stage', 'launcher', 'currentId',
  `${stripTypeScriptTypes(named('launcherForeground').getText(source))}\nreturn launcherForeground;`);

/** announce over stubs that record the local-op pushes and whether the local host was opened. */
function fixture(view: Record<string, unknown> | undefined, foreground: boolean) {
  const sent: unknown[][] = [];
  const cleared: number[] = [];
  const opened: unknown[] = [];
  let consumed = false;
  const announce = announceFactory(
    () => [], 'workstations-changed', () => [], () => true,
    { webContents: { send: (...args: unknown[]) => sent.push(args) } },
    'workstations-changed', () => [], 'launcher:local-op',
    view === undefined ? undefined : { op: () => consumed ? undefined : view, clearOp: () => { consumed = true; cleared.push(1); } },
    () => null, () => foreground, (id: unknown) => { opened.push(id); return Promise.resolve({ ok: true }); }, 'local');
  const localOps = () => sent.filter(args => args[0] === 'launcher:local-op');
  return { announce, localOps, cleared, opened };
}

const view = (done?: string, kind = 'install') => ({ kind, startedAt: '2026-12-16T00:00:00.000Z', ...(done && { done }) });

test('a committed install reaches the launcher once, opens the host while the user watches, and is consumed', () => {
  const f = fixture(view('committed'), true);
  f.announce();
  assert.deepEqual(f.localOps(), [['launcher:local-op', view('committed')]]);
  assert.deepEqual(f.opened, ['local']);
  assert.equal(f.cleared.length, 1);
  // The consumed view cannot repeat: the next push says there is no operation, and nothing opens again.
  f.announce();
  assert.deepEqual(f.localOps().at(-1), ['launcher:local-op', null]);
  assert.deepEqual(f.opened, ['local']);
  assert.equal(f.cleared.length, 1);
});

test('a committed install the user is not watching is consumed without opening the host', () => {
  const f = fixture(view('committed'), false);
  f.announce();
  assert.deepEqual(f.opened, []);
  assert.equal(f.cleared.length, 1);
  f.announce();
  assert.deepEqual(f.localOps().at(-1), ['launcher:local-op', null]);
});

test('a committed upgrade opens nothing; a failed operation is pushed again until a new one takes over', () => {
  const upgrade = fixture(view('committed', 'upgrade'), true);
  upgrade.announce();
  assert.deepEqual(upgrade.opened, []);
  assert.equal(upgrade.cleared.length, 1);
  // A failure is not consumed: the row keeps its reason and 重试 across every push.
  const failed = fixture(view('failed'), true);
  failed.announce();
  failed.announce();
  assert.deepEqual(failed.opened, []);
  assert.deepEqual(failed.cleared, []);
  assert.equal(failed.localOps().filter(args => (args[1] as { done?: string }).done === 'failed').length, 2);
});

test('the launcher counts as watched only while its page is the window\'s front one', () => {
  const front = {}, behind = {};
  const window = (flags: { visible?: boolean; focused?: boolean }) => ({
    isDestroyed: () => false,
    isVisible: () => flags.visible ?? true,
    isFocused: () => flags.focused ?? true,
    contentView: { children: [behind, front] },
  });
  const foreground = (stage: unknown, launcher: unknown, currentId: unknown) => foregroundFactory(stage, launcher, currentId)();
  assert.equal(foreground({ window: window({}) }, front, undefined), true);
  // A host page on top of the launcher's: the user is elsewhere.
  assert.equal(foreground({ window: window({}) }, front, 'r-0123456789abcdef'), false);
  assert.equal(foreground({ window: window({}) }, behind, undefined), false);
  // The window hidden, or another app's in front of it.
  assert.equal(foreground({ window: window({ visible: false }) }, front, undefined), false);
  assert.equal(foreground({ window: window({ focused: false }) }, front, undefined), false);
  assert.equal(foreground(undefined, front, undefined), false);
});
