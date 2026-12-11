import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { parseCli } from '../cli.ts';
import { pfWrapper, renderRootSetup, units } from '../linux.ts';
import { readHostOp, readHostOpEvents } from '../state.ts';

test('uninstall accepts only a version, an operation id, a client label and optional resume', () => {
  const argv = ['uninstall', '--op', 'op_uninstall', '--from', '0.3.0-rc.5', '--client', 'desktop'];
  assert.deepEqual(parseCli(argv), { kind: 'uninstall', id: 'op_uninstall', from: '0.3.0-rc.5', client: 'desktop', resume: false });
  assert.equal(parseCli([...argv, '--resume']).resume, true);
  for (const bad of [['--delete-data'], ['--account', 'other'], ['--path', '/tmp/elsewhere'], ['--remote'], ['--from', '1.2.3']]) {
    assert.throws(() => parseCli([...argv, ...bad]), /hostop-invalid-arguments/);
  }
});

const version = '0.3.0-rc.5', id = 'op_remove_fixture', dns = 'test.fixture.ts.net';
const argv = ['uninstall', '--op', id, '--from', version, '--client', 'fixture'];
const source = name => fileURLToPath(new URL(`../${name}`, import.meta.url));
const root = { uid: 0, name: 'root', home: '/root' };

async function fixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), 'hostop-uninstall-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const layout = { install: join(tmp, 'installation'), state: join(tmp, 'station'), entry: join(tmp, 'bin/pf') };
  const { install, state, entry } = layout;
  const host = join(state, 'host'), unitsDir = join(tmp, 'units'), sudoers = join(tmp, 'sudoers/polyforge');
  const settings = join(host, 'host.json'), control = join(tmp, 'system.json'), workspace = join(tmp, 'workspace/work');
  const release = `releases/${version}`, runtimePath = `${release}/runtime/bin/node`, scriptPath = `${release}/hostop/hostop.mjs`;
  const archive = `${install}.uninstalled`;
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
  save(settings, JSON.stringify({ port: 30141, origin: `https://${dns}`, preview: `https://${dns}:8443`, workspaces: [dirname(workspace)] }));
  save(entry, pfWrapper(install), 0o755);
  const spec = renderRootSetup(root);
  save(join(unitsDir, units[0]), spec.hub, 0o644);
  save(join(unitsDir, units[1]), spec.station, 0o644);
  save(join(install, release, '.release.json'), JSON.stringify({ version, source: { type: 'dev', sha256: 'a'.repeat(64) } }));
  save(join(install, release, 'bin/pf'), '# fixture only', 0o755);
  symlinkSync(release, join(install, 'current'));
  mkdirSync(dirname(join(install, runtimePath)), { recursive: true });
  copyFileSync(process.execPath, join(install, runtimePath), constants.COPYFILE_FICLONE);
  const mapping = port => ({ Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } });
  saveConfig({ active: Object.fromEntries(units.map(name => [name, 'active'])), unitFileState: {}, calls: [], dns,
    serve: { TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 9443: { HTTPS: true } },
      Web: { [`${dns}:443`]: mapping(30141), [`${dns}:8443`]: mapping(30142), [`${dns}:9443`]: mapping(31000) } } });
  await build({ entryPoints: [source('main.ts')], outfile: join(install, scriptPath), bundle: true, platform: 'node', format: 'esm',
    plugins: [{ name: 'fixture-only', setup(builder) {
      builder.onResolve({ filter: /^\.\/(linux|uninstall-linux)\.ts$/ }, ({ path }) => ({ path, namespace: 'fixture' }));
      builder.onLoad({ filter: /./, namespace: 'fixture' }, ({ path }) => ({ resolveDir: tmp, contents: path === './linux.ts' ? `
        export * from ${JSON.stringify(source('linux.ts'))};
        export const accountPaths = () => (${JSON.stringify(layout)});
        export const lookupAccount = async key => { if (key !== '0') throw Error('unexpected account'); return ${JSON.stringify(root)}; };
        export const requireRootControlled = path => { if (path !== ${JSON.stringify(tmp)} && !path.startsWith(${JSON.stringify(`${tmp}/`)})) throw Error('outside fixture'); };
      ` : `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { rootUninstallPlatform as platform } from ${JSON.stringify(source('uninstall-linux.ts'))};
        import { requireRootControlled } from './linux.ts';
        import { readHostOp, requestHostOp } from ${JSON.stringify(source('state.ts'))};
        export { retiredInstall } from ${JSON.stringify(source('uninstall-linux.ts'))};
        const control = ${JSON.stringify(control)}, unitsDir = ${JSON.stringify(unitsDir)}, host = ${JSON.stringify(host)};
        const originalRename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (process.env.FIXTURE_KILL === 'archive-state' && to === host + '/host-op.last.json') process.kill(process.pid, 'SIGKILL');
          originalRename(from, to);
          if (process.env.FIXTURE_KILL === 'after-retire' && to === ${JSON.stringify(archive)}) process.kill(process.pid, 'SIGKILL');
        };
        syncBuiltinESMExports();
        async function cmd(path, args) {
          const c = JSON.parse(fs.readFileSync(control, 'utf8'));
          const save = () => fs.writeFileSync(control, JSON.stringify(c));
          const result = (stdout = '', code = 0) => ({ stdout, code, stderr: '' });
          c.calls.push([path, ...args]); save();
          const [action, name] = args;
          if (path === '/usr/bin/systemctl') {
            if (action === 'show') {
              const unit = args.at(-1), fragment = unitsDir + '/' + unit;
              if (!fs.existsSync(fragment)) return result('LoadState=not-found\\nActiveState=inactive\\n', 1);
              return result('Id=' + unit + '\\nLoadState=loaded\\nFragmentPath=' + fragment + '\\nDropInPaths=' + (c.dropin || '') +
                '\\nNeedDaemonReload=no\\nActiveState=' + c.active[unit] + '\\nUnitFileState=' + (c.unitFileState[unit] || 'enabled') + '\\n');
            }
            if (action === 'stop') {
              if (!fs.existsSync(host + '/hold')) throw Error('hold must precede stop');
              c.active[name] = 'inactive'; save(); return result();
            }
            if (action === 'disable') {
              if (c.failDisable === name) return result('', 1);
              c.unitFileState[name] = 'disabled'; save(); return result();
            }
            if (action === 'daemon-reload') return result();
          }
          if (path === '/usr/bin/tailscale') {
            if (action === 'status') return result(JSON.stringify({ BackendState: 'Running', Self: { DNSName: c.dns + '.' } }));
            if (action === 'serve' && name === 'status') return result(JSON.stringify(c.serve));
            if (action === 'serve' && name === '--bg' && args[3] === 'off') {
              const port = args[2].split('=')[1];
              if (c.failServe === port) return result('', 1);
              delete c.serve.TCP[port]; delete c.serve.Web[c.dns + ':' + port]; save(); return result();
            }
          }
          if (path === ${JSON.stringify(join(install, release, 'bin/pf'))} && args[2] === '--host') {
            if (name === 'pause' && c.request) {
              requestHostOp(host, ${JSON.stringify(id)}, readHostOp(host).attempt, c.request);
            }
            return name === 'pause' ? result(JSON.stringify({ paused: true, idle: !c.request })) : result('{"paused":false}');
          }
          throw Error('unexpected fake command');
        }
        export const rootUninstallPlatform = (account, layout, version) => platform(account, layout, version, {
          cmd, unitsDir, sudoers: ${JSON.stringify(sudoers)}, secure: requireRootControlled,
          mounts: () => JSON.parse(fs.readFileSync(control, 'utf8')).mounts || '1 0 1:1 / / rw - tmpfs tmpfs rw',
        });
      ` }));
    } }],
  });
  const cli = ({ fromArchive = false, resume = false, kill, sudoUid, args = argv } = {}) => {
    const dir = fromArchive ? archive : install;
    const child = spawnSync(join(dir, runtimePath), [join(dir, scriptPath), ...args, ...(resume ? ['--resume'] : [])], {
      cwd: tmp, encoding: 'utf8', timeout: 8_000, env: { HOME: tmp, PATH: '/usr/bin:/bin',
        ...(kill ? { FIXTURE_KILL: kill } : {}), ...(sudoUid ? { SUDO_UID: sudoUid } : {}) },
    });
    if (child.error) throw child.error;
    return { exit: child.status, signal: child.signal, stdout: child.stdout, stderr: child.stderr };
  };
  const events = () => readHostOpEvents(host, id);
  const keepData = () => {
    assert.equal(readFileSync(workspace, 'utf8'), 'workspace retained');
    assert.equal(readFileSync(join(state, 'aihub/data/sample'), 'utf8'), 'db retained');
    assert.equal(readFileSync(join(host, 'host-key'), 'utf8'), 'fixture only');
  };
  return { archive, cli, config, entry, events, host, install, keepData, save, saveConfig, settings, sudoers, unitsDir };
}

