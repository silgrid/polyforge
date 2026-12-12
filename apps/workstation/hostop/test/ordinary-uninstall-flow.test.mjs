import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkOrdinaryUninstallInstall } from '../ordinary-uninstall-linux.ts';
import { runOrdinaryUninstall } from '../ordinary-uninstall.ts';
import { accountPaths, linuxPlatform, pfWrapper, renderRootSetup, units } from '../linux.ts';
import { claimHostOp, readHostOp, readHostOpEvents, requestHostOp } from '../state.ts';

const id = 'a'.repeat(32);
const intent = { id, from: '0.3.0-rc.5', source: { type: 'dev', sha256: 'b'.repeat(64) }, cmd: ['fixture'], client: 'fixture' };
const receipt = (token = id, tail = '443=preserved,8443=off-failed\n') => ({ status: 'reply', code: 0, stderr: '',
  stdout: `polyforge-root-uninstall-completed:${token}:${tail}` });

function fixture(t) {
  const hostDir = mkdtempSync(`${tmpdir()}/ordinary-uninstall-`);
  t.after(() => rmSync(hostDir, { recursive: true, force: true }));
  const calls = [], state = () => readHostOp(hostDir);
  const platform = {
    hostDir,
    preflight: async (_intent, mayHaveHold) => { calls.push(mayHaveHold ? 'recheck' : 'preflight'); },
    cleanupKeepData: async () => { calls.push('cleanup'); },
    pause: async () => { calls.push('pause'); return true; },
    resume: async () => { calls.push('resume'); },
    sleep: async () => { calls.push('sleep'); },
    hold: async on => { calls.push(`hold:${on}`); },
  };
  const system = {
    apply: async token => {
      assert.equal(token, id);
      assert.equal(state().requestsClosed, true);
      assert.equal(state().step, 'ordinary-system');
      assert.equal(requestHostOp(hostDir, id, 1, 'cancel'), false);
      assert.equal(calls.at(-1), 'hold:true');
      calls.push('apply'); return receipt();
    },
  };
  const run = () => runOrdinaryUninstall(intent, platform, system);
  return { calls, state, platform, run, system };
}

test('a busy operation prevents all foreground side effects', async t => {
  const f = fixture(t);
  assert.equal(claimHostOp(f.platform.hostDir, { ...intent, id: 'busy', kind: 'upgrade' }).status, 'started');
  assert.deepEqual(await f.run(), { status: 'busy' });
  assert.deepEqual(f.calls, []);
});

test('close the request window and establish hold before dispatch; bounded warnings do not block cleanup', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.run(), { status: 'committed', serve: { 443: 'preserved', 8443: 'off-failed' } });
  assert.deepEqual(f.calls, ['preflight', 'pause', 'recheck', 'hold:true', 'apply', 'cleanup']);
  assert.equal(f.state(), null);
  assert.equal(readHostOpEvents(f.platform.hostDir, id).at(-1).ev, 'committed');
});

test('cancel during drain never enters the system half, and a proved no-dispatch releases hold', async t => {
  const f = fixture(t);
  f.platform.pause = async () => { f.calls.push('pause'); return false; };
  f.platform.sleep = async () => { assert(requestHostOp(f.platform.hostDir, id, 1, 'cancel')); };
  assert.equal((await f.run()).status, 'cancelled');
  assert.deepEqual(f.calls, ['preflight', 'pause', 'pause', 'resume']);

  const g = fixture(t);
  g.system.apply = async () => { g.calls.push('apply'); return { status: 'not-dispatched' }; };
  assert.equal((await g.run()).status, 'not-dispatched');
  assert.deepEqual(g.calls, ['preflight', 'pause', 'recheck', 'hold:true', 'apply', 'hold:false', 'resume']);
  assert.equal(g.state(), null);
});

test('preflight refusal or port drift cannot reach the system half', async t => {
  const f = fixture(t);
  f.platform.preflight = async () => { throw Error('unsupported installation'); };
  assert.equal((await f.run()).status, 'failed');
  assert.deepEqual(f.calls, []);
  assert.equal(f.state(), null);

  const g = fixture(t);
  g.platform.preflight = async (_intent, mayHaveHold) => { if (mayHaveHold) throw Error('port changed'); };
  assert.equal((await g.run()).status, 'failed');
  assert.deepEqual(g.calls, ['pause']);
  assert.equal(g.state().step, 'ordinary-hold');
});

test('force closes the request window after a non-idle drain without allowing a late cancel', async t => {
  const f = fixture(t);
  f.platform.pause = async () => { f.calls.push('pause'); return false; };
  f.platform.sleep = async () => { assert(requestHostOp(f.platform.hostDir, id, 1, 'force')); };
  assert.equal((await f.run()).status, 'committed');
  assert.deepEqual(f.calls, ['preflight', 'pause', 'pause', 'recheck', 'hold:true', 'apply', 'cleanup']);
});

