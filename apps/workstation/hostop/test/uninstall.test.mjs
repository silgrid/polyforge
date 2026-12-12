import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { parseCli } from '../cli.ts';
import { units } from '../linux.ts';
import { readHostOp, readHostOpEvents } from '../state.ts';

test('uninstall accepts only a version, an operation id, a client label and optional resume', () => {
  const argv = ['uninstall', '--op', 'op_uninstall', '--from', '0.3.0-rc.5', '--client', 'desktop'];
  assert.deepEqual(parseCli(argv), { kind: 'uninstall', id: 'op_uninstall', from: '0.3.0-rc.5', client: 'desktop', resume: false, deleteData: false });
  assert.equal(parseCli([...argv, '--resume']).resume, true);
  assert.equal(parseCli([...argv, '--delete-data']).deleteData, true);
  for (const bad of [['--delete-data', 'yes'], ['--account', 'other'], ['--remote'], ['--from', '1.2.3']]) {
    assert.throws(() => parseCli([...argv, ...bad]), /hostop-invalid-arguments/);
  }
});

const version = '0.3.0-rc.5', id = 'op_remove_fixture', dns = 'test.fixture.ts.net';
const argv = ['uninstall', '--op', id, '--from', version, '--client', 'fixture'];
const source = name => fileURLToPath(new URL(`../${name}`, import.meta.url));

