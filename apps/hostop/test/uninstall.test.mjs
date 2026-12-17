import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { buildHostop } from '../build.mjs';
import { parseCli } from '../cli.ts';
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

const version = '0.3.0-rc.5', id = 'op_remove_fixture';
const argv = ['uninstall', '--op', id, '--from', version, '--client', 'fixture'];

// The process runs as root either way; the faked account decides which layout and home the uninstall uses.
async function fixture(t, account) {
  const tmp = mkdtempSync(join(tmpdir(), 'hostop-uninstall-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  account = { ...account, home: join(tmp, 'account') };
  const accountShare = join(account.home, '.local/share/polyforge');
  const accountConfig = join(account.home, '.config/polyforge');
  for (const [dir, file] of [[accountShare, 'cells/default/identity.json'], [accountConfig, 'config.toml']]) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), 'foreign pf');
  }
  const layout = { install: join(tmp, 'installation'), state: join(tmp, 'station'), entry: join(tmp, 'bin/pf') };
  const { install, state, entry } = layout;
  const host = join(state, 'host'), control = join(tmp, 'system.json'), workspace = join(tmp, 'workspace/work');
  const release = `releases/${version}`, runtimePath = `${release}/runtime/bin/node`, scriptPath = `${release}/hostop/hostop.mjs`;
  const save = (path, text, mode = 0o600) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode });
    chmodSync(path, mode);
  };
  save(workspace, 'workspace retained');
  save(join(state, 'aihub/data/sample'), 'db retained');
  save(join(host, 'host-key'), 'fixture only');
  save(join(host, 'host.json'), JSON.stringify({ port: 30141, origin: 'https://host.example', preview: 'https://host.example:8443' }));
  save(entry, 'wrapper', 0o755);
  save(join(install, release, '.release.json'), JSON.stringify({ version, source: { type: 'channel', sha256: 'a'.repeat(64) } }));
  save(join(install, release, 'bin/pf'), '# fixture only', 0o755);
  symlinkSync(release, join(install, 'current'));
  mkdirSync(dirname(join(install, runtimePath)), { recursive: true });
  copyFileSync(process.execPath, join(install, runtimePath), constants.COPYFILE_FICLONE);
  save(control, JSON.stringify({ active: true, calls: [] }));
  await buildHostop(join(install, scriptPath), [{ name: 'fixture-only', setup(builder) {
      builder.onResolve({ filter: /^\.\/(linux|uninstall-linux)\.ts$/ }, ({ path }) => ({ path, namespace: 'fixture' }));
      builder.onLoad({ filter: /./, namespace: 'fixture' }, ({ path }) => ({ resolveDir: tmp, contents: path === './linux.ts' ? `
        export * from ${JSON.stringify(new URL('../linux.ts', import.meta.url).pathname)};
        export const accountPaths = () => (${JSON.stringify(layout)});
        export const nssAccount = async () => (${JSON.stringify(account)});
      ` : `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { uninstallPlatform as platform } from ${JSON.stringify(new URL('../uninstall-linux.ts', import.meta.url).pathname)};
        import { readHostOp, requestHostOp } from ${JSON.stringify(new URL('../state.ts', import.meta.url).pathname)};
        const control = ${JSON.stringify(control)}, host = ${JSON.stringify(host)};
        const kill = process.env.FIXTURE_KILL;
        const originalRm = fs.rmSync;
        fs.rmSync = (path, options) => {
          originalRm(path, options);
          if (kill === 'files' && path === ${JSON.stringify(install)}) process.kill(process.pid, 'SIGKILL');
        };
        syncBuiltinESMExports();
        const load = () => JSON.parse(fs.readFileSync(control, 'utf8'));
        const save = c => fs.writeFileSync(control, JSON.stringify(c));
        const result = (stdout = '', code = 0) => ({ stdout, code, stderr: '' });
        async function cmd(path, args) {
          const c = load(); c.calls.push([path, ...args]); save(c);
          if (path.endsWith('/bin/pf') && args.at(-1) === '--host') {
            if (args.includes('pause') && c.request) requestHostOp(host, ${JSON.stringify(id)}, readHostOp(host).attempt, c.request);
            return args.includes('pause') ? result(JSON.stringify({ paused: true, idle: !c.request })) : result('{"paused":false}');
          }
          throw Error('unexpected fake command ' + path + ' ' + args.join(' '));
        }
        const services = {
          lang: 'C.UTF-8',
          async isActive(port) { const c = load(); c.calls.push(['services.isActive', port]); save(c); return c.active; },
          async stop(port) {
            const c = load();
            if (!fs.existsSync(host + '/hold')) throw Error('hold must precede stop');
            c.calls.push(['services.stop', port]); c.active = false; save(c);
            if (kill === 'stop') process.kill(process.pid, 'SIGKILL');
          },
          async start(port) { const c = load(); c.calls.push(['services.start', port]); c.active = true; save(c); },
          async restartIdentity() { return null; },
        };
        export const uninstallPlatform = (account, layout, version) => platform(account, layout, version, cmd, services);
      ` }));
    } }]);
  const cli = ({ resume = false, kill, sudoUid, deleteData = false } = {}) => {
    const child = spawnSync(join(install, runtimePath), [join(install, scriptPath), ...argv, ...(deleteData ? ['--delete-data'] : []),
      ...(resume ? ['--resume'] : [])], { cwd: tmp, encoding: 'utf8', timeout: 8_000,
      env: { HOME: tmp, PATH: '/usr/bin:/bin', ...(kill ? { FIXTURE_KILL: kill } : {}), ...(sudoUid ? { SUDO_UID: sudoUid } : {}) } });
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
  const stopped = () => {
    const calls = JSON.parse(readFileSync(control, 'utf8')).calls;
    assert.ok(calls.some(([path]) => path === 'services.stop'));
    assert.equal(calls.some(([path]) => String(path).includes('sudo')), false);
  };
  return { cli, config: () => JSON.parse(readFileSync(control, 'utf8')), saveConfig: value => save(control, JSON.stringify(value)),
    events, host, install, state, workspace, kept, removed, stopped, accountShare, accountConfig };
}

