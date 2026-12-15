import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { MenuItemConstructorOptions } from 'electron';
import { clearStaleChildren, darwinHostPaths, darwinMenuItems, hostAihubPort, hostPort, powerGuard, resumeInterruptedOp, startDarwinHost } from '../src/main/darwin-host.ts';
import { darwinLocalHost } from '../src/main/darwin-host-app.ts';
import { newestDevBuild } from '../src/main/darwin-host-release.ts';
import { pickOffer } from '../src/shared/native-remote.ts';

const A = '0.3.0-rc.5', B = '0.3.0-rc.6';
const sha = (c: string) => c.repeat(64);

function home(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'darwin-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = darwinHostPaths(dir);
  mkdirSync(paths.hostDir, { recursive: true });
  mkdirSync(paths.releases, { recursive: true });
  return paths;
}
function release(paths: ReturnType<typeof darwinHostPaths>, version: string, c: string) {
  mkdirSync(join(paths.releases, version), { recursive: true });
  writeFileSync(join(paths.releases, version, '.release.json'), JSON.stringify({ version, source: { type: 'channel', sha256: sha(c) } }));
}
const opState = (patch: object) => JSON.stringify({ v: 1, id: 'op_1', kind: 'upgrade', cmd: ['/r/node', '/r/hostop.mjs', 'upgrade', '--op', 'op_1'],
  pid: 42, pidStart: '1797069600', bootId: '8c1f0000-0000-0000-0000-000000000001', attempt: 1, phase: 'running', step: 'migrate', client: 'mac-app', ...patch });
const labels = (items: MenuItemConstructorOptions[]) => items.map(item => item.label ?? '-');

test('the app clears stale children, resumes an interrupted operation, then supervises AIHub and station from current', async t => {
  const paths = home(t);
  const order: string[] = [];
  let options: Parameters<typeof import('../src/main/darwin-supervisor.ts').superviseDarwinHost>[0] | undefined;
  await startDarwinHost(paths, () => {}, {
    clear: async (_paths, port) => { order.push(`clear:${port}`); },
    resume: () => { order.push('resume'); return false; },
    supervise: opts => { order.push('supervise'); options = opts; return { quit: async () => true }; },
  });
  assert.deepEqual(order, ['clear:30143', 'resume', 'supervise']);
  assert.equal(options!.holdPath, join(paths.hostDir, 'hold'));
  assert.equal(options!.aihubPort, 8420);
  const hub = options!.command('aihub'), station = options!.command('station');
  assert.equal(hub.file, join(paths.current, 'bin/pf'));
  assert.deepEqual(hub.args, ['aihub', '--data-dir', join(paths.state, 'aihub/data'), '--listen', '127.0.0.1:8420']);
  assert.equal(station.file, join(paths.current, 'runtime/bin/node'));
  assert.deepEqual(station.args, [`--env-file=${join(paths.hostDir, 'station.env')}`, join(paths.current, 'station/station.mjs')]);
  assert.equal(options!.hostOpActive!(), false);
  writeFileSync(paths.hostOp, opState({}));
  assert.equal(options!.hostOpActive!(), true);
});

test('a host.json aihubPort moves the AIHub listener, its readiness probe and the stale-children sweep', async t => {
  const paths = home(t);
  writeFileSync(join(paths.hostDir, 'host.json'), JSON.stringify({ aihubPort: 8437 }));
  assert.equal(hostAihubPort(paths), 8437);
  assert.equal(hostPort(paths), 30143);
  let options: Parameters<typeof import('../src/main/darwin-supervisor.ts').superviseDarwinHost>[0] | undefined;
  const swept: number[] = [];
  await startDarwinHost(paths, () => {}, {
    clear: (_paths, port) => { swept.push(port); return Promise.resolve(); },
    resume: () => false,
    supervise: opts => { options = opts; return { quit: async () => true }; },
  });
  assert.deepEqual(swept, [30143]);
  assert.equal(options!.aihubPort, 8437);
  assert.deepEqual(options!.command('aihub').args, ['aihub', '--data-dir', join(paths.state, 'aihub/data'), '--listen', '127.0.0.1:8437']);
});

test('only listeners running from the install directory are ended', async t => {
  const paths = home(t);
  const killed: number[] = [];
  await clearStaleChildren(paths, 30143, async (file, args) => file === '/usr/sbin/lsof' ?
    { code: 0, stdout: args[2] === '-iTCP:8420' ? '11\n12\n' : '13\n' } :
    { code: 0, stdout: args[3] === '12' ? '/usr/local/bin/other\n' : `${paths.install}/releases/${A}/runtime/bin/node\n` }, pid => killed.push(pid));
  assert.deepEqual(killed, [11, 13]);
});

