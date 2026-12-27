import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import ts from 'typescript';
import type { MenuItemConstructorOptions } from 'electron';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import {
  clearStaleChildren, darwinHostPaths, darwinMenuItems, hostAihubPort, hostBusy, hostLogTail, hostOpActive, hostPort, hostTailscaleEnabled,
  powerGuard, resumeInterruptedOp, setHostPaused, setHostTailscaleEnabled, spawnDetached, startDarwinHost, stationLogExcerpt, stationLogExcerptText,
} from '../src/main/darwin-host.ts';
import { darwinLocalHost, type DarwinAppDeps } from '../src/main/darwin-host-app.ts';
import { superviseDarwinHost } from '../src/main/darwin-supervisor.ts';
import { darwinReaddress, localHostOffer, readDarwinOp, startDarwinOp, type OpChild } from '../src/main/darwin-host-release.ts';
import { ErrDirSync } from '@polyforge/kernel';
import { currentOwner, processOwner, type TailscaleCli } from '@polyforge/host';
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
  release(paths, A, 'a');
  symlinkSync(`releases/${A}`, paths.current);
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
  const hub = options!.command('aihub')!, station = options!.command('station')!;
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
  release(paths, A, 'a');
  symlinkSync(`releases/${A}`, paths.current);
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
  assert.deepEqual(options!.command('aihub')!.args, ['aihub', '--data-dir', join(paths.state, 'aihub/data'), '--listen', '127.0.0.1:8437']);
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

test('the stale-children sweep ends a tailscaled holding the node\'s state directory, port listeners by exe', async t => {
  const paths = home(t);
  const asked: string[] = [];
  const killed: number[] = [];
  await clearStaleChildren(paths, 30143, async (file, args) => {
    if (file === '/usr/sbin/lsof') return { code: 1, stdout: '' };
    if (file === '/bin/ps') return { code: 0, stdout: `${paths.install}/releases/${A}/runtime/bin/node\n` };
    asked.push(args[1]!);
    return { code: 0, stdout: '31\n32\n' };
  }, pid => killed.push(pid));
  assert.deepEqual(asked, [`${paths.state}/tailscale`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')]);
  assert.deepEqual(killed, [31, 32]);
});

test('startDarwinHost passes the node\'s command while the switch is on, and none while it is off', async t => {
  for (const [enabled, expected] of [[true, true], [false, false]] as const) {
    const paths = home(t);
    release(paths, A, 'a');
    symlinkSync(`releases/${A}`, paths.current);
    writeFileSync(join(paths.hostDir, 'host.json'), JSON.stringify({ tailscaleEnabled: enabled }));
    let options: Parameters<typeof import('../src/main/darwin-supervisor.ts').superviseDarwinHost>[0] | undefined;
    await startDarwinHost(paths, () => {}, {
      clear: () => Promise.resolve(), resume: () => false,
      supervise: opts => { options = opts; return { quit: async () => true }; },
    });
    assert.equal(hostTailscaleEnabled(paths), enabled);
    const node = options!.command('tailscaled');
    if (!expected) { assert.equal(node, undefined); continue; }
    assert.equal(node!.file, join(paths.current, 'tailscale', 'tailscaled'));
    assert.deepEqual(node!.args, ['--tun=userspace-networking', `--statedir=${join(paths.state, 'tailscale')}`,
      `--socket=${join(paths.state, 'tailscale', 'tailscaled.sock')}`, '--port=0', '--no-logs-no-support']);
  }
});

test('the switch write is atomic in host.json and keeps the rest of the file', t => {
  const paths = home(t);
  writeFileSync(join(paths.hostDir, 'host.json'), JSON.stringify({ port: 30143, origin: 'http://127.0.0.1:30143' }));
  setHostTailscaleEnabled(paths, false);
  assert.deepEqual(JSON.parse(readFileSync(join(paths.hostDir, 'host.json'), 'utf8')),
    { port: 30143, origin: 'http://127.0.0.1:30143', tailscaleEnabled: false });
  assert.equal(hostTailscaleEnabled(paths), false);
  setHostTailscaleEnabled(paths, true);
  assert.equal(hostTailscaleEnabled(paths), true);
  assert.equal(existsSync(`${join(paths.hostDir, 'host.json')}.partial`), false);
});

test('the switch write preserves host.json permissions and reports a directory fsync failure after the rename', t => {
  const paths = home(t), file = join(paths.hostDir, 'host.json');
  writeFileSync(file, JSON.stringify({ port: 30143 }));
  chmodSync(file, 0o640);
  const sync = fs.fsyncSync;
  fs.fsyncSync = fd => { if (fs.fstatSync(fd).isDirectory()) throw new Error('injected directory sync failure'); return sync(fd); };
  syncBuiltinESMExports();
  t.after(() => { fs.fsyncSync = sync; syncBuiltinESMExports(); });
  assert.throws(() => setHostTailscaleEnabled(paths, false), (err: Error) => err instanceof ErrDirSync);
  assert.equal(statSync(file).mode & 0o777, 0o640);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { port: 30143, tailscaleEnabled: false });
});

test('the readdress op runs hostop from the current release with the bare ts.net name', async t => {
  const paths = home(t);
  release(paths, A, 'a');
  symlinkSync(`releases/${A}`, paths.current);
  const op = await darwinReaddress(paths, 'mac.tail.ts.net');
  assert.deepEqual(op, { id: op.id, kind: 'readdress', from: A, address: 'mac.tail.ts.net',
    releaseDir: join(paths.releases, A), releaseSource: { type: 'channel', sha256: sha('a') }, client: 'mac-app' });
  const dir = join(paths.releases, A);
  const argv = [join(dir, 'runtime/bin/node'), join(dir, 'hostop/hostop.mjs'),
    'readdress', '--op', op.id, '--client', 'mac-app', '--address', 'mac.tail.ts.net'];
  const launched: (readonly string[])[] = [];
  const logged: string[] = [];
  const child = startDarwinOp(paths, op, (argv, logFile) => { launched.push(argv); logged.push(logFile); });
  assert.deepEqual(launched, [argv]);
  assert.deepEqual(logged, [join(paths.hostDir, 'logs', 'hostop.log')]);
  assert.equal(child, undefined);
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
    cancelAppUpdate: () => calls.push('cancel'), install: () => calls.push('install'), rollback: () => calls.push('rollback'), uninstall: () => calls.push('uninstall'), quit: () => calls.push('quit') };
  const absent = darwinMenuItems({ phase: 'absent', paused: false, openAtLogin: false }, actions);
  assert.deepEqual(labels(absent), ['本机主机未安装', '打开 Polyforge', '-', '安装本机主机', '开机自启', '-', '退出（停止本机主机）']);
  const running = darwinMenuItems({ phase: 'running', paused: true, openAtLogin: true, offer: B, previous: A }, actions);
  assert.deepEqual(labels(running), ['本机主机已暂停接活', '打开 Polyforge', '-', '恢复接活', `更新本机主机到 ${B}`, `回到上一版本 ${A}`, '卸载本机主机…', '开机自启', '-', '退出（停止本机主机）']);
  assert.equal(running.find(item => item.label === '开机自启')!.checked, true);
  for (const item of running) (item.click as (() => void) | undefined)?.();
  assert.deepEqual(calls, ['open', 'pause:false', 'install', 'rollback', 'uninstall', 'login:false', 'quit']);
  const busy = darwinMenuItems({ phase: 'operating', paused: false, openAtLogin: false, step: 'migrate', offer: B }, actions);
  assert.deepEqual(labels(busy), ['主机操作进行中：migrate', '打开 Polyforge', '-', '开机自启', '-', '退出（停止本机主机）']);
  const unfinished = darwinMenuItems({ phase: 'unfinished', paused: false, openAtLogin: false, offer: B, previous: A }, actions);
  assert.deepEqual(labels(unfinished), ['本机主机安装没有完成', '打开 Polyforge', '-', '重新安装本机主机', '开机自启', '-', '退出（停止本机主机）']);
  const dev = darwinMenuItems({ phase: 'absent', paused: false, openAtLogin: false }, actions, 'Polyforge Dev');
  assert.deepEqual(labels(dev), ['本机主机未安装', '打开 Polyforge Dev', '-', '安装本机主机', '开机自启', '-', '退出（停止本机主机）']);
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
    openExternal: () => {},
    channel: async () => ({ version: B, sha256: sha('b'), platform: 'darwin/arm64', url: 'https://dl.example/x.tar' }),
    start: async () => ({ quit: async () => true }),
    wait: async () => {},
    launch(argv) {
      launched.push(argv);
      // The fake hostop finishes at once in its own format.
      mkdirSync(join(paths.hostDir, 'ops'), { recursive: true });
      writeFileSync(join(paths.hostDir, 'ops', `${argv[4]}.jsonl`), `${JSON.stringify({ t: 'now', attempt: 1, step: 'verify', ev: terminal })}\n`);
      if (argv.includes('--delete-data')) rmSync(paths.state, { recursive: true });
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

test('op() shows the launcher\'s local operation from its start to its failed end', async t => {
  const paths = home(t);
  release(paths, A, 'a');
  release(paths, B, 'b');
  symlinkSync(`releases/${A}`, paths.current);
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  const gates: (() => void)[] = [];
  let opFile: string | undefined;
  let notified: (message: string) => void = () => {};
  const message = new Promise<string>(resolve => { notified = resolve; });
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu() {}, setToolTip() {} }, notify: text => notified(text), confirm: async () => false,
    confirmUninstall: async () => undefined, open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
    fetch: async () => { throw new Error('no download expected'); },
    openExternal: () => {},
    channel: async () => ({ version: B, sha256: sha('b'), platform: 'darwin/arm64', url: 'https://dl.example/x.tar' }),
    start: async () => ({ quit: async () => true }),
    // Each poll waits on a gate the test opens, so the operation moves only when the test lets it.
    wait: () => new Promise<void>(resolve => { gates.push(resolve); }),
    launch(argv) {
      mkdirSync(join(paths.hostDir, 'ops'), { recursive: true });
      opFile = join(paths.hostDir, 'ops', `${argv[4]}.jsonl`);
      writeFileSync(opFile, `${JSON.stringify({ t: 'now', attempt: 1, step: 'host-files', ev: 'step' })}\n`);
    },
  });
  t.after(() => host.quit());
  await host.boot();
  assert.equal(host.op(), undefined);
  host.actions.install();
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const untilGate = async () => { while (!gates.length) await tick(); };
  // The operation starts with its kind, its version and its start time; the step arrives with the first poll.
  await untilGate();
  const running = host.op()!;
  assert.equal(running.kind, 'upgrade');
  assert.equal(running.version, B);
  assert.ok(Date.parse(running.startedAt) > 0);
  assert.equal(running.done, undefined);
  gates.shift()!();
  await untilGate();
  assert.deepEqual(host.op(), { ...running, step: 'host-files' });
  // The recorded failure keeps the last step, and the launcher shows its code with the station log's own verdict.
  mkdirSync(join(paths.hostDir, 'logs'), { recursive: true });
  writeFileSync(join(paths.hostDir, 'logs', 'station.log'),
    'pf daemon: refusing to start: no engine\nstation line\nstation tail\n');
  writeFileSync(opFile!, `${JSON.stringify({ t: 'now', attempt: 1, step: 'verify', ev: 'failed', code: 'hostop-readiness-timeout' })}\n`);
  gates.shift()!();
  assert.equal(await message, '本机主机操作失败，主机已停住，需要处理。（hostop-readiness-timeout）');
  assert.deepEqual(host.op(), { ...running, step: 'host-files', done: 'failed', code: 'hostop-readiness-timeout',
    log: 'pf daemon: refusing to start: no engine\nstation line\nstation tail' });
});