// The process runs as root either way; the faked account decides which uninstall path runs.
async function fixture(t, account) {
  const tmp = mkdtempSync(join(tmpdir(), 'hostop-uninstall-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const layout = { install: join(tmp, 'installation'), state: join(tmp, 'station'), entry: join(tmp, 'bin/pf') };
  const { install, state, entry } = layout;
  const host = join(state, 'host'), unitsDir = join(tmp, 'units'), control = join(tmp, 'system.json'), workspace = join(tmp, 'workspace/work');
  const release = `releases/${version}`, runtimePath = `${release}/runtime/bin/node`, scriptPath = `${release}/hostop/hostop.mjs`;
  const save = (path, text, mode = 0o600) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode });
    chmodSync(path, mode);
  };
  const saveConfig = value => save(control, JSON.stringify(value));
  const config = () => JSON.parse(readFileSync(control, 'utf8'));
  save(workspace, 'workspace retained');
  save(join(state, 'aihub/data/sample'), 'db retained');
  save(join(host, 'host-key'), 'fixture only');
  save(join(host, 'host.json'), JSON.stringify({ port: 30141, origin: `https://${dns}`, preview: `https://${dns}:8443` }));
  save(entry, 'wrapper', 0o755);
  for (const unit of units) save(join(unitsDir, unit), 'unit', 0o644);
  save(join(install, release, '.release.json'), JSON.stringify({ version, source: { type: 'dev', sha256: 'a'.repeat(64) } }));
  save(join(install, release, 'bin/pf'), '# fixture only', 0o755);
  symlinkSync(release, join(install, 'current'));
  mkdirSync(dirname(join(install, runtimePath)), { recursive: true });
  copyFileSync(process.execPath, join(install, runtimePath), constants.COPYFILE_FICLONE);
  const mapping = port => ({ Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } });
  saveConfig({ active: true, calls: [],
    serve: { Web: { [`${dns}:443`]: mapping(30141), [`${dns}:8443`]: mapping(30142), [`${dns}:9443`]: mapping(31000) } } });
  await build({ entryPoints: [source('main.ts')], outfile: join(install, scriptPath), bundle: true, platform: 'node', format: 'esm',
    plugins: [{ name: 'fixture-only', setup(builder) {
      builder.onResolve({ filter: /^\.\/(linux|uninstall-linux)\.ts$/ }, ({ path }) => ({ path, namespace: 'fixture' }));
      builder.onLoad({ filter: /./, namespace: 'fixture' }, ({ path }) => ({ resolveDir: tmp, contents: path === './linux.ts' ? `
        export * from ${JSON.stringify(source('linux.ts'))};
        export const accountPaths = () => (${JSON.stringify(layout)});
        export const nssAccount = async () => (${JSON.stringify(account)});
      ` : `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { uninstallPlatform as platform } from ${JSON.stringify(source('uninstall-linux.ts'))};
        import { readHostOp, requestHostOp } from ${JSON.stringify(source('state.ts'))};
        const control = ${JSON.stringify(control)}, unitsDir = ${JSON.stringify(unitsDir)}, host = ${JSON.stringify(host)};
        const kill = process.env.FIXTURE_KILL;
        const originalRm = fs.rmSync;
        fs.rmSync = (path, options) => {
          originalRm(path, options);
          if (kill === 'files' && path === ${JSON.stringify(install)}) process.kill(process.pid, 'SIGKILL');
        };
        syncBuiltinESMExports();
        async function cmd(path, args) {
          const c = JSON.parse(fs.readFileSync(control, 'utf8'));
          const save = () => fs.writeFileSync(control, JSON.stringify(c));
          const result = (stdout = '', code = 0) => ({ stdout, code, stderr: '' });
          c.calls.push([path, ...args]); save();
          if (path === '/usr/bin/sudo') { if (args.slice(0, 2).join(' ') !== '-n --') throw Error('sudo must not prompt'); [path, ...args] = args.slice(2); }
          if (path === '/usr/bin/systemctl' && args[0] === 'is-active') return result(c.active ? 'active\\n' : 'inactive\\n', c.active ? 0 : 3);
          if (path === '/usr/bin/systemctl' && args[0] === 'stop') {
            if (!fs.existsSync(host + '/hold')) throw Error('hold must precede stop');
            c.active = false; save();
            if (kill === 'stop') process.kill(process.pid, 'SIGKILL');
            return result();
          }
          if (path === 'fixture-helper' && args[0] === 'apply') {
            for (const unit of fs.readdirSync(unitsDir)) fs.unlinkSync(unitsDir + '/' + unit);
            if (kill === 'helper') process.kill(process.pid, 'SIGKILL');
            return result();
          }
          if (path === '/usr/bin/tailscale' && args[1] === 'status') return result(JSON.stringify(c.serve));
          if (path === '/usr/bin/tailscale' && args[3] === 'off') {
            if (c.failServe) return result('', 1);
            delete c.serve.Web[${JSON.stringify(dns)} + ':' + args[2].split('=')[1]]; save(); return result();
          }
          if (path.endsWith('/bin/pf') && args[2] === '--host') {
            if (args[1] === 'pause' && c.request) requestHostOp(host, ${JSON.stringify(id)}, readHostOp(host).attempt, c.request);
            return args[1] === 'pause' ? result(JSON.stringify({ paused: true, idle: !c.request })) : result('{"paused":false}');
          }
          throw Error('unexpected fake command ' + path + ' ' + args.join(' '));
        }
        export const uninstallPlatform = (account, layout, version) => platform(account, layout, version, { cmd, unitsDir, helper: 'fixture-helper' });
      ` }));
    } }],
  });
  const cli = ({ resume = false, kill, sudoUid, deleteData = false } = {}) => {
    const child = spawnSync(join(install, runtimePath), [join(install, scriptPath), ...argv, ...(deleteData ? ['--delete-data'] : []),
      ...(resume ? ['--resume'] : [])], {
      cwd: tmp, encoding: 'utf8', timeout: 8_000, env: { HOME: tmp, PATH: '/usr/bin:/bin',
        ...(kill ? { FIXTURE_KILL: kill } : {}), ...(sudoUid ? { SUDO_UID: sudoUid } : {}) },
    });
    if (child.error) throw child.error;
    return { exit: child.status, signal: child.signal, stderr: child.stderr };
  };
  const events = () => readHostOpEvents(host, id);
  const kept = () => {
    assert.equal(readFileSync(workspace, 'utf8'), 'workspace retained');
    assert.equal(readFileSync(join(state, 'aihub/data/sample'), 'utf8'), 'db retained');
    assert.equal(readFileSync(join(host, 'host-key'), 'utf8'), 'fixture only');
  };
  const removed = () => {
    assert.equal(existsSync(install), false);
    assert.equal(existsSync(entry), false);
    assert.equal(readHostOp(host), null);
    assert.equal(events().at(-1).ev, 'committed');
    kept();
  };
  const helperRuns = () => config().calls.filter(([path]) => path === 'fixture-helper').length;
  return { cli, config, saveConfig, events, host, install, state, workspace, unitsDir, kept, removed, helperRuns };
}