test('the stale-children sweep asks lsof for the host.json aihubPort, not the default', async t => {
  const paths = home(t);
  writeFileSync(join(paths.hostDir, 'host.json'), JSON.stringify({ aihubPort: 8437 }));
  const asked: string[] = [];
  const killed: number[] = [];
  await clearStaleChildren(paths, 30143, async (file, args) => {
    if (file !== '/usr/sbin/lsof') return { code: 0, stdout: `${paths.install}/releases/${A}/runtime/bin/node\n` };
    asked.push(args[2]);
    return { code: 0, stdout: args[2] === '-iTCP:8437' ? '21\n' : '22\n' };
  }, pid => killed.push(pid));
  assert.deepEqual(asked, ['-iTCP:8437', '-iTCP:30143']);
  assert.deepEqual(killed, [21, 22]);
});

test('an operation whose process is gone runs again with --resume; a live or stuck one does not', t => {
  const paths = home(t);
  const launched: (readonly string[])[] = [];
  assert.equal(resumeInterruptedOp(paths, argv => launched.push(argv), () => false), false);
  writeFileSync(paths.hostOp, opState({}));
  assert.equal(resumeInterruptedOp(paths, argv => launched.push(argv), () => true), false);
  assert.equal(resumeInterruptedOp(paths, argv => launched.push(argv), () => false), true);
  writeFileSync(paths.hostOp, opState({ phase: 'stuck' }));
  assert.equal(resumeInterruptedOp(paths, argv => launched.push(argv), () => false), false);
  assert.deepEqual(launched, [['/r/node', '/r/hostop.mjs', 'upgrade', '--op', 'op_1', '--resume']]);
});

test('the menu offers open, pause or resume, install or update, login at startup and quit', () => {
  const calls: string[] = [];
  const actions = { open: () => calls.push('open'), pause: (p: boolean) => calls.push(`pause:${p}`), openAtLogin: (on: boolean) => calls.push(`login:${on}`),
    install: () => calls.push('install'), rollback: () => calls.push('rollback'), uninstall: () => calls.push('uninstall'), quit: () => calls.push('quit') };
  const absent = darwinMenuItems({ phase: 'absent', paused: false, openAtLogin: false }, actions);
  assert.deepEqual(labels(absent), ['本机主机未安装', '打开 Polyforge', '-', '安装本机主机', '开机自启', '-', '退出（停止本机主机）']);
  const running = darwinMenuItems({ phase: 'running', paused: true, openAtLogin: true, offer: B, previous: A }, actions);
  assert.deepEqual(labels(running), ['本机主机已暂停接活', '打开 Polyforge', '-', '恢复接活', `更新本机主机到 ${B}`, `回到上一版本 ${A}`, '卸载本机主机…', '开机自启', '-', '退出（停止本机主机）']);
  assert.equal(running.find(item => item.label === '开机自启')!.checked, true);
  for (const item of running) (item.click as (() => void) | undefined)?.();
  assert.deepEqual(calls, ['open', 'pause:false', 'install', 'rollback', 'uninstall', 'login:false', 'quit']);
  const busy = darwinMenuItems({ phase: 'operating', paused: false, openAtLogin: false, step: 'migrate', offer: B }, actions);
  assert.deepEqual(labels(busy), ['主机操作进行中：migrate', '打开 Polyforge', '-', '开机自启', '-', '退出（停止本机主机）']);
});

test('the power blocker holds app suspension only while work runs', async () => {
  let busy = true, tick = () => {};
  const blocker = { started: [] as string[], stopped: [] as number[], start(type: string) { this.started.push(type); return 7; }, stop(id: number) { this.stopped.push(id); } };
  const stop = powerGuard(async () => busy, blocker, (_ms, fn) => { tick = fn; return () => {}; });
  await new Promise(setImmediate);
  tick();
  await new Promise(setImmediate);
  assert.deepEqual(blocker.started, ['prevent-app-suspension']);
  busy = false;
  tick();
  await new Promise(setImmediate);
  assert.deepEqual(blocker.stopped, [7]);
  stop();
  assert.deepEqual(blocker.stopped, [7]);
});

function app(t: TestContext, terminal: 'committed' | 'rolled-back', answers: boolean[] = [], deleteData = false) {
  const paths = home(t);
  release(paths, A, 'a');
  release(paths, B, 'b');
  symlinkSync(`releases/${A}`, paths.current);
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  const menus: MenuItemConstructorOptions[][] = [];
  const launched: (readonly string[])[] = [];
  let notified: (message: string) => void = () => {};
  const message = new Promise<string>(resolve => { notified = resolve; });
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu: items => menus.push(items), setToolTip() {} },
    notify: text => notified(text), confirm: async () => answers.shift() ?? true, confirmUninstall: async () => ({ deleteData }), open() {}, quitApp() {},
    blocker: { start: () => 1, stop() {} },
    fetch: async () => { throw new Error('no download expected'); },
    channel: async () => ({ version: B, sha256: sha('b'), source: { type: 'channel', url: 'https://dl.example/x.tar' } }),
    start: async () => ({ quit: async () => true }),
    wait: async () => {},
    launch(argv) {
      launched.push(argv);
      // The fake hostop finishes at once in its own format.
      mkdirSync(join(paths.hostDir, 'ops'), { recursive: true });
      writeFileSync(join(paths.hostDir, 'ops', `${argv[4]}.jsonl`), `${JSON.stringify({ t: 'now', attempt: 1, step: 'verify', ev: terminal })}\n`);
    },
  });
  t.after(() => host.quit());
  return { paths, host, login, menus, launched, message };
}