test('an operation that cannot even start leaves the row\'s view failed', async t => {
  const paths = home(t);
  release(paths, A, 'a');
  release(paths, B, 'b');
  symlinkSync(`releases/${A}`, paths.current);
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  let notified: (message: string) => void = () => {};
  const message = new Promise<string>(resolve => { notified = resolve; });
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu() {}, setToolTip() {} }, notify: text => notified(text), confirm: async () => false,
    confirmUninstall: async () => undefined, open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
    fetch: async () => { throw new Error('no download expected'); },
    openExternal: () => {},
    channel: async () => ({ version: B, sha256: sha('b'), platform: 'darwin/arm64', url: 'https://dl.example/x.tar' }),
    start: async () => ({ quit: async () => true }),
    launch() { throw new Error('无法启动本机主机操作。'); },
  });
  t.after(() => host.quit());
  await host.boot();
  host.actions.install();
  assert.equal(await message, '无法启动本机主机操作。');
  const view = host.op()!;
  assert.equal(view.kind, 'upgrade');
  assert.equal(view.done, 'failed');
  assert.equal(view.code, '无法启动本机主机操作。');
});

test('an operation that keeps getting interrupted stops resuming and ends the row\'s view failed', async t => {
  const paths = home(t);
  release(paths, A, 'a');
  release(paths, B, 'b');
  symlinkSync(`releases/${A}`, paths.current);
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  const gates: (() => void)[] = [];
  let notified: (message: string) => void = () => {};
  const message = new Promise<string>(resolve => { notified = resolve; });
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu() {}, setToolTip() {} }, notify: text => notified(text), confirm: async () => false,
    confirmUninstall: async () => undefined, open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
    fetch: async () => { throw new Error('no download expected'); },
    openExternal: () => {},
    channel: async () => ({ version: B, sha256: sha('b'), platform: 'darwin/arm64', url: 'https://dl.example/x.tar' }),
    start: async () => ({ quit: async () => true }),
    wait: () => new Promise<void>(resolve => { gates.push(resolve); }),
    launch(argv) {
      mkdirSync(join(paths.hostDir, 'ops'), { recursive: true });
      writeFileSync(join(paths.hostDir, 'ops', `${argv[4]}.jsonl`),
        `${JSON.stringify({ t: 'now', attempt: 1, step: 'host-files', ev: 'step' })}\n`);
    },
  });
  t.after(() => host.quit());
  await host.boot();
  host.actions.install();
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const untilGate = async () => { while (!gates.length) await tick(); };
  await untilGate();
  // The recorded owner's boot id is not this machine's, so every poll resumes the interrupted operation again.
  writeFileSync(paths.hostOp, opState({}));
  for (let polls = 0; polls < 3; polls++) {
    gates.shift()!();
    await untilGate();
  }
  gates.shift()!();
  assert.equal(await message, '本机主机操作连续中断，已停止自动重跑。');
  const view = host.op()!;
  assert.equal(view.done, 'failed');
  assert.equal(view.code, 'resumes-exhausted');
});

test('the install\'s download shows in the row\'s view, and a package that fails its check ends the view', async t => {
  const paths = home(t);
  release(paths, A, 'a');
  symlinkSync(`releases/${A}`, paths.current);
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  let notified: (message: string) => void = () => {};
  const message = new Promise<string>(resolve => { notified = resolve; });
  let push: ((chunk: Uint8Array) => void) | undefined;
  let closeStream: (() => void) | undefined;
  // A test that ends early leaves no download behind.
  const ended = new AbortController();
  t.after(() => ended.abort());
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu() {}, setToolTip() {} }, notify: text => notified(text), confirm: async () => false,
    confirmUninstall: async () => undefined, open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
    fetch: async () => (ended.signal.throwIfAborted(), new Response(new ReadableStream({
      start(controller) {
        ended.signal.addEventListener('abort', () => controller.error(ended.signal.reason));
        push = chunk => controller.enqueue(chunk);
        closeStream = () => controller.close();
      },
    }), { status: 200, headers: { 'content-length': '200' } })),
    openExternal: () => {},
    channel: async () => ({ version: B, sha256: sha('b'), platform: 'darwin/arm64', url: 'https://dl.example/x.tar' }),
    start: async () => ({ quit: async () => true }),
    launch() { throw new Error('no operation expected'); },
  });
  t.after(() => host.quit());
  await host.boot();
  host.actions.install();
  // The view exists from the first moment, before anything has arrived: the row's button cannot start a second one.
  const started = host.op()!;
  assert.equal(started.kind, 'install');
  assert.equal(started.done, undefined);
  assert.equal(started.download, undefined);
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  while (!push) await tick();
  push!(new Uint8Array(100));
  let view = host.op()!;
  while (!view.download?.received) { await tick(); view = host.op()!; }
  assert.deepEqual(view.download, { received: 100, total: 200 });
  push!(new Uint8Array(100));
  closeStream!();
  assert.equal(await message, '主机安装包校验失败，已拒绝更新。');
  const failed = host.op()!;
  assert.equal(failed.done, 'failed');
  assert.equal(failed.code, '主机安装包校验失败，已拒绝更新。');
  // The launcher consumes the end state after showing it once: a reopened page shows no operation at all.
  host.clearOp();
  assert.equal(host.op(), undefined);
});

test('the login item switch writes the Mac login item', async t => {
  const f = app(t, 'committed');
  await f.host.boot();
  f.host.actions.openAtLogin(true);
  assert.deepEqual(f.login.settings, { openAtLogin: true });
  assert.equal(f.menus.at(-1)!.find(item => item.label === '开机自启')!.checked, true);
});

test('pickOffer chooses the newest newer channel package and none otherwise', () => {
  const channel = { version: B, sha256: sha('b'), platform: 'darwin/arm64' as const, url: 'https://x/y' };
  const older = { version: A, sha256: sha('a'), platform: 'darwin/arm64' as const, url: 'https://x/z' };
  assert.equal(pickOffer(A, channel)?.version, B);
  assert.equal(pickOffer(B, channel), undefined);
  assert.equal(pickOffer(A, older), undefined);
  assert.equal(pickOffer('', channel, older)?.version, B);
  assert.equal(pickOffer(A), undefined);
});

