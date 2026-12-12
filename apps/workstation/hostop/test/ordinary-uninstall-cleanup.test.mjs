import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, constants, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { accountPaths, pfWrapper } from '../linux.ts';
import { inspectRetirement, retireOrdinaryInstall } from '../ordinary-uninstall-linux.ts';
import { runOrdinaryUninstall } from '../ordinary-uninstall.ts';
import { readHostOp, readHostOpEvents } from '../state.ts';

const version = '0.3.0-rc.5';
const intent = { id: 'a'.repeat(32), from: version, source: { type: 'dev', sha256: 'b'.repeat(64) }, client: 'fixture', cmd: ['fixture'] };

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'ordinary-retirement-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const account = { uid: process.getuid(), name: 'fixture', home };
  const { install, entry, state } = accountPaths(account);
  const archive = `${install}.uninstalled`, bundle = join(install, 'releases', version), host = join(state, 'host');
  for (const [path, text, mode] of [[entry, pfWrapper(install), 0o755], [join(bundle, 'bin/pf'), 'inert', 0o755],
    [join(bundle, 'runtime/bin/node'), 'inert', 0o755], [join(bundle, 'hostop/hostop.mjs'), 'inert', 0o644],
    [join(bundle, '.release.json'), JSON.stringify({ version, source: intent.source }), 0o644], [join(host, 'hold'), '', 0o600],
    [join(state, 'aihub/data/sample'), 'db', 0o600], [join(home, 'workspace/sample'), 'work', 0o600]]) {
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); chmodSync(path, mode);
  }
  symlinkSync(`releases/${version}`, join(install, 'current'));
  let stateRecord = { ...intent, kind: 'uninstall', step: 'ordinary-cleanup', phase: 'running', requestsClosed: true,
    ordinaryRetirement: inspectRetirement(account, intent) };
  const run = { read: () => stateRecord, update: patch => (stateRecord = { ...stateRecord, ...patch }) };
  const cleanup = () => retireOrdinaryInstall(account, intent, run);
  const retained = () => {
    assert.equal(readFileSync(join(state, 'aihub/data/sample'), 'utf8'), 'db');
    assert.equal(readFileSync(join(home, 'workspace/sample'), 'utf8'), 'work');
    assert.equal(readFileSync(join(host, 'hold'), 'utf8'), '');
  };
  return { account, install, entry, archive, bundle, host, run, cleanup, retained };
}

const ordinary = { skip: process.getuid() === 0 };

test('retirement keeps replay code and untouched state; repeating the operation is idempotent', ordinary, async t => {
  const f = fixture(t);
  assert.equal(await f.cleanup(), 'installation-retained');
  assert(!existsSync(f.install) && !existsSync(f.entry));
  assert.equal(readFileSync(join(f.archive, 'releases', version, 'hostop/hostop.mjs'), 'utf8'), 'inert');
  f.retained();
  assert.equal(await f.cleanup(), 'installation-retained');
  f.retained();
});

test('occupied slot, unrelated wrapper, and non-current artifacts are not touched', ordinary, async t => {
  for (const change of [f => mkdirSync(f.archive), f => symlinkSync(f.bundle, f.archive), f => writeFileSync(f.entry, 'other wrapper'),
    f => symlinkSync(f.entry, join(f.bundle, 'other-link')), f => linkSync(f.entry, join(f.bundle, 'alias')),
    f => chmodSync(join(f.bundle, 'bin'), 0o777), f => mkdirSync(join(f.install, 'workspace')),
    f => { renameSync(f.entry, f.entry + '.old'); writeFileSync(f.entry, pfWrapper(f.install), { mode: 0o755 }); }]) {
    const f = fixture(t);
    change(f);
    await assert.rejects(f.cleanup());
    assert(existsSync(f.install) && existsSync(f.entry));
    f.retained();
  }
});

test('a replacement of the approved release with identical metadata does not retire', ordinary, async t => {
  const f = fixture(t), other = join(f.account.home, 'original-release');
  renameSync(f.bundle, other);
  cpSync(other, f.bundle, { recursive: true });
  await assert.rejects(f.cleanup(), /retirement-mismatch/);
  assert(existsSync(f.install) && existsSync(f.entry) && !existsSync(f.archive));
  f.retained();
});

test('mounts and insufficient or foreign archive evidence fail closed', ordinary, async t => {
  const f = fixture(t);
  for (const path of [dirname(f.install), f.install, join(f.bundle, 'bin'), f.entry]) {
    await assert.rejects(retireOrdinaryInstall(f.account, intent, f.run, () => `42 1 0:1 / ${path} rw - ext4 dev rw\n`), /mounted/);
    assert(existsSync(f.install) && existsSync(f.entry));
  }
  renameSync(f.install, f.archive);
  await assert.rejects(f.cleanup(), /mismatch/);
  f.run.update({ ordinaryRetirement: { ...f.run.read().ordinaryRetirement, moving: true, install: '1:0' } });
  await assert.rejects(f.cleanup(), /mismatch/);
  assert(existsSync(f.archive) && existsSync(f.entry));
  f.retained();
});

