// carries: apps/desktop/src/main/index.ts
// A host page's 安装/启动 of this Mac's host (CLIENT_WORKSTATIONS.localAction): the launcher takes the window and tells
// the progress and the failure; the action runs once, only for the shown host page, and only install or start.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { CLIENT_WORKSTATIONS } from '../src/shared/client-app-bridge.ts';

const file = new URL('../src/main/index.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
const statement = (what: string, found: (node: ts.Statement) => boolean) => {
  const node = source.statements.find(found);
  assert.ok(node, `${what} not found in main/index.ts`);
  return stripTypeScriptTypes(node.getText(source));
};
const named = (name: string) => statement(name, node => ts.isFunctionDeclaration(node) && node.name?.text === name);
const registered = statement('the localAction handler', node => node.getText(source).startsWith('handlePage(CLIENT_WORKSTATIONS.localAction,'));

/** The registered handler over main's own handlePage and sender check, with the window and the host stubbed. */
function fixture(outcome: () => Promise<unknown> = async () => ({ ok: true })) {
  const log: unknown[][] = [];
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  const page = (origin: string) => {
    const mainFrame = { url: `${origin}/app/` };
    return { origin, contents: { isDestroyed: () => false, mainFrame } };
  };
  const shown = page('https://office.example.com'), kept = page('https://lab.example.com');
  let current: unknown = shown;
  new Function('ipcMain', 'quitting', 'allHosts', 'allowsAppNavigation', 'currentHost', 'REFUSED', 'remotesLoaded', 'CLIENT_WORKSTATIONS',
    'darwinLocal', 'notFound', 'onLauncherPage', 'launcher', 'STATUS', 'showLauncher', 'launcherPage', 'WORKSTATION_COPY', 'localHostAction', 'console',
    [named('senderHost'), named('handlePage'), named('localActionFromPage'), registered].join('\n'))(
    { handle: (channel: string, handler: never) => { handlers.set(channel, handler); } }, false, () => [shown, kept],
    (origin: string, url: string) => url.startsWith(`${origin}/app/`), () => current, 'refused', Promise.resolve(), CLIENT_WORKSTATIONS,
    {}, () => ({ ok: false, code: 'not-found' }), () => true, { webContents: { send: (...args: unknown[]) => { log.push(args); } } }, 'status',
    () => { current = undefined; log.push(['launcher']); }, { ready: Promise.resolve() }, WORKSTATION_COPY,
    (action: unknown) => { log.push(['run', action]); return outcome(); }, { error() {} });
  const call = (from: ReturnType<typeof page>, action: unknown, frame: unknown = from.contents.mainFrame) =>
    handlers.get(CLIENT_WORKSTATIONS.localAction!)!({ sender: from.contents, senderFrame: frame }, action);
  return { log, shown, kept, call };
}

test('the shown page starts the action once, with the launcher in the window before it', async () => {
  const install = fixture();
  const [first, second] = await Promise.allSettled([install.call(install.shown, 'install'),
    new Promise(resolve => setImmediate(resolve)).then(() => install.call(install.shown, 'install'))]);
  assert.deepEqual(first, { status: 'fulfilled', value: { ok: true } });
  assert.equal(second.status, 'rejected');
  assert.deepEqual(install.log, [['launcher'], ['run', 'install'], ['status', '', false]]);
  const start = fixture();
  assert.deepEqual(await start.call(start.shown, 'start'), { ok: true });
  assert.deepEqual(start.log, [['launcher'], ['status', '正在启动主机…', true], ['run', 'start'], ['status', '', false]]);
});

test('a refused or failed start is told on the launcher', async () => {
  const refused = fixture(async () => ({ ok: false, code: 'busy', message: WORKSTATION_COPY.localHost.startInterrupted }));
  await refused.call(refused.shown, 'start');
  assert.deepEqual(refused.log.at(-1), ['status', WORKSTATION_COPY.localHost.startInterrupted, false]);
  const failed = fixture(async () => { throw new Error('spawn'); });
  await failed.call(failed.shown, 'start');
  assert.deepEqual(failed.log.at(-1), ['status', '无法操作本机主机，请重试。', false]);
});

test('any other action, a kept page and a foreign frame start nothing', async () => {
  const f = fixture();
  for (const action of ['resume', 'clean', 'uninstall', undefined, { action: 'install' }]) {
    assert.deepEqual(await f.call(f.shown, action), { ok: false, code: 'not-found' });
  }
  await assert.rejects(f.call(f.kept, 'install'), { message: 'refused' });
  await assert.rejects(f.call(f.shown, 'install', { url: 'https://office.example.com/app/' }), { message: 'refused' });
  await assert.rejects(f.call(f.shown, 'install', { url: 'https://evil.example.com/' }), { message: 'refused' });
  assert.deepEqual(f.log, []);
});