test('a Mac uninstall runs hostop uninstall, told to delete the data only when ticked, then drops the login item', async t => {
  for (const deleteData of [false, true]) {
    const f = app(t, 'committed', [], deleteData);
    await f.host.boot();
    f.host.actions.openAtLogin(true);
    f.host.actions.uninstall();
    assert.equal(await f.message, '本机主机已卸载，工作空间保留。');
    assert.deepEqual(f.launched[0].slice(5), ['--from', A, '--client', 'mac-app', ...(deleteData ? ['--delete-data'] : [])]);
    assert.equal(f.launched[0][2], 'uninstall');
    assert.deepEqual(f.login.settings, { openAtLogin: false });
    assert.equal(existsSync(f.paths.state), !deleteData);
    assert.equal(f.host.running, false);
  }
});

/** An installed host whose hostop ends an uninstall in the real one's order; the app supervises it for real. */
function uninstallingHost(t: TestContext, deleteData = false, over: Partial<DarwinAppDeps> = {}) {
  const paths = home(t), dir = join(paths.releases, A), started = join(paths.home, 'started');
  release(paths, A, 'a');
  symlinkSync(`releases/${A}`, paths.current);
  // Nothing listens there, so the built-in AIHub is never ready and the station never started.
  writeFileSync(join(paths.hostDir, 'host.json'), JSON.stringify({ port: 23210, aihubPort: 23211 }));
  for (const name of ['bin', 'runtime/bin', 'hostop']) mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, 'bin/pf'), '#!/bin/sh\n[ "$1" = aihub ] && exec sleep 60\n', { mode: 0o755 });
  writeFileSync(join(dir, 'runtime/bin/node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(dir, 'hostop/hostop.mjs'), `
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
const { install, state, hostDir } = ${JSON.stringify(paths)};
appendFileSync(${JSON.stringify(started)}, JSON.stringify(process.argv.slice(2)) + '\\n');
mkdirSync(hostDir + '/ops', { recursive: true });
writeFileSync(hostDir + '/hold', '');
await new Promise(resolve => setTimeout(resolve, 800));
rmSync(install, { recursive: true });
appendFileSync(hostDir + '/ops/' + process.argv[4] + '.jsonl', JSON.stringify({ t: 'now', attempt: 1, step: 'uninstall-files', ev: 'committed' }) + '\\n');
rmSync(hostDir + '/host-op.json', { force: true });
if (process.argv.includes('--delete-data')) rmSync(state, { recursive: true });
`);
  let ended = false;
  t.after(() => { ended = true; });
  const f = loneHost(t, {
    paths, confirmUninstall: async () => ({ deleteData }), launch: undefined,
    // Longer than the supervisor's own poll: it acts on what hostop took away before the app looks again.
    wait: () => new Promise(resolve => { if (!ended) setTimeout(resolve, 500); }),
    start: (p, onCrash) => startDarwinHost(p, onCrash, {
      supervise: superviseDarwinHost, clear: async () => {},
      resume: p => resumeInterruptedOp(p, argv => {
        const child = spawnDetached(argv);
        // The resumed hostop takes over the record, which names a live process from then on.
        writeFileSync(p.hostOp, JSON.stringify({ ...JSON.parse(readFileSync(p.hostOp, 'utf8')), ...processOwner(child.pid!) }));
      }),
    }),
    ...over,
  });
  return { ...f, paths, dir, started: () => readFileSync(started, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as string[]) };
}

test('a Mac uninstall that deletes the data leaves nothing behind', { timeout: 40_000 }, async t => {
  for (const deleteData of [true, false]) {
    const f = uninstallingHost(t, deleteData);
    await f.host.boot();
    f.host.actions.uninstall();
    assert.equal(await f.message, '本机主机已卸载，工作空间保留。');
    // Whatever still ran would have started a service again, and its log with it, by now.
    await new Promise(resolve => setTimeout(resolve, 1_000));
    assert.deepEqual(f.started().map(argv => argv.slice(3)), [['--from', A, '--client', 'mac-app', ...(deleteData ? ['--delete-data'] : [])]]);
    assert.deepEqual([existsSync(f.paths.install), existsSync(f.paths.state)], [false, !deleteData]);
    assert.deepEqual(f.notes, ['本机主机已卸载，工作空间保留。']);
    assert.equal(f.host.running, false);
  }
});

test('an uninstall cut off midway still deletes the data after the app reopens', { timeout: 40_000 }, async t => {
  const f = uninstallingHost(t, false, {
    // A slow network: the resumed hostop is done before the channel answers.
    channel: async () => {
      while (existsSync(f.paths.state)) await new Promise(resolve => setTimeout(resolve, 50));
      return undefined;
    },
  });
  writeFileSync(f.paths.hold, '');
  const args = ['uninstall', '--op', 'op_1', '--from', A, '--client', 'mac-app', '--delete-data'];
  writeFileSync(f.paths.hostOp, interruptedOp({ kind: 'uninstall', to: undefined, step: 'uninstall-files',
    cmd: [join(f.dir, 'runtime/bin/node'), join(f.dir, 'hostop/hostop.mjs'), ...args] }));
  await f.host.boot();
  assert.equal(await f.message, '本机主机已卸载，工作空间保留。');
  assert.deepEqual(f.started(), [[...args, '--resume']]);
  assert.deepEqual([existsSync(f.paths.install), existsSync(f.paths.state)], [false, false]);
  assert.equal(f.host.op()?.done, 'committed');
  assert.equal(f.host.running, false);
});

test('the app update first pauses the local host and refuses while a host operation runs', async t => {
  const f = app(t, 'committed', [false, false]);
  const pf = join(f.paths.releases, A, 'bin/pf');
  mkdirSync(join(f.paths.releases, A, 'bin'));
  const reply = (idle: boolean) => writeFileSync(pf, `#!/bin/sh\necho "$*" >> "${f.paths.home}/pf.log"\necho '{"paused":true,"idle":${idle}}'\n`, { mode: 0o755 });
  await f.host.boot();
  reply(true);
  assert.equal(await f.host.pauseForUpdate(), true);
  reply(false);
  // Not idle: the user neither forces nor waits, so the update is dropped and the host takes work again.
  assert.equal(await f.host.pauseForUpdate(), false);
  // Every call names the host's own engine: its config file and socket, not any account-wide defaults.
  const flags = `--config ${join(f.paths.state, 'config', 'config.toml')} --socket ${join(f.paths.state, 'engine', 'daemon.sock')}`;
  assert.deepEqual(readFileSync(join(f.paths.home, 'pf.log'), 'utf8').trim().split('\n'),
    [`${flags} --json pause --host`, `${flags} --json pause --host`, `${flags} --json resume --host`]);
  writeFileSync(f.paths.hostOp, opState({}));
  assert.equal(await f.host.pauseForUpdate(), false);
});

/** A darwinLocalHost whose node answers from an offline stand-in CLI (no tailnet, no binaries). */
function nodeApp(t: TestContext, cli: TailscaleCli, launched: (readonly string[])[], opened: string[], ipc?: string[]) {
  const paths = home(t);
  release(paths, A, 'a');
  symlinkSync(`releases/${A}`, paths.current);
  writeFileSync(join(paths.hostDir, 'host.json'), JSON.stringify({ port: 30143 }));
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu() {}, setToolTip() {} }, notify() {}, confirm: async () => false, confirmUninstall: async () => undefined,
    open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
    fetch: async () => { throw new Error('no download expected'); }, channel: async () => undefined,
    openExternal: url => opened.push(url), tailscaleCli: cli,
    start: async () => ({ quit: async () => true }), wait: async () => {},
    ...(ipc && { ipc: { handle: (channel: string) => ipc.push(channel) } }),
    launch(argv) {
      launched.push(argv);
      mkdirSync(join(paths.hostDir, 'ops'), { recursive: true });
      writeFileSync(join(paths.hostDir, 'ops', `${argv[4]}.jsonl`), `${JSON.stringify({ t: 'now', attempt: 1, step: 'readdress-apply', ev: 'committed' })}\n`);
    },
  });
  t.after(() => host.quit());
  return { paths, host };
}