test('a rejected system call is classified as unknown, not proof of no dispatch', async t => {
  const f = fixture(t);
  f.system.apply = async () => { f.calls.push('apply'); throw Error('delivery uncertain'); };
  assert.deepEqual(await f.run(), { status: 'unknown' });
  assert.equal(f.state().step, 'ordinary-system');
  assert.deepEqual(f.calls, ['preflight', 'pause', 'recheck', 'hold:true', 'apply']);
});

test('deadline expiry aborts the adapter and ignores a late completion', async t => {
  const f = fixture(t);
  let begin, finish;
  const applied = new Promise(resolve => { begin = resolve; });
  f.system.apply = async (_token, signal) => {
    f.calls.push('apply');
    begin(signal);
    return new Promise(resolve => { finish = resolve; });
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = f.run();
  const signal = await applied;
  t.mock.timers.tick(5 * 60_000);
  assert.equal(signal.aborted, true);
  assert.deepEqual(await pending, { status: 'unknown' });
  finish(receipt());
  assert.equal(f.state().step, 'ordinary-system');
  assert.deepEqual(f.calls, ['preflight', 'pause', 'recheck', 'hold:true', 'apply']);
});

test('partial, unknown, or nonzero system exit does not clean, resume, or release hold', async t => {
  for (const [result, status] of [[{ status: 'partial' }, 'partial'], [{ status: 'failed' }, 'failed'],
    [{ status: 'unknown' }, 'unknown'], [{ ...receipt(), code: 1 }, 'failed']]) {
    const f = fixture(t);
    f.system.apply = async () => { f.calls.push('apply'); return result; };
    assert.equal((await f.run()).status, status);
    assert.equal(f.state().step, 'ordinary-system');
    assert.deepEqual(f.calls, ['preflight', 'pause', 'recheck', 'hold:true', 'apply']);
    assert.equal((await f.run()).status, 'busy');
    assert.equal(readHostOpEvents(f.platform.hostDir, id).at(-1).ev, 'wait');
  }
});

function ownerExited(hostDir, result, kill = false) {
  const module = new URL('../ordinary-uninstall.ts', import.meta.url).href;
  const code = `
    import { runOrdinaryUninstall } from ${JSON.stringify(module)};
    const [intent, reply, hostDir, kill] = JSON.parse(process.argv[1]);
    const result = await runOrdinaryUninstall(intent, {
      hostDir, preflight: async () => {}, hold: async () => {}, pause: async () => true,
      cleanupKeepData: async () => { throw Error('cleanup interrupted'); },
    }, { apply: async () => {
      if (kill) process.kill(process.pid, 'SIGKILL');
      return reply;
    } });
    process.stdout.write(JSON.stringify(result));`;
  const child = spawnSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--input-type=module', '-e', code,
    JSON.stringify([intent, result, hostDir, kill])], { encoding: 'utf8', timeout: 10_000 });
  if (kill) { assert.equal(child.signal, 'SIGKILL'); return; }
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test('same-operation retry repeats the approved system call only until it has succeeded', async t => {
  for (const [prior, step, status] of [[{ status: 'unknown' }, 'ordinary-system', 'unknown'], [receipt(), 'ordinary-cleanup', 'cleanup-pending']]) {
    const expected = step === 'ordinary-system' ? ['hold:true', 'apply', 'cleanup'] : ['cleanup'];
    const f = fixture(t);
    assert.deepEqual(ownerExited(f.platform.hostDir, prior), { status });
    assert.equal(f.state().step, step);
    assert.equal((await f.run()).status, 'blocked');
    const retry = (change = {}) => runOrdinaryUninstall({ ...intent, resume: true, ...change }, f.platform, f.system);
    f.system.apply = async token => { assert.equal(token, id); f.calls.push('apply'); return receipt(); };
    assert.equal((await retry({ cmd: ['different'] })).status, 'blocked');
    assert.equal((await retry({ id: 'd'.repeat(32) })).status, 'blocked');
    assert.deepEqual(f.calls, []);
    assert.equal((await retry()).status, 'committed');
    assert.deepEqual(f.calls, expected);
    assert.equal((await retry()).terminal.ev, 'committed');
    assert.deepEqual(f.calls, expected);
  }
});

test('a retry that is not dispatched cannot undo the earlier possible dispatch', async t => {
  const f = fixture(t);
  ownerExited(f.platform.hostDir, null, true);
  f.system.apply = async () => ({ status: 'not-dispatched' });
  assert.deepEqual(await runOrdinaryUninstall({ ...intent, resume: true }, f.platform, f.system),
    { status: 'unknown' });
  assert.equal(f.state().step, 'ordinary-system');
  assert.deepEqual(f.calls, ['hold:true']);
});

test('approved exit zero is sufficient even without optional Serve output', async t => {
  const f = fixture(t);
  f.system.apply = async () => ({ status: 'reply', code: 0, stdout: '', stderr: '' });
  assert.deepEqual(await f.run(), { status: 'committed' });
  assert.equal(f.calls.at(-1), 'cleanup');
});