test('a local upgrade starts the new release\'s hostop and reports its committed result', async t => {
  const f = app(t, 'committed');
  await f.host.boot();
  assert.deepEqual(labels(f.menus.at(-1)!).slice(0, 5), ['本机主机运行中', '打开 Polyforge', '-', '暂停接活', `更新本机主机到 ${B}`]);
  f.host.actions.install();
  assert.equal(await f.message, '本机主机已更新。');
  const release = join(f.paths.releases, B);
  assert.deepEqual(f.launched[0].slice(0, 3), [join(release, 'runtime/bin/node'), join(release, 'hostop/hostop.mjs'), 'upgrade']);
  assert.deepEqual(f.launched[0].slice(5), ['--to', B, '--client', 'mac-app']);
});

test('a local upgrade that fails verification reports the rollback to the original release', async t => {
  const f = app(t, 'rolled-back');
  await f.host.boot();
  f.host.actions.install();
  assert.equal(await f.message, '本机主机更新失败，已回到原版本。');
});

test('the login item switch writes the Mac login item', async t => {
  const f = app(t, 'committed');
  await f.host.boot();
  f.host.actions.openAtLogin(true);
  assert.deepEqual(f.login.settings, { openAtLogin: true });
  assert.equal(f.menus.at(-1)!.find(item => item.label === '开机自启')!.checked, true);
});

test('developer builds need their .sha256; the newest newer candidate is offered', async t => {
  const paths = home(t);
  mkdirSync(paths.devBuilds, { recursive: true });
  const local = `${A}-local.20261212T0505`;
  writeFileSync(join(paths.devBuilds, `polyforge-host-${local}-darwin-arm64.tar`), '');
  writeFileSync(join(paths.devBuilds, `polyforge-host-${local}-darwin-arm64.tar.sha256`), `${sha('c')}  x\n`);
  writeFileSync(join(paths.devBuilds, `polyforge-host-${A}-local.20261212T0600-darwin-arm64.tar`), '');
  const dev = await newestDevBuild(paths);
  assert.equal(dev?.version, local);
  assert.equal(pickOffer(A, dev)?.version, local);
  assert.equal(pickOffer(local, dev), undefined);
  assert.equal(pickOffer(A, dev, { version: B, sha256: sha('b'), source: { type: 'channel', url: 'https://x/y' } })?.version, B);
  const channel = { version: local, sha256: sha('d'), source: { type: 'channel' as const, url: 'https://x/z' } };
  // The app passes the channel's first: on a tie it is the one offered.
  assert.equal(pickOffer(A, channel, dev), channel);
  assert.equal(pickOffer('', undefined, dev), dev);
  assert.equal(pickOffer(A), undefined);
});

test('a Mac uninstall runs hostop uninstall, then drops the login item and deletes the state only when ticked', async t => {
  for (const deleteData of [false, true]) {
    const f = app(t, 'committed', [], deleteData);
    await f.host.boot();
    f.host.actions.openAtLogin(true);
    f.host.actions.uninstall();
    assert.equal(await f.message, '本机主机已卸载，工作空间保留。');
    assert.deepEqual(f.launched[0].slice(5), ['--from', A, '--client', 'mac-app']);
    assert.equal(f.launched[0][2], 'uninstall');
    assert.deepEqual(f.login.settings, { openAtLogin: false });
    assert.equal(existsSync(f.paths.state), !deleteData);
    assert.equal(f.host.running, false);
  }
});

test('the app update first pauses the local host and refuses while a host operation runs', async t => {
  const f = app(t, 'committed', [false, false]);
  const pf = join(f.paths.releases, A, 'bin/pf');
  mkdirSync(join(f.paths.releases, A, 'bin'));
  const reply = (idle: boolean) => writeFileSync(pf, `#!/bin/sh\necho "$3 $*" >> "${f.paths.home}/pf.log"\necho '{"paused":true,"idle":${idle}}'\n`, { mode: 0o755 });
  await f.host.boot();
  reply(true);
  assert.equal(await f.host.pauseForUpdate(), true);
  reply(false);
  // Not idle: the user neither forces nor waits, so the update is dropped and the host takes work again.
  assert.equal(await f.host.pauseForUpdate(), false);
  assert.deepEqual(readFileSync(join(f.paths.home, 'pf.log'), 'utf8').trim().split('\n').map(line => line.split(' ').slice(1, 3).join(' ')),
    ['--json pause', '--json pause', '--json resume']);
  writeFileSync(f.paths.hostOp, opState({}));
  assert.equal(await f.host.pauseForUpdate(), false);
});