test('login opens the browser link, then Serve and the readdress put the host on ts.net', async t => {
  const dns = 'mac.tail.ts.net';
  const opened: string[] = [];
  const serveCalls: (readonly string[])[] = [];
  let loginPolls = 0;
  let signedIn = false;
  const cli: TailscaleCli = async args => {
    if (args[0] === 'status') {
      // The browser page the login opens shows once before the login completes.
      if (!signedIn || ++loginPolls === 1) return { code: 0, stdout: JSON.stringify({ BackendState: 'NeedsLogin', AuthURL: 'https://login.example/x' }), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: `${dns}.` }, CertDomains: [dns] }), stderr: '' };
    }
    if (args[0] === 'up') { signedIn = true; return { code: 0, stdout: '', stderr: '' }; }
    if (args[0] === 'serve' && args[1] === 'status') {
      if (!serveCalls.length) return { code: 0, stdout: '{}', stderr: '' };
      const web = Object.fromEntries([443, 8443].map((port, i) =>
        [`${dns}:${port}`, { Handlers: { '/': { Proxy: `http://127.0.0.1:${30143 + i}` } } }]));
      return { code: 0, stdout: JSON.stringify({ TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } }, Web: web }), stderr: '' };
    }
    serveCalls.push([...args]);
    return { code: 0, stdout: '', stderr: '' };
  };
  const launched: (readonly string[])[] = [];
  const channels: string[] = [];
  const { host } = nodeApp(t, cli, launched, opened, channels);
  const before = await host.mobile.state();
  assert.equal(before.phase, 'signed-out');
  assert.deepEqual(channels.sort(), ['client-mobile-access:login', 'client-mobile-access:set-enabled', 'client-mobile-access:state']);
  assert.deepEqual(await host.mobile.login('mac-node'), { ok: true });
  assert.deepEqual(opened, ['https://login.example/x']);
  assert.ok(serveCalls.some(args => args.join(' ').includes('--https=443') && args.includes('http://127.0.0.1:30143')));
  assert.ok(serveCalls.some(args => args.join(' ').includes('--https=8443') && args.includes('http://127.0.0.1:30144')));
  assert.equal(launched[0]![2], 'readdress');
  assert.deepEqual(launched[0]!.slice(5), ['--client', 'mac-app', '--address', dns]);
  const after = await host.mobile.state();
  assert.equal(after.phase, 'serving');
  assert.equal(after.dnsName, dns);
  assert.deepEqual(await host.mobile.setEnabled(false), { ok: true });
  const off = await host.mobile.state();
  assert.equal(off.phase, 'off');
});

test('a login refused while one runs; a tailnet without HTTPS certificates names the reason', async t => {
  const cli: TailscaleCli = async args => {
    if (args[0] === 'up') return { code: 0, stdout: '', stderr: '' };
    return { code: 0, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'mac.tail.ts.net.' }, CertDomains: [] }), stderr: '' };
  };
  const { paths, host } = nodeApp(t, cli, [], []);
  writeFileSync(join(paths.hostDir, 'host.json'), JSON.stringify({ port: 30143 }));
  const first = host.mobile.login('');
  assert.deepEqual(await host.mobile.login(''), { ok: false, code: 'busy', message: '上一次登录或发布还没有结束，请稍候。' });
  assert.deepEqual(await first, { ok: false, code: 'https-unavailable',
    message: 'tailnet 未启用 HTTPS 证书，手机无法经 ts.net 访问；请在 Tailscale 管理后台的 DNS 页开启后重试。' });
});

test('a local install beside the account\'s own running pf says so once and still installs', async t => {
  const f = app(t, 'committed');
  await f.host.boot();
  // The account's own pf answers on the account socket: one sentence, then the ordinary install flow.
  const socket = join(f.paths.home, '.local/share/polyforge/daemon.sock');
  mkdirSync(join(socket, '..'), { recursive: true });
  const server = createServer(() => {});
  await new Promise<void>(resolve => server.listen(socket, resolve));
  try {
    f.host.actions.install();
    assert.equal(await f.message, WORKSTATION_COPY.check.otherPf);
    for (let i = 0; i < 200 && !f.launched.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.launched.length, 1);
  } finally {
    server.close();
  }
});

/** A darwinLocalHost with this file's standing deps; `over` patches what each one needs (its hostop reports an
 * exit when the launch handle is patched in — the early-exit window needs the real handle). */
function loneHost(t: TestContext, over: Partial<DarwinAppDeps> = {}) {
  const paths = over.paths ?? home(t);
  release(paths, A, 'a');
  release(paths, B, 'b');
  if (!over.paths) symlinkSync(`releases/${A}`, paths.current);
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  let notified: (message: string) => void = () => {};
  const notes: string[] = [];
  const message = new Promise<string>(resolve => { notified = resolve; });
  const menus: MenuItemConstructorOptions[][] = [];
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu: items => menus.push(items), setToolTip() {} }, notify: text => { notes.push(text); notified(text); }, confirm: async () => false,
    confirmUninstall: async () => undefined, open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
    fetch: async () => { throw new Error('no download expected'); }, openExternal: () => {},
    channel: async () => ({ version: B, sha256: sha('b'), platform: 'darwin/arm64', url: 'https://dl.example/x.tar' }),
    start: async () => ({ quit: async () => true }), wait: async () => {},
    launch() { throw new Error('no operation expected'); },
    ...over,
  });
  t.after(() => host.quit());
  return { paths, host, menus, message, notes };
}

/** A hostop that exits at once: `logText` lands in its log, and `opEvent` (the full event) its record. */
function exitingLaunch(logText?: string, opEvent?: Record<string, unknown>): NonNullable<DarwinAppDeps['launch']> {
  return (argv, logFile) => {
    mkdirSync(dirname(logFile), { recursive: true });
    if (logText !== undefined) writeFileSync(logFile, logText);
    if (opEvent !== undefined) {
      const ops = join(dirname(dirname(logFile)), 'ops');
      mkdirSync(ops, { recursive: true });
      writeFileSync(join(ops, `${argv[4]}.jsonl`), `${JSON.stringify(opEvent)}\n`);
    }
    const exits: (() => void)[] = [];
    setImmediate(() => { for (const fire of exits) fire(); });
    const handle: OpChild = { once(_event, listener) { exits.push(listener); return handle; } };
    return handle;
  };
}

test('a hostop that exits before recording anything ends the row failed with its log tail', async t => {
  const f = loneHost(t, { launch: exitingLaunch('hostop: missing release\nhostop: giving up\n') });
  await f.host.boot();
  f.host.actions.install();
  assert.equal(await f.message, '本机主机操作失败，主机已停住，需要处理。（hostop-exited-early）');
  const view = f.host.op()!;
  assert.deepEqual(view, { kind: 'upgrade', version: B, startedAt: view.startedAt,
    done: 'failed', code: 'hostop-exited-early', log: 'hostop: missing release\nhostop: giving up' });
});

test('a hostop that exits after its record is no early exit', async t => {
  const f = loneHost(t, { launch: exitingLaunch(undefined, { t: 'now', attempt: 1, step: 'verify', ev: 'committed' }) });
  await f.host.boot();
  f.host.actions.install();
  assert.equal(await f.message, '本机主机已更新。');
  assert.equal(f.host.op()!.done, 'committed');
});

test('spawnDetached appends the child\'s output to the log, creating the state\'s directory', async t => {
  const paths = home(t);
  const logFile = join(paths.hostDir, 'logs', 'hostop.log');
  const child = spawnDetached([process.execPath, '-e', 'console.log("hostop speaks")'], logFile);
  await new Promise<void>(resolve => child.once('exit', () => resolve()));
  await new Promise(setImmediate);
  assert.match(readFileSync(logFile, 'utf8'), /hostop speaks/);
});

test('the local offer rules: channel identity must match the client, a dev client reinstalls a non-dev host', () => {
  const channel = { version: B, sha256: sha('b'), platform: 'darwin/arm64' as const, url: 'https://dl.example/x.tar' };
  const devChannel = { version: '0.3.0-dev.20261215.1', sha256: sha('d'), platform: 'darwin/arm64' as const, url: 'https://dl.example/dev.tar' };
  // A channel client takes only a non-development channel candidate newer than installed.
  assert.equal(localHostOffer(A, '0.3.0-rc.5', channel)?.version, B);
  assert.equal(localHostOffer(B, '0.3.0-rc.5', channel), undefined);
  assert.equal(localHostOffer(A, '0.3.0-rc.5', devChannel), undefined);
  // A development client never takes the ordinary channel, only the dev channel; a non-dev host needs reinstalling.
  assert.equal(localHostOffer(A, '0.3.0-dev.20261215.2', channel), undefined);
  assert.equal(localHostOffer(A, '0.3.0-dev.20261215.2', devChannel)?.version, devChannel.version);
  assert.equal(localHostOffer('0.3.0-dev.20261216.1', '0.3.0-dev.20261215.2', devChannel), undefined);
  assert.equal(localHostOffer(A, '0.3.0-rc.5'), undefined);
});