for (const existing of [false, true]) {
  const scenario = existing ? 'preserves an existing group-writable entry directory' : 'creates an entry directory that passes uninstall preflight';
  test(`ordinary install ${scenario} under umask 0002`, { skip: process.platform !== 'linux' || process.getuid() === 0 }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'ordinary-install-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const account = { home, name: 'fixture', uid: process.getuid() };
    const { install, state, entry } = accountPaths(account), entryDir = dirname(entry);
    const bundle = join(install, 'releases', intent.from);
    for (const path of [join(state, 'host'), join(bundle, 'bin')]) mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(join(bundle, 'bin/pf'), 'inert', { mode: 0o700 });
    writeFileSync(join(bundle, '.release.json'), JSON.stringify({ version: intent.from, source: intent.source }), { mode: 0o600 });
    const unrelated = join(entryDir, 'other-tool');
    if (existing) {
      mkdirSync(entryDir);
      chmodSync(entryDir, 0o775);
      writeFileSync(unrelated, 'keep');
    }

    const spec = renderRootSetup(account);
    const unitFiles = new Map(units.map((unit, i) => [`/etc/systemd/system/${unit}`, i === 0 ? spec.hub : spec.station]));
    const lstat = fs.lstatSync, readFile = fs.readFileSync;
    const mockedLstat = t.mock.method(fs, 'lstatSync', (path, ...args) => unitFiles.has(path)
      ? { isFile: () => true, uid: 0, mode: 0o644 } : lstat(path, ...args));
    const mockedRead = t.mock.method(fs, 'readFileSync', (path, ...args) => unitFiles.has(path)
      ? unitFiles.get(path) : readFile(path, ...args));
    syncBuiltinESMExports();
    const umask = process.umask(0o002);
    try {
      const platform = linuxPlatform(account, { kind: 'install', id, remote: false }, async () => { throw Error('unexpected command'); });
      await platform.installFiles();
      await platform.select(intent.from);
    } finally {
      process.umask(umask);
      mockedLstat.mock.restore();
      mockedRead.mock.restore();
      syncBuiltinESMExports();
    }

    const mode = (statSync(entryDir).mode & 0o777).toString(8);
    if (existing) {
      assert.equal(mode, '775');
      assert.equal(readFile(unrelated, 'utf8'), 'keep');
      assert.throws(() => checkOrdinaryUninstallInstall(account, intent), /hostop-uninstall-installation-invalid/);
    } else {
      assert.doesNotThrow(() => checkOrdinaryUninstallInstall(account, intent), `new entry directory mode: ${mode}`);
      assert.equal(mode, '755');
    }
  });
}

test('local preflight requires the fixed owned layout, expected release, and stock ports', { skip: process.getuid() === 0 }, t => {
  const home = mkdtempSync(`${tmpdir()}/ordinary-home-`);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const account = { home, name: 'fixture', uid: process.getuid() };
  const { install, state, entry } = accountPaths(account), host = join(state, 'host'), bundle = join(install, 'releases', intent.from);
  for (const path of [host, join(bundle, 'bin'), join(home, '.local/bin')]) mkdirSync(path, { recursive: true });
  symlinkSync(`releases/${intent.from}`, join(install, 'current'));
  writeFileSync(join(bundle, 'bin/pf'), 'inert', { mode: 0o755 });
  writeFileSync(entry, pfWrapper(install), { mode: 0o755 });
  writeFileSync(join(bundle, '.release.json'), JSON.stringify({ version: intent.from, source: intent.source }));
  const hostConfig = join(host, 'host.json');
  const config = { port: 30141, origin: 'http://127.0.0.1:30141', preview: 'http://127.0.0.1:30142' };
  writeFileSync(hostConfig, JSON.stringify(config));
  checkOrdinaryUninstallInstall(account, intent);
  assert.throws(() => checkOrdinaryUninstallInstall(account, { ...intent, source: { ...intent.source, sha256: 'f'.repeat(64) } }), /provenance/);
  writeFileSync(hostConfig, JSON.stringify({ ...config, port: 32141 }));
  assert.throws(() => checkOrdinaryUninstallInstall(account, intent), /port-unsupported/);
  writeFileSync(hostConfig, JSON.stringify({ ...config, preview: 'http://127.0.0.1:32142' }));
  assert.throws(() => checkOrdinaryUninstallInstall(account, intent), /config-invalid/);
  writeFileSync(hostConfig, JSON.stringify(config));
  writeFileSync(join(host, 'hold'), '', { mode: 0o600 });
  assert.throws(() => checkOrdinaryUninstallInstall(account, intent), /hold-present/);
  checkOrdinaryUninstallInstall(account, intent, true);
  chmodSync(join(host, 'hold'), 0o666);
  assert.throws(() => checkOrdinaryUninstallInstall(account, intent, true), /hold-invalid/);
});