const rootFixture = { skip: process.platform !== 'linux' || process.getuid() !== 0 };
const ok = { exit: 0, signal: null, stdout: '', stderr: '' };
const no = { ...ok, exit: 1 };
const mutations = calls => calls.filter(([, action]) => ['stop', 'disable', 'daemon-reload'].includes(action));

test('root uninstall uses the durable operation and preserves workspace and data', rootFixture, async t => {
  const f = await fixture(t);
  const result = f.cli(), events = f.events();
  assert.deepEqual(result, ok, JSON.stringify({ result, terminal: events.at(-1) }));
  assert.equal(events.at(-1).ev, 'committed');
  assert.equal(events.at(-1).code, 'hostop-installation-retained');
  assert.equal(readHostOp(f.host), null);
  const cfg = f.config();
  assert.deepEqual(mutations(cfg.calls).map(args => args.slice(1)), [['stop', units[1]], ['stop', units[0]],
    ['disable', units[1]], ['disable', units[0]], ['daemon-reload']]);
  assert.deepEqual(Object.keys(cfg.serve.TCP), ['9443']);
  assert.equal(existsSync(f.entry), false);
  for (const unit of units) assert.equal(existsSync(join(f.unitsDir, unit)), false);
  assert.equal(existsSync(f.install), false);
  assert.equal(existsSync(f.archive), true);
  assert.equal(existsSync(join(f.host, 'hold')), true);
  f.keepData();
  assert.deepEqual(f.cli({ fromArchive: true, resume: true }), ok);
  assert.deepEqual(f.events(), events);
});