const asRoot = { skip: process.platform !== 'linux' || process.getuid() !== 0 };
const root = { uid: 0, name: 'root', home: '/root' };
const ordinary = { uid: 1000, name: 'fixture', home: '/home/fixture' };
const done = { exit: 0, signal: null, stderr: '' };

test('root uninstall runs the fixed program, turns off its own Serve ports and keeps data and workspaces', asRoot, async t => {
  const f = await fixture(t, root);
  assert.deepEqual(f.cli(), done);
  f.removed();
  assert.equal(f.helperRuns(), 1);
  assert.deepEqual(Object.keys(f.config().serve.Web), [`${dns}:9443`]);
});

for (const kill of ['stop', 'helper', 'files']) {
  test(`root uninstall killed at ${kill} resumes to one terminal`, asRoot, async t => {
    const f = await fixture(t, root);
    assert.equal(f.cli({ kill }).signal, 'SIGKILL');
    if (kill === 'files') {
      assert.equal(existsSync(f.install), false);
      assert.equal(readHostOp(f.host).step, 'uninstall-files');
      return;
    }
    assert.deepEqual(f.cli({ resume: true }), done);
    f.removed();
    assert.equal(f.events().filter(event => event.ev === 'committed').length, 1);
  });
}

test('an ordinary uninstall stops with needs-sudo until the root program ran, then resumes', asRoot, async t => {
  const f = await fixture(t, ordinary);
  assert.deepEqual(f.cli(), { ...done, exit: 3 });
  assert.equal(readHostOp(f.host).step, 'uninstall-system');
  assert.deepEqual(f.events().at(-1), { ...f.events().at(-1), ev: 'wait', code: 'needs-sudo' });
  assert.equal(existsSync(join(f.unitsDir, units[1])), true);
  assert.ok(f.config().calls.some(([path, ...args]) => path === '/usr/bin/sudo' && args.join(' ') === `-n -- /usr/bin/systemctl stop ${units[1]}`));
  assert.equal(f.helperRuns(), 0);
  assert.deepEqual(f.cli({ resume: true }), { ...done, exit: 3 });
  rmSync(f.unitsDir, { recursive: true });
  assert.deepEqual(f.cli({ resume: true }), done);
  f.removed();
  assert.equal(f.helperRuns(), 0);
});

test('delete data removes the state directory last and never a workspace', asRoot, async t => {
  for (const account of [root, ordinary]) {
    const f = await fixture(t, account);
    if (account === ordinary) {
      assert.deepEqual(f.cli({ deleteData: true }), { ...done, exit: 3 });
      assert.equal(existsSync(join(f.state, 'aihub/data/sample')), true);
      rmSync(f.unitsDir, { recursive: true });
    }
    assert.deepEqual(f.cli({ deleteData: true, resume: account === ordinary }), done);
    assert.equal(existsSync(f.install), false);
    assert.equal(existsSync(f.state), false);
    assert.equal(readFileSync(f.workspace, 'utf8'), 'workspace retained');
  }
});

test('a failed Serve off is a warning and the uninstall still commits', asRoot, async t => {
  const f = await fixture(t, root);
  f.saveConfig({ ...f.config(), failServe: true });
  assert.deepEqual(f.cli(), done);
  f.removed();
  assert.ok(f.events().some(event => event.ev === 'skip' && event.code === 'hostop-serve-off-failed'));
});

test('cancel releases the pause before stop; force proceeds without idle', asRoot, async t => {
  for (const request of ['cancel', 'force']) {
    const f = await fixture(t, root);
    f.saveConfig({ ...f.config(), request });
    assert.deepEqual(f.cli(), { ...done, exit: request === 'cancel' ? 1 : 0 });
    assert.equal(f.events().at(-1).ev, request === 'cancel' ? 'rolled-back' : 'committed');
    assert.equal(existsSync(f.install), request === 'cancel');
    f.kept();
  }
});

test('refuses a sudo caller and does not claim a host operation', asRoot, async t => {
  const f = await fixture(t, root);
  assert.deepEqual(f.cli({ sudoUid: '1000' }), { ...done, exit: 2, stderr: 'hostop-lifecycle-use-install-account\n' });
  assert.equal(readHostOp(f.host), null);
  assert.deepEqual(f.config().calls, []);
});