const asRoot = { skip: process.platform !== 'linux' || process.getuid() !== 0 };
const root = { uid: 0, name: 'root', home: '/root' };
const ordinary = { uid: 1000, name: 'fixture', home: '/home/fixture' };
const done = { exit: 0, signal: null, stderr: '' };

for (const [label, account] of [['root', root], ['an ordinary account', ordinary]]) {
  test(`uninstall for ${label} stops the services, removes files and keeps data and workspaces`, asRoot, async t => {
    const f = await fixture(t, account);
    assert.deepEqual(f.cli(), done);
    f.removed();
    f.stopped();
  });
}

for (const kill of ['stop', 'files']) {
  test(`uninstall killed at ${kill} resumes to one terminal`, asRoot, async t => {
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

test('delete data removes the state directory last for either account', asRoot, async t => {
  for (const account of [root, ordinary]) {
    const f = await fixture(t, account);
    assert.deepEqual(f.cli({ deleteData: true }), done);
    assert.equal(existsSync(f.install), false);
    assert.equal(existsSync(f.state), false);
    assert.equal(readFileSync(f.workspace, 'utf8'), 'workspace retained');
    // Only the host's own state directory goes; the account's pf directories stay byte for byte.
    assert.equal(readFileSync(join(f.accountShare, 'cells/default/identity.json'), 'utf8'), 'foreign pf');
    assert.equal(readFileSync(join(f.accountConfig, 'config.toml'), 'utf8'), 'foreign pf');
  }
});

test('refuses a sudo caller and does not claim a host operation', asRoot, async t => {
  const f = await fixture(t, root);
  assert.deepEqual(f.cli({ sudoUid: '1000' }), { ...done, exit: 2, stderr: 'hostop-lifecycle-use-install-account\n' });
  assert.equal(readHostOp(f.host), null);
  assert.deepEqual(f.config().calls, []);
});