test('a development client gets the dev channel offer and sees that a non-development host needs reinstalling', async t => {
  const devChannel = { version: '0.3.0-dev.20261215.1', sha256: sha('d'), platform: 'darwin/arm64' as const, url: 'https://dl.example/dev.tar' };
  const { host, menus } = loneHost(t, { clientVersion: '0.3.0-dev.20261215.2', channel: async () => devChannel });
  await host.boot();
  assert.equal(labels(menus.at(-1)!).includes('本机主机需要重装'), true);
  assert.equal(labels(menus.at(-1)!).includes(`重新安装本机主机到 ${devChannel.version}`), true);
});

test('a development client with no channel offer reports no installable version without a notification', async t => {
  const { host, notes } = loneHost(t, { clientVersion: '0.3.0-dev.20261215.2', channel: async () => undefined });
  await host.boot();
  host.actions.install();
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  let view = host.op()!;
  for (let polls = 0; view.done === undefined && polls < 200; polls++) { await tick(); view = host.op()!; }
  assert.deepEqual({ ...view, startedAt: 'x' }, { kind: 'install', startedAt: 'x', done: 'failed', code: '没有可安装的本机主机版本。' });
  assert.deepEqual(notes, []);
});

test('the station log excerpt carries the last pf daemon line and the tail; the tail helper caps its lines', t => {
  const paths = home(t);
  const logDir = join(paths.hostDir, 'logs');
  mkdirSync(logDir, { recursive: true });
  const file = join(logDir, 'station.log');
  // The verdict line sits before the tail window: the excerpt names it first, then the last 20 lines.
  writeFileSync(file, ['pf daemon: refusing to start: no engine', ...Array.from({ length: 25 }, (_, i) => `line ${i}`)].join('\n'));
  const excerpt = stationLogExcerpt(paths).split('\n');
  assert.equal(excerpt[0], 'pf daemon: refusing to start: no engine');
  assert.equal(excerpt.length, 21);
  assert.equal(excerpt.at(-1), 'line 24');
  // The verdict inside the tail is not named twice.
  writeFileSync(file, 'first\npf daemon: down\nlast');
  assert.equal(stationLogExcerpt(paths), 'first\npf daemon: down\nlast');
  assert.equal(stationLogExcerpt(paths), readFileSync(file, 'utf8'));
  // Only a verdict after the latest supervisor start marker is named as current.
  const marked = ['pf daemon: old verdict', '--- polyforge start 2026-12-16T12:00:00.000Z ---',
    ...Array.from({ length: 25 }, (_, i) => `line ${i}`), 'pf daemon: new verdict'].join('\n');
  const excerptMarked = stationLogExcerptText(marked);
  assert.equal(excerptMarked.includes('old verdict'), false);
  assert.equal(excerptMarked.split('\n').at(-1), 'pf daemon: new verdict');
  assert.equal(excerptMarked.split('\n').length, 20);
  const noVerdict = stationLogExcerptText(['pf daemon: old verdict', '--- polyforge start 2026-12-16T12:00:00.000Z ---',
    ...Array.from({ length: 25 }, (_, i) => `line ${i}`)].join('\n'));
  assert.equal(noVerdict.includes('old verdict'), false);
  assert.equal(noVerdict.split('\n').at(-1), 'line 24');
  writeFileSync(join(logDir, 'hostop.log'), ['one', 'two', 'three', 'four', 'five', 'six'].join('\n'));
  assert.equal(hostLogTail(join(logDir, 'hostop.log'), 5), 'two\nthree\nfour\nfive\nsix');
  rmSync(join(paths.hostDir, 'host-op.json'), { force: true });
  assert.equal(hostLogTail(join(paths.hostDir, 'no-such.log'), 5), '');
});

test('the busy check and the pause reach the host\'s own engine with its config and socket', async t => {
  const paths = home(t);
  const asked: string[][] = [];
  const run = async (file: string, args: string[]) => {
    asked.push([file, ...args]);
    return { code: 0, stdout: asked.length === 1 ? '{"queue":{"running":1},"tasks":{"running":0}}' : '{"paused":true,"idle":true}' };
  };
  assert.equal(await hostBusy(paths, run), true);
  assert.equal(await setHostPaused(paths, true, run), true);
  const flags = ['--config', join(paths.state, 'config', 'config.toml'), '--socket', join(paths.state, 'engine', 'daemon.sock')];
  assert.deepEqual(asked, [
    [join(paths.current, 'bin/pf'), ...flags, '--json', 'ops', 'status'],
    [join(paths.current, 'bin/pf'), ...flags, '--json', 'pause', '--host'],
  ]);
});

test('a hostop whose spawn fails (an error, no exit) ends the row failed the same way', async t => {
  const f = loneHost(t, { launch: () => {
    const errors: (() => void)[] = [];
    setImmediate(() => { for (const fire of errors) fire(); });
    const handle: OpChild = { once(event, listener) { if (event === 'error') errors.push(listener); return handle; } };
    return handle;
  } });
  await f.host.boot();
  f.host.actions.install();
  assert.equal(await f.message, '本机主机操作失败，主机已停住，需要处理。（hostop-exited-early）');
  const view = f.host.op()!;
  assert.deepEqual({ ...view, startedAt: 'x' }, { kind: 'upgrade', version: B, startedAt: 'x', done: 'failed', code: 'hostop-exited-early' });
});

test('a hostop that exits long after its launch, leaving no record, still ends the row failed', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const paths = home(t);
  release(paths, A, 'a');
  release(paths, B, 'b');
  symlinkSync(`releases/${A}`, paths.current);
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  const gates: (() => void)[] = [];
  const listeners: (() => void)[] = [];
  const handle: OpChild = { once(_event, listener) { listeners.push(listener); return handle; } };
  let notified: (message: string) => void = () => {};
  const message = new Promise<string>(resolve => { notified = resolve; });
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu() {}, setToolTip() {} }, notify: text => notified(text), confirm: async () => false,
    confirmUninstall: async () => undefined, open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
    fetch: async () => { throw new Error('no download expected'); }, openExternal: () => {},
    channel: async () => ({ version: B, sha256: sha('b'), platform: 'darwin/arm64', url: 'https://dl.example/x.tar' }),
    start: async () => ({ quit: async () => true }),
    wait: () => new Promise<void>(resolve => { gates.push(resolve); }),
    launch: () => handle,
  });
  t.after(() => host.quit());
  await host.boot();
  host.actions.install();
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const untilGate = async () => { while (!gates.length) await tick(); };
  await untilGate();
  // Far past any launch-time grace: the process is only now gone, and it never left a record.
  t.mock.timers.tick(60_000);
  gates.shift()!();
  await untilGate();
  for (const fire of listeners) fire();
  gates.shift()!();
  assert.equal(await message, '本机主机操作失败，主机已停住，需要处理。（hostop-exited-early）');
  assert.equal(host.op()!.code, 'hostop-exited-early');
});

test('a readiness failure that rolls back keeps the station log excerpt in the row\'s view', async t => {
  const f = loneHost(t, { launch: exitingLaunch(undefined,
    { t: 'now', attempt: 1, step: 'verify', ev: 'rolled-back', code: 'hostop-readiness-timeout' }) });
  await f.host.boot();
  mkdirSync(join(f.paths.hostDir, 'logs'), { recursive: true });
  writeFileSync(join(f.paths.hostDir, 'logs', 'station.log'), 'pf daemon: refusing to start: no engine\nstation line\n');
  f.host.actions.install();
  assert.equal(await f.message, '本机主机更新失败，已回到原版本。（hostop-readiness-timeout）');
  const view = f.host.op()!;
  assert.equal(view.done, 'rolled-back');
  assert.equal(view.code, 'hostop-readiness-timeout');
  assert.equal(view.log, 'pf daemon: refusing to start: no engine\nstation line');
});

test('a failed spawn writes its error into the log and emits no exit', async t => {
  const paths = home(t);
  const logFile = join(paths.hostDir, 'logs', 'hostop.log');
  const child = spawnDetached([join(paths.hostDir, 'no-such-binary'), 'upgrade'], logFile);
  let exited = false;
  child.once('exit', () => { exited = true; });
  await new Promise(resolve => child.once('error', resolve));
  await new Promise(setImmediate);
  assert.equal(exited, false);
  assert.match(readFileSync(logFile, 'utf8'), /no-such-binary/);
});

test('the local host wiring reports the release version, not the package version', () => {
  // The packaged app's own version is Resources/release.json's; the injected clientVersion of these unit tests
  // cannot see the wiring in main/index.ts.
  const source = ts.createSourceFile('index.ts', readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf-8'),
    ts.ScriptTarget.Latest, true);
  const versions: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'darwinLocalHost') {
      const inside = (nested: ts.Node): void => {
        if (ts.isPropertyAssignment(nested) && ts.isIdentifier(nested.name) && nested.name.text === 'clientVersion')
          versions.push(nested.initializer.getText(source));
        else if (ts.isShorthandPropertyAssignment(nested) && nested.name.text === 'clientVersion') versions.push('clientVersion');
        nested.forEachChild(inside);
      };
      node.forEachChild(inside);
    }
    node.forEachChild(visit);
  };
  visit(source);
  assert.deepEqual(versions, ['clientVersion', 'clientVersion']);
  assert.ok(source.text.includes('const clientVersion = (packageRelease ?? app.getVersion()).replace(/^v/, \'\')'));
  assert.ok(source.text.includes("const release = process.platform === 'darwin' ? packageRelease : undefined;"));
});