test('an archive created after preflight cannot be overwritten by retirement', ordinary, async t => {
  const f = fixture(t);
  const update = f.run.update;
  f.run.update = patch => {
    const state = update(patch);
    if (patch.ordinaryRetirement?.moving) mkdirSync(f.archive);
    return state;
  };
  await assert.rejects(f.cleanup(), /retirement-failed/);
  assert(existsSync(f.install) && existsSync(f.entry) && existsSync(f.archive));
  assert(!existsSync(join(f.archive, 'current')));
  f.retained();
});

test('an unexplained missing wrapper is not a successful replay', ordinary, async t => {
  const f = fixture(t);
  const proof = f.run.read().ordinaryRetirement;
  renameSync(f.install, f.archive);
  unlinkSync(f.entry);
  f.run.update({ ordinaryRetirement: { ...proof, moving: true } });
  await assert.rejects(f.cleanup(), /mismatch/);
  f.retained();
});

const reply = { status: 'reply', code: 0, stderr: '', stdout: `polyforge-root-uninstall-completed:${intent.id}:443=preserved,8443=off-failed\n` };

test('the transaction does not retire files on an otherwise valid receipt for another token', ordinary, async t => {
  const f = fixture(t);
  const result = await runOrdinaryUninstall(intent, {
    hostDir: f.host, preflight: async () => inspectRetirement(f.account, intent), hold: async () => f.retained(),
    pause: async () => true, cleanupKeepData: (i, run) => retireOrdinaryInstall(f.account, i, run),
  }, { apply: async () => ({ ...reply, stdout: reply.stdout.replace(intent.id, 'c'.repeat(32)) }) });
  assert.deepEqual(result, { status: 'unknown' });
  assert.equal(readHostOp(f.host).step, 'ordinary-system');
  assert(existsSync(f.install) && existsSync(f.entry) && !existsSync(f.archive));
  f.retained();
});

for (const point of ['archive', 'entry', 'terminal']) {
  test(`owner loss at ${point} preserves replay and terminal ordering`, ordinary, async t => {
    const f = fixture(t);
    const runtime = 'runtime/bin/node', script = 'hostop/hostop.mjs';
    const input = { ...intent, cmd: [join(f.bundle, runtime), join(f.bundle, script)] };
    copyFileSync(process.execPath, input.cmd[0], constants.COPYFILE_FICLONE);
    const launch = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { inspectRetirement, retireOrdinaryInstall } from ${JSON.stringify(new URL('../ordinary-uninstall-linux.ts', import.meta.url).href)};
      import { runOrdinaryUninstall } from ${JSON.stringify(new URL('../ordinary-uninstall.ts', import.meta.url).href)};
      const [intent, account, host, archive, entry, point, reply] = JSON.parse(process.argv[2]);
      const sync = fs.fsyncSync, unlink = fs.unlinkSync, rename = fs.renameSync;
      fs.fsyncSync = fd => {
        if (point === 'archive' && fs.existsSync(archive) && fs.readlinkSync('/proc/self/fd/' + fd) === archive.slice(0, archive.lastIndexOf('/')))
          process.kill(process.pid, 'SIGKILL');
        sync(fd);
      };
      fs.unlinkSync = path => {
        const isEntry = point === 'entry' && fs.realpathSync(path) === entry;
        unlink(path);
        if (isEntry) process.kill(process.pid, 'SIGKILL');
      };
      fs.renameSync = (from, to) => {
        if (point === 'terminal' && to === host + '/host-op.last.json') process.kill(process.pid, 'SIGKILL');
        rename(from, to);
      };
      syncBuiltinESMExports();
      const result = await runOrdinaryUninstall({ ...intent, resume: point === 'resume' }, {
        hostDir: host, hold: async () => {}, preflight: async () => inspectRetirement(account, intent), pause: async () => true,
        cleanupKeepData: (i, run) => retireOrdinaryInstall(account, i, run),
      }, { apply: async () => { if (point === 'resume') throw Error('no resend'); return reply; },
           status: async token => { if (point !== 'resume' || token !== intent.id) throw Error('wrong status request'); return reply; } });
      process.stdout.write(JSON.stringify(result));`;
    writeFileSync(input.cmd[1], launch);
    const execute = (argv, checkpoint) => spawnSync(argv[0], ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', argv[1],
      JSON.stringify([input, f.account, f.host, f.archive, f.entry, checkpoint, reply])], { encoding: 'utf8', timeout: 10_000 });
    const child = execute(input.cmd, point);
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.equal(readHostOp(f.host).step, 'ordinary-cleanup');
    assert.equal(existsSync(f.install), false);
    assert.equal(existsSync(f.entry), point === 'archive');
    const replay = [runtime, script].map(file => join(f.archive, 'releases', version, file));
    assert.equal(readFileSync(replay[1], 'utf8'), launch);
    assert.equal(readHostOpEvents(f.host, intent.id).some(e => e.ev === 'committed'), point === 'terminal');
    const resume = () => {
      const result = execute(replay, 'resume');
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    assert.equal(resume().status, point === 'terminal' ? 'finished' : 'committed');
    assert.equal(existsSync(f.entry), false);
    assert.equal(readHostOp(f.host), null);
    const terminal = readHostOpEvents(f.host, intent.id).filter(e => e.ev === 'committed');
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0].code, 'hostop-installation-retained');
    assert.equal(resume().status, 'finished');
    f.retained();
  });
}