for (const kill of ['after-retire', 'archive-state']) {
  test(`SIGKILL ${kill}: archived entry resumes to one durable terminal without repeating side effects`, rootFixture, async t => {
    const f = await fixture(t);
    assert.equal(f.cli({ kill }).signal, 'SIGKILL');
    assert.equal(readHostOp(f.host).step, 'retire-installation');
    assert.deepEqual(readHostOp(f.host).source, { type: 'dev', sha256: 'a'.repeat(64) });
    assert.equal(f.events().some(event => event.ev === 'committed'), kill === 'archive-state');
    assert.equal(existsSync(f.install), false);
    assert.equal(existsSync(f.archive), true);
    const calls = f.config().calls;
    assert.deepEqual(f.cli({ fromArchive: true, resume: true, args: [...argv.slice(0, -1), 'different'] }),
      { ...ok, exit: 2, stderr: 'hostop-resume-argv-mismatch\n' });
    const manifest = join(f.archive, 'releases', version, '.release.json');
    const original = readFileSync(manifest, 'utf8');
    f.save(manifest, JSON.stringify({ version, source: { type: 'dev', sha256: 'b'.repeat(64) } }));
    assert.deepEqual(f.cli({ fromArchive: true, resume: true }), { ...ok, exit: 2, stderr: 'hostop-release-provenance-invalid\n' });
    f.save(manifest, original);
    assert.deepEqual(f.cli({ fromArchive: true, resume: true }), ok);
    assert.equal(f.events().filter(event => event.ev === 'committed').length, 1);
    assert.deepEqual(f.config().calls, calls);
    f.keepData();
  });
}

test('unit disable failure stays stuck; replay does not touch the removed unit twice', rootFixture, async t => {
  const f = await fixture(t);
  f.saveConfig({ ...f.config(), failDisable: units[0] });
  assert.deepEqual(f.cli(), no);
  assert.equal(readHostOp(f.host).phase, 'stuck');
  assert.equal(existsSync(join(f.unitsDir, units[1])), false);
  assert.equal(existsSync(join(f.unitsDir, units[0])), true);
  f.saveConfig({ ...f.config(), failDisable: null });
  assert.deepEqual(f.cli({ resume: true }), ok);
  assert.equal(f.config().calls.filter(([, action, name]) => action === 'disable' && name === units[1]).length, 1);
  assert.equal(f.events().at(-1).attempt, 2);
  f.keepData();
});