const interruptedOp = (patch: object = {}) => opState({ id: 'op_1', kind: 'upgrade', from: A, to: B,
  cmd: ['/r/node', '/r/hostop.mjs', 'upgrade', '--op', 'op_1'], step: 'host-files',
  startedAt: '2026-12-16T00:00:00.000Z', ...patch });
test('an operation begun before the app started is followed to its end, its process gone or alive', async t => {
  for (const alive of [false, true]) {
    const paths = home(t);
    release(paths, A, 'a');
    release(paths, B, 'b');
    symlinkSync(`releases/${A}`, paths.current);
    mkdirSync(join(paths.hostDir, 'ops'), { recursive: true });
    writeFileSync(paths.hostOp, interruptedOp(alive ? { ...currentOwner() } : {}));
    writeFileSync(join(paths.hostDir, 'ops', 'op_1.jsonl'),
      `${JSON.stringify({ t: 'now', attempt: 1, step: 'host-files', ev: 'step' })}\n`);
    const menus: MenuItemConstructorOptions[][] = [];
    const notes: string[] = [];
    const launched: (readonly string[])[] = [];
    const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
    const host = darwinLocalHost({
      paths, platform: 'darwin', login,
      tray: { setMenu: items => menus.push(items), setToolTip() {} }, notify: text => notes.push(text), confirm: async () => false,
      confirmUninstall: async () => undefined, open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
      fetch: async () => { throw new Error('no download expected'); }, openExternal: () => {},
      channel: async () => undefined,
      start: (p, onCrash) => startDarwinHost(p, onCrash, {
        supervise: () => ({ quit: async () => true }),
        clear: async () => {},
        resume: p => resumeInterruptedOp(p, argv => {
          launched.push(argv);
          // The relaunched hostop takes over the record, now owned by a live process.
          writeFileSync(p.hostOp, interruptedOp({ ...currentOwner() }));
        }),
      }),
      wait: () => new Promise(resolve => { if (existsSync(paths.hostDir)) setTimeout(resolve, 5); }),
    });
    t.after(() => host.quit());
    await host.boot();
    await t.waitFor(() => assert.equal(labels(menus.at(-1)!)[0], '主机操作进行中：host-files'), { timeout: 20_000 });
    if (alive) assert.deepEqual(launched, []);
    else assert.deepEqual(launched, [['/r/node', '/r/hostop.mjs', 'upgrade', '--op', 'op_1', '--resume']]);
    writeFileSync(join(paths.hostDir, 'ops', 'op_1.jsonl'),
      `${JSON.stringify({ t: 'now', attempt: 1, step: 'verify', ev: 'committed' })}\n`);
    rmSync(paths.hostOp, { force: true });
    await t.waitFor(() => assert.equal(labels(menus.at(-1)!)[0], '本机主机运行中'), { timeout: 20_000 });
    await t.waitFor(() => assert.deepEqual(notes, ['本机主机已更新。']), { timeout: 20_000 });
  }
});
test('a resume clicked while the app still boots leaves one follower of the interrupted install', async t => {
  const paths = home(t);
  mkdirSync(join(paths.hostDir, 'ops'), { recursive: true });
  const cmd = ['/r/node', '/r/hostop.mjs', 'install', '--op', 'op_1'];
  // A first install interrupted before `current` exists, its process gone and its record not stuck.
  writeFileSync(paths.hostOp, interruptedOp({ kind: 'install', from: undefined, to: B, cmd }));
  const log = join(paths.hostDir, 'ops', 'op_1.jsonl');
  writeFileSync(log, `${JSON.stringify({ t: 'now', attempt: 1, step: 'host-files', ev: 'step' })}\n`);
  const notes: string[] = [];
  const launched: (readonly string[])[] = [];
  const channelStarted = Promise.withResolvers<void>();
  let resolveChannel = () => {};
  let held = false;
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu() {}, setToolTip() {} }, notify: text => notes.push(text), confirm: async () => false,
    confirmUninstall: async () => undefined, open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
    fetch: async () => { throw new Error('no download expected'); }, openExternal: () => {},
    // boot's refreshOffer() waits here until the launcher's 续跑 click has happened.
    channel: () => {
      if (held) return Promise.resolve(undefined);
      held = true;
      channelStarted.resolve();
      return new Promise<undefined>(resolve => { resolveChannel = () => resolve(undefined); });
    },
    launch(argv) {
      launched.push(argv);
      // The resumed hostop takes over the record with a live owner.
      writeFileSync(paths.hostOp, interruptedOp({ ...currentOwner(), kind: 'install', from: undefined, to: B, cmd }));
    },
    wait: () => new Promise(resolve => { if (existsSync(paths.hostDir)) setTimeout(resolve, 5); }),
  });
  t.after(() => host.quit());
  const booting = host.boot();
  await channelStarted.promise;
  assert.equal(host.actions.resume(), true);
  resolveChannel();
  await booting;
  writeFileSync(log, `${JSON.stringify({ t: 'now', attempt: 1, step: 'verify', ev: 'committed' })}\n`);
  rmSync(paths.hostOp, { force: true });
  await t.waitFor(() => assert.ok(notes.length >= 1), { timeout: 20_000 });
  // Give a second follower time to end the same operation again.
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(launched, [[...cmd, '--resume']]);
  assert.deepEqual(notes, ['本机主机已更新。']);
});

test('resuming a dead local operation follows the same poll loop to its end and leaves the supervisor running', async t => {
  const paths = home(t);
  release(paths, A, 'a');
  release(paths, B, 'b');
  symlinkSync(`releases/${A}`, paths.current);
  writeFileSync(paths.hostOp, interruptedOp());
  const gates: (() => void)[] = [];
  const launched: (readonly string[])[] = [];
  const notes: string[] = [];
  let starts = 0;
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu() {}, setToolTip() {} }, notify: text => notes.push(text), confirm: async () => false,
    confirmUninstall: async () => undefined, open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
    fetch: async () => { throw new Error('no download expected'); }, openExternal: () => {},
    channel: async () => undefined,
    start: async () => { starts += 1; return { quit: async () => true }; },
    wait: () => new Promise<void>(resolve => { gates.push(resolve); }),
    launch(argv) {
      launched.push(argv);
      // The resumed hostop takes over the record (no dead host-op.json left) and logs its progress.
      rmSync(paths.hostOp, { force: true });
      mkdirSync(join(paths.hostDir, 'ops'), { recursive: true });
      writeFileSync(join(paths.hostDir, 'ops', `${argv[4]}.jsonl`),
        `${JSON.stringify({ t: 'now', attempt: 1, step: 'host-files', ev: 'step' })}\n`);
    },
  });
  t.after(() => host.quit());
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const untilGate = async () => { while (!gates.length) await tick(); };
  assert.equal(host.actions.resume(), true);
  assert.deepEqual(launched, [['/r/node', '/r/hostop.mjs', 'upgrade', '--op', 'op_1', '--resume']]);
  assert.equal(host.op()?.kind, 'upgrade');
  assert.equal(host.op()?.version, B);
  assert.equal(host.op()?.startedAt, '2026-12-16T00:00:00.000Z');
  await untilGate();
  gates.shift()!();
  await untilGate();
  assert.equal(host.op()?.step, 'host-files');
  assert.equal(host.running, true);
  assert.equal(starts, 1);
  writeFileSync(join(paths.hostDir, 'ops', 'op_1.jsonl'),
    `${JSON.stringify({ t: 'now', attempt: 1, step: 'verify', ev: 'committed' })}\n`);
  gates.shift()!();
  for (let i = 0; i < 100 && host.op()?.done === undefined; i++) await tick();
  assert.equal(host.op()?.done, 'committed');
  assert.equal(notes.at(-1), '本机主机已更新。');
  assert.equal(host.running, true);
});
test('resume refuses a stuck record and an absent record without starting anything', async t => {
  const paths = home(t);
  writeFileSync(paths.hostOp, interruptedOp({ phase: 'stuck' }));
  let launched = 0;
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu() {}, setToolTip() {} }, notify() {}, confirm: async () => false,
    confirmUninstall: async () => undefined, open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
    fetch: async () => { throw new Error('no download expected'); }, openExternal: () => {},
    channel: async () => undefined, start: async () => ({ quit: async () => true }), wait: async () => {},
    launch() { launched += 1; return undefined; },
  });
  t.after(() => host.quit());
  assert.equal(host.actions.resume(), false);
  assert.equal(host.op()?.interrupted?.resumable, false);
  assert.equal(launched, 0);
  rmSync(paths.hostOp, { force: true });
  assert.equal(host.actions.resume(), false);
  assert.equal(host.op(), undefined);
  assert.equal(launched, 0);
});

/** This Mac with an operation a failed run left stuck; `ends` is what each launched hostop leaves behind. */
function stuckHost(t: TestContext, { offer, ends, record = {}, installed = true }:
  { offer?: string; ends: 'committed' | 'failed' | 'no-claim'; record?: object; installed?: boolean }) {
  const paths = home(t);
  release(paths, A, 'a');
  release(paths, B, 'b');
  if (installed) symlinkSync(`releases/${A}`, paths.current);
  writeFileSync(join(paths.hostDir, 'host.json'), JSON.stringify({ port: 30143, aihubPort: 8420 }));
  mkdirSync(join(paths.hostDir, 'ops'), { recursive: true });
  const event = (ev: string, code?: string) => `${JSON.stringify({ t: 'now', attempt: 1, step: 'verify', ev, code })}\n`;
  writeFileSync(paths.hostOp, interruptedOp({ kind: 'install', from: undefined, to: A, phase: 'stuck', ...record }));
  writeFileSync(join(paths.hostDir, 'ops', 'op_1.jsonl'), event('fail', 'hostop-app-stop-timeout') + event('failed', 'hostop-app-stop-timeout'));
  const menus: MenuItemConstructorOptions[][] = [];
  const launched: (readonly string[])[] = [];
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  const done = Promise.withResolvers<void>();
  // Real polls would be 2 s apart; a run that never ends must not starve the test's own timers.
  const wait = () => new Promise<void>(resolve => { if (existsSync(paths.hostDir)) setTimeout(resolve, 1); });
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu: items => menus.push(items), setToolTip() {} }, notify: () => done.resolve(), confirm: async () => true,
    confirmUninstall: async () => undefined, open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
    fetch: async () => { throw new Error('no download expected'); }, openExternal: () => {},
    channel: async () => offer ? { version: offer, sha256: sha('b'), platform: 'darwin/arm64' as const, url: 'https://dl.example/x.tar' } : undefined,
    start: async () => ({ quit: async () => true }), wait,
    launch(argv) {
      launched.push(argv);
      if (ends === 'no-claim') return exitingLaunch('hostop: blocked\n')(argv, join(paths.hostDir, 'logs/hostop.log'));
      writeFileSync(join(paths.hostDir, 'ops', `${argv[4]}.jsonl`), ends === 'committed' ? event('committed') : event('failed', 'hostop-readiness-timeout'));
      if (ends === 'committed') rmSync(paths.hostOp);
      else writeFileSync(paths.hostOp, interruptedOp({ id: argv[4], kind: 'install', from: A, to: A, phase: 'stuck' }));
    },
  });
  t.after(() => host.quit());
  /** The menu settles a moment after the operation's notification. */
  const menu = async (head: string) => {
    await t.waitFor(() => assert.equal(labels(menus.at(-1)!)[0], head), { timeout: 20_000 });
    return labels(menus.at(-1)!);
  };
  return { paths, host, launched, menu, done: done.promise };
}

test('an install that did not finish says so with its reason, and 重新安装 runs an install that takes it over', async t => {
  // The channel has a newer host: it is installed. Without one, the installed version is installed again.
  for (const [offer, version] of [[B, B], [undefined, A]] as const) {
    const f = stuckHost(t, { offer, ends: 'committed' });
    await f.host.boot();
    assert.equal(f.host.unfinished, true);
    assert.deepEqual(f.host.op()?.interrupted, { id: 'op_1', kind: 'install', step: 'host-files', startedAt: '2026-12-16T00:00:00.000Z',
      to: A, resumable: false, code: 'hostop-app-stop-timeout' });
    assert.equal((await f.menu('本机主机安装没有完成')).includes('重新安装本机主机'), true);
    f.host.actions.install();
    await f.done;
    assert.equal(f.launched.length, 1);
    assert.equal(f.launched[0][1], join(f.paths.releases, version, 'hostop/hostop.mjs'));
    assert.equal(f.launched[0][2], 'install');
    assert.equal(f.launched[0][f.launched[0].indexOf('--to') + 1], version);
    await f.menu('本机主机运行中');
    assert.equal(f.host.unfinished, false);
    assert.equal(f.host.op()?.done, 'committed');
  }
});

test('an install that stops again shows its own reason and the station log in place of the old one', async t => {
  const f = stuckHost(t, { ends: 'failed' });
  mkdirSync(join(f.paths.hostDir, 'logs'), { recursive: true });
  writeFileSync(join(f.paths.hostDir, 'logs/station.log'), 'pf daemon: refusing to start: the lock is held\n');
  await f.host.boot();
  f.host.actions.install();
  await f.done;
  await f.menu('本机主机安装没有完成');
  const view = f.host.op();
  assert.deepEqual([view?.done, view?.interrupted?.resumable, view?.interrupted?.code], [undefined, false, 'hostop-readiness-timeout']);
  assert.match(view?.log ?? '', /the lock is held/);
});

test('only a stuck local operation whose process is gone is an unfinished install', async t => {
  for (const record of [{ phase: 'running' }, { kind: 'readdress' }]) {
    const f = stuckHost(t, { ends: 'committed', record });
    assert.equal(f.host.unfinished, false);
    assert.equal(f.host.op(), undefined);
  }
  const owner = currentOwner();
  assert.equal(stuckHost(t, { ends: 'committed', record: owner }).host.unfinished, false);
});

test('a reinstall whose hostop exits without its own record ends failed, whatever record is still there', async t => {
  const f = stuckHost(t, { ends: 'no-claim' });
  await f.host.boot();
  f.host.actions.install();
  await t.waitFor(() => assert.equal(f.host.op()?.interrupted?.code, 'hostop-exited-early'), { timeout: 20_000 });
  assert.equal(f.host.op()?.log, 'hostop: blocked');
  // The row takes the next click.
  await f.menu('本机主机安装没有完成');
  f.host.actions.install();
  await t.waitFor(() => assert.equal(f.launched.length, 2), { timeout: 20_000 });
});

test('the step of another operation\'s record is not this one\'s progress', async t => {
  const paths = home(t);
  writeFileSync(paths.hostOp, interruptedOp({ phase: 'stuck' }));
  assert.deepEqual(await readDarwinOp(paths, 'op_2'), { step: undefined });
  assert.deepEqual(await readDarwinOp(paths, 'op_1'), { step: 'host-files' });
});

test('a reinstall that cannot even start shows its own reason and time, not the old failure\'s', async t => {
  const f = stuckHost(t, { ends: 'committed', installed: false });
  await f.host.boot();
  assert.equal(f.host.op()?.interrupted?.code, 'hostop-app-stop-timeout');
  f.host.actions.install();
  await t.waitFor(() => assert.equal(f.host.op()?.interrupted?.code, '没有可安装的本机主机版本。'), { timeout: 20_000 });
  assert.notEqual(f.host.op()?.interrupted?.startedAt, '2026-12-16T00:00:00.000Z');
  assert.equal(f.launched.length, 0);
});

test('a stuck record stops neither the app update nor the quit; a running operation still does', async t => {
  for (const kind of ['install', 'readdress']) {
    const f = stuckHost(t, { ends: 'committed', record: { kind } });
    await f.host.boot();
    assert.equal(await f.host.pauseForUpdate(), true);
    assert.equal(hostOpActive(f.paths), false);
  }
  const owner = currentOwner();
  for (const phase of ['running', 'stuck']) {
    const f = stuckHost(t, { ends: 'committed', record: { ...owner, phase } });
    await f.host.boot();
    assert.equal(await f.host.pauseForUpdate(), false);
    assert.equal(hostOpActive(f.paths), true);
  }
  // The supervisor's quit asks the same question.
  const paths = home(t);
  let active: (() => boolean) | undefined;
  await startDarwinHost(paths, () => {}, { clear: async () => {}, resume: () => false,
    supervise: opts => { active = opts.hostOpActive; return { quit: async () => true }; } });
  writeFileSync(paths.hostOp, interruptedOp({ phase: 'stuck' }));
  assert.equal(active!(), false);
});