test('Serve failure resumes on the remaining port without re-removing the first', rootFixture, async t => {
  const f = await fixture(t);
  f.saveConfig({ ...f.config(), failServe: '8443' });
  assert.deepEqual(f.cli(), no);
  assert.equal(f.events().at(-1).code, 'hostop-uninstall-serve-off');
  assert.deepEqual(Object.keys(f.config().serve.TCP), ['8443', '9443']);
  f.saveConfig({ ...f.config(), failServe: null });
  assert.deepEqual(f.cli({ resume: true }), ok);
  assert.equal(f.config().calls.filter(([, action, bg, flag, value]) => action === 'serve' && bg === '--bg' && flag === '--https=443' && value === 'off').length, 1);
  assert.deepEqual(Object.keys(f.config().serve.TCP), ['9443']);
  f.keepData();
});

test('reassigned and shared Serve routes are not removed', rootFixture, async t => {
  const f = await fixture(t), c = f.config();
  c.serve.Web[`${dns}:443`].Handlers['/'].Proxy = 'http://127.0.0.1:40501';
  c.serve.Web[`${dns}:8443`].Handlers['/else'] = { Proxy: 'http://127.0.0.1:40502' };
  f.saveConfig(c);
  assert.deepEqual(f.cli(), ok);
  assert.deepEqual(f.config().serve, c.serve);
  assert.deepEqual(f.events().filter(event => event.ev === 'skip').map(event => event.code),
    ['hostop-serve-443-not-owned', 'hostop-serve-8443-not-owned']);
  f.keepData();
});

test('local installations do not invoke Tailscale; an empty remote config is already absent', rootFixture, async t => {
  const local = await fixture(t);
  local.save(local.settings, JSON.stringify({ port: 30141, origin: 'http://127.0.0.1:30141', preview: 'http://127.0.0.1:30142' }));
  assert.deepEqual(local.cli(), ok);
  assert(!local.config().calls.some(([path]) => path === '/usr/bin/tailscale'));
  const remote = await fixture(t);
  remote.saveConfig({ ...remote.config(), serve: null });
  assert.deepEqual(remote.cli(), ok);
  assert(!remote.config().calls.some(([path, ...args]) => path === '/usr/bin/tailscale' && args.includes('off')));
});

test('cancel releases the pause before stop; force proceeds without idle', rootFixture, async t => {
  for (const request of ['cancel', 'force']) {
    const f = await fixture(t);
    f.saveConfig({ ...f.config(), request });
    assert.deepEqual(f.cli(), request === 'cancel' ? no : ok);
    assert.equal(f.events().at(-1).ev, request === 'cancel' ? 'rolled-back' : 'committed');
    assert.equal(f.config().calls.some(([, action, verb]) => action === '--json' && verb === 'resume'), request === 'cancel');
    assert.equal(existsSync(f.install), request === 'cancel');
    f.keepData();
  }
});

test('foreign unit, drop-in, sudoers, nested mount and occupied archive all fail before mutations', rootFixture, async t => {
  const cases = [
    [f => f.save(join(f.unitsDir, units[1]), 'foreign unit', 0o644), 'hostop-system-file-conflict'],
    [f => f.saveConfig({ ...f.config(), dropin: 'override' }), 'hostop-uninstall-unit-provenance'],
    [f => f.save(f.sudoers, 'foreign sudoers'), 'hostop-uninstall-root-provenance'],
    [f => f.saveConfig({ ...f.config(), mounts: `2 1 1:1 / ${f.install}/workspace rw - tmpfs tmpfs rw` }), 'hostop-uninstall-installation-mounted'],
    [f => mkdirSync(f.archive), 'hostop-uninstall-archive-exists'],
  ];
  for (const [mutate, code] of cases) {
    const f = await fixture(t);
    mutate(f);
    assert.deepEqual(f.cli(), no);
    assert.equal(f.events().at(-1).code, code);
    assert.equal(mutations(f.config().calls).length, 0);
    assert.equal(existsSync(join(f.host, 'hold')), false);
    assert.equal(existsSync(f.entry), true);
    f.keepData();
  }
});

test('refuses a sudo caller and does not claim a host operation', rootFixture, async t => {
  const f = await fixture(t);
  assert.deepEqual(f.cli({ sudoUid: '1000' }), { ...ok, exit: 2, stderr: 'hostop-lifecycle-use-install-account\n' });
  assert.equal(readHostOp(f.host), null);
  assert.deepEqual(f.config().calls, []);
});