/** An installed host at A with B on the channel as a real package: its download, polls and steps move only when the test says. */
function updatingHost(t: TestContext, over: Partial<DarwinAppDeps> = {}) {
  const paths = home(t);
  release(paths, A, 'a');
  symlinkSync(`releases/${A}`, paths.current);
  const unpacked = mkdtempSync(join(tmpdir(), 'darwin-host-package-'));
  t.after(() => rmSync(unpacked, { recursive: true, force: true }));
  writeFileSync(join(unpacked, '.release.json'), JSON.stringify({ version: B, platform: 'darwin/arm64' }));
  const tar = execFileSync('tar', ['-cf', '-', '-C', unpacked, '.release.json']);
  let body!: ReadableStreamDefaultController<Uint8Array>;
  // A test that ends early leaves no download behind.
  const ended = new AbortController();
  t.after(() => { ended.abort(); body?.error(ended.signal.reason); });
  const gates: (() => void)[] = [];
  const launched: (readonly string[])[] = [];
  const menus: MenuItemConstructorOptions[][] = [];
  const login = { settings: { openAtLogin: false }, getLoginItemSettings() { return this.settings; }, setLoginItemSettings(s: { openAtLogin: boolean }) { this.settings = s; } };
  const event = (step: string, ev: string, code?: string) =>
    writeFileSync(join(paths.hostDir, 'ops', `${launched.at(-1)![4]}.jsonl`), `${JSON.stringify({ t: 'now', attempt: 1, step, ev, code })}\n`);
  const host = darwinLocalHost({
    paths, platform: 'darwin', login,
    tray: { setMenu: items => menus.push(items), setToolTip() {} }, notify() {}, confirm: async () => false,
    confirmUninstall: async () => undefined, open() {}, quitApp() {}, blocker: { start: () => 1, stop() {} },
    fetch: async () => (ended.signal.throwIfAborted(), new Response(new ReadableStream({ start(controller) { body = controller; } }), { headers: { 'content-length': String(tar.length) } })),
    openExternal: () => {},
    channel: async () => ({ version: B, sha256: createHash('sha256').update(tar).digest('hex'), platform: 'darwin/arm64', url: 'https://dl.example/x.tar' }),
    start: async () => ({ quit: async () => true }),
    wait: () => new Promise<void>(resolve => { gates.push(resolve); }),
    launch(argv) { launched.push(argv); mkdirSync(join(paths.hostDir, 'ops'), { recursive: true }); event('host-files', 'step'); },
    ...over,
  });
  t.after(() => host.quit());
  // t.waitFor polls for good when its time runs out during an async check
  const until = async (check: () => void | Promise<void>) => {
    for (const end = Date.now() + 20_000; ; await new Promise(resolve => setTimeout(resolve, 50))) {
      try { return await check(); } catch (error) { if (Date.now() > end) throw error; }
    }
  };
  return { paths, host, menus, launched, event, until, half: tar.length / 2,
    async push(from: number, to: number) {
      await until(() => assert.ok(body));
      body.enqueue(tar.subarray(from, to));
      if (to === tar.length) body.close();
    },
    async nextPoll() { await until(() => assert.ok(gates.length)); gates.shift()!(); },
    head: () => labels(menus.at(-1)!)[0] };
}

test('an uninstall confirmed after an update began does not run, and says why', async t => {
  const answer = Promise.withResolvers<{ deleteData: boolean }>();
  const notes: string[] = [];
  const f = updatingHost(t, { confirmUninstall: () => answer.promise, notify: text => { notes.push(text); } });
  await f.host.boot();
  f.host.actions.uninstall();
  f.host.actions.install();
  answer.resolve({ deleteData: true });
  await f.until(() => assert.deepEqual(notes, ['本机主机操作进行中，请等它完成后再卸载。']));
  assert.equal(f.launched.length, 0);
  // The update goes on to its own end.
  await f.push(0, f.half * 2);
  await f.until(() => assert.equal(f.launched.length, 1));
  assert.equal(f.launched[0][2], 'upgrade');
});

test('the menu shows the download of an update started there, and takes no second click', async t => {
  const f = updatingHost(t);
  await f.host.boot();
  writeFileSync(join(f.paths.hostDir, 'previous.json'), JSON.stringify({ version: A, current: A }));
  await f.host.updateOffer();
  const click = (label: string) => (f.menus.at(-1)!.find(item => item.label === label)!.click as () => void)();
  assert.equal(labels(f.menus.at(-1)!).includes(`回到上一版本 ${A}`), true);
  click(`更新本机主机到 ${B}`);
  assert.deepEqual(labels(f.menus.at(-1)!), ['正在下载更新…', '打开 Polyforge', '-', '暂停接活', '开机自启', '-', '退出（停止本机主机）']);
  await f.push(0, f.half);
  await f.until(() => assert.equal(f.head(), '正在下载更新… 50%'));
  await f.push(f.half, f.half * 2);
  await f.until(() => assert.equal(f.head(), '主机操作进行中'));
  f.event('verify', 'rolled-back');
  await f.nextPoll();
  // The end gives the menu its items back.
  await f.until(() => assert.equal(labels(f.menus.at(-1)!).includes(`更新本机主机到 ${B}`), true));
  assert.equal(f.head(), '本机主机运行中');
});

test('the menu follows the version the app\'s own check reads', async t => {
  let offered = false;
  const f = updatingHost(t, { channel: async () => offered ? { version: B, sha256: sha('b'), platform: 'darwin/arm64' as const, url: 'https://dl.example/x.tar' } : undefined });
  await f.host.boot();
  assert.equal(labels(f.menus.at(-1)!).includes(`更新本机主机到 ${B}`), false);
  offered = true;
  assert.equal((await f.host.updateOffer())?.version, B);
  assert.equal(labels(f.menus.at(-1)!).includes(`更新本机主机到 ${B}`), true);
});

/** This Mac's host idle in the app, as its page's click starts an update: the record and the events hostop writes, and the 2 s look for one. */
async function pageUpdate(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const notes: string[] = [];
  const f = updatingHost(t, { notify: text => { notes.push(text); }, channel: async () => undefined,
    launch() { throw new Error('no operation expected'); }, wait: () => new Promise(resolve => { if (existsSync(f.paths.hostDir)) setTimeout(resolve, 5); }) });
  await f.host.boot();
  assert.equal(f.head(), '本机主机运行中');
  mkdirSync(join(f.paths.hostDir, 'ops'), { recursive: true });
  return { ...f, notes, look: () => t.mock.timers.tick(2_000),
    record: (id: string, patch: object = {}) => writeFileSync(f.paths.hostOp, interruptedOp({ ...currentOwner(), id, client: 'page', ...patch })),
    step: (id: string, step: string, ev: string) =>
      writeFileSync(join(f.paths.hostDir, 'ops', `${id}.jsonl`), `${JSON.stringify({ t: 'now', attempt: 1, step, ev })}\n`) };
}

test('an update the page started is followed to its end, once', async t => {
  const f = await pageUpdate(t);
  f.look();
  assert.equal(f.head(), '本机主机运行中');
  for (const id of ['op_page', 'op_next']) {
    f.record(id);
    f.step(id, 'host-files', 'step');
    f.look();
    await f.until(() => assert.equal(f.head(), '主机操作进行中：host-files'));
    assert.deepEqual([f.host.op()?.kind, f.host.op()?.version], ['upgrade', B]);
    f.look();
    f.step(id, 'commit', 'committed');
    await f.until(() => assert.equal(f.host.op()?.done, 'committed'));
    // Its record may still be there when its end has been read.
    await f.until(() => assert.equal(f.head(), '主机操作进行中'));
    f.look();
    rmSync(f.paths.hostOp);
    await f.host.updateOffer();
    assert.equal(f.head(), '本机主机运行中');
    f.look();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(f.notes.splice(0), ['本机主机已更新。']);
  }
});

test('an update the page started that keeps being interrupted is resumed three times, then left', async t => {
  const f = await pageUpdate(t);
  f.record('op_page', { bootId: 'gone' });
  f.step('op_page', 'migrate', 'step');
  f.look();
  await f.until(() => assert.deepEqual(f.notes, ['本机主机操作连续中断，已停止自动重跑。']));
  await f.until(() => assert.equal(f.host.op()?.code, 'resumes-exhausted'));
  await f.host.updateOffer();
  f.look();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.notes.length, 1);
  assert.equal(f.host.op()?.done, 'failed');
});

test('the menu shows the app\'s download and cancels it', async t => {
  let cancelled = 0;
  const f = loneHost(t, { cancelAppUpdate() { cancelled++; } });
  await f.host.boot();
  const before = labels(f.menus.at(-1)!);
  f.host.showAppUpdate({ received: 45, total: 100 });
  // The host works on meanwhile: the rest of the menu stays.
  assert.deepEqual(labels(f.menus.at(-1)!), ['正在下载应用更新… 45%', '取消更新', ...before.slice(1)]);
  (f.menus.at(-1)![1]!.click as () => void)();
  assert.equal(cancelled, 1);
  f.host.showAppUpdate({ received: 45 });
  assert.equal(labels(f.menus.at(-1)!)[0], '正在下载应用更新…');
  f.host.showAppUpdate('preparing');
  assert.deepEqual(labels(f.menus.at(-1)!).slice(0, 2), ['正在准备应用更新…', '取消更新']);
  f.host.showAppUpdate(undefined);
  assert.deepEqual(labels(f.menus.at(-1)!), before);
});
