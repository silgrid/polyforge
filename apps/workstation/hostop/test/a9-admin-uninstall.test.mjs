import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { adminUninstallScript, ensureAdminHelper } from '../admin-uninstall.ts';
import { nssAccount } from '../linux.ts';

const account = { uid: 1000, name: 'fixture', home: '/home/fixture' };
const spec = { hub: 'fixture hub\n', station: 'fixture station\n', sudoers: 'fixture grants\n' };

test('the admin entry is a fixed isolated script bound to the installer account and resources', () => {
  const text = adminUninstallScript(account, spec, true);
  assert.match(text, /^#!\/usr\/bin\/python3 -I\n/);
  assert.match(text, /\/var\/lib\/polyforge\/host-admin/);
  assert.notEqual(text, adminUninstallScript({ ...account, uid: 1001 }, spec, true));
  assert.notEqual(text, adminUninstallScript(account, spec, false));
  assert.notEqual(text, adminUninstallScript({ ...account, home: '/home/different' }, spec, true));
  assert.notEqual(text, adminUninstallScript(account, { ...spec, station: 'different' }, true));
});

test('installation binds before system resources exist and never adopts or overwrites a previous binding', async () => {
  let saved, creates = 0;
  const io = {
    matches(text) { if (saved === undefined) return false; assert.equal(saved, text); return true; },
    async create(text) { assert.equal(saved, undefined); saved = text; creates++; },
  };
  assert.equal(await ensureAdminHelper(account, spec, true, true, io), false);
  assert.equal(creates, 0);
  assert.equal(await ensureAdminHelper(account, spec, true, false, io), true);
  assert.equal(await ensureAdminHelper(account, spec, true, true, io), true);
  await assert.rejects(ensureAdminHelper({ ...account, uid: 1001 }, spec, true, true, io));
  assert.equal(creates, 1);
});

test('installer NSS binding does not open the account home', async () => {
  const read = async (file, args, home) => {
    assert.equal(file, '/usr/bin/getent');
    assert.deepEqual(args, ['passwd', 'fixture']);
    assert.equal(home, '/');
    return { code: 0, stdout: 'fixture:x:1000:1000::/home/fixture:/bin/sh\n', stderr: '' };
  };
  assert.deepEqual(await nssAccount('fixture', read), account);
  await assert.rejects(nssAccount('fixture', async () => ({ code: 0, stdout: 'different:x:1000:1000::/home/fixture:/bin/sh\n', stderr: '' })), /hostop-account-invalid/);
});

test('admin helper refuses activation and handles exact system teardown and interrupted delivery in isolation', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'hostop-admin-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const program = join(scratch, 'helper'), harness = join(scratch, 'fixture.py');
  writeFileSync(program, adminUninstallScript(account, spec, true));
  writeFileSync(harness, fixture);
  chmodSync(scratch, 0o755);
  const as = process.getuid() === 0 ? { uid: 65534, gid: 65534 } : {};
  const run = spawnSync('/usr/bin/python3', ['-I', harness, program], {
    ...as, cwd: scratch, encoding: 'utf8', timeout: 15_000, env: { PATH: '/usr/bin:/bin', HOME: scratch, LANG: 'C.UTF-8' },
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'admin uninstall fixture passed\n');
});

const fixture = String.raw`
import contextlib, fcntl, io, os, pathlib, pwd, runpy, sys, tempfile
from types import SimpleNamespace

assert os.getuid() != 0 and os.geteuid() != 0
TOKEN = 'a' * 32
OTHER = 'b' * 32
p = runpy.run_path(sys.argv[1])['main'].__globals__

@contextlib.contextmanager
def world():
    with tempfile.TemporaryDirectory() as tmp:
        root = pathlib.Path(tmp)
        units = root / 'units'
        units.mkdir()
        sudoers, lock, journal = (root / name for name in ('grant', 'lock', 'journal'))
        for path, mode, value in [(units / name, 0o644, data) for name, data in p['UNITS'].items()] + [
            (sudoers, 0o440, p['BOUND']['sudoers']), (lock, 0o600, '')]:
            path.write_text(value)
            path.chmod(mode)
        p.update(ROOT=tmp, UNIT_DIR=str(units), SUDOERS=str(sudoers), LOCK=str(lock), JOURNAL=str(journal))
        real_stat = os.fstat
        def check_fd(fd, mode):
            st = real_stat(fd)
            assert os.path.realpath('/proc/self/fd/' + str(fd)).startswith(tmp + '/')
            assert st.st_mode & 0o777 == mode and st.st_nlink == 1
        p['secure_dir'] = lambda path: (_ for _ in ()).throw(AssertionError(path)) if not str(path).startswith(tmp) else None
        p['secure_fd'] = check_fd
        calls, stopped, disabled = [], set(), set()
        proof = {'id': 'fixture-id', 'dns': 'node.fixture.ts.net', 'port': 30141}
        dns = proof['dns']
        def handler(target): return {'Handlers': {'/': {'Proxy': 'http://127.0.0.1:' + str(target)}}}
        serve = {'TCP': {'443': {'HTTPS': True}, '8443': {'HTTPS': True}, '9443': {'HTTPS': True}},
                 'Web': {dns + ':443': handler(30141), dns + ':8443': handler(30142), dns + ':9443': handler(30143)}}
        state = dict(proof=proof, calls=calls, serve=serve, stopped=stopped, dropins='', fail_port=None, dns=dns)
        def fake(binary, *args, **_):
            calls.append((binary, args))
            if binary == p['SYSTEMCTL']:
                verb, name = args[0], args[-1]
                if verb == 'show':
                    if not (units / name).exists():
                        return 'LoadState=not-found\nActiveState=inactive\nFragmentPath=\nDropInPaths=\n'
                    values = dict(Id=name, Names=name, User='fixture', LoadState='loaded', FragmentPath=str(units / name),
                                  DropInPaths=state['dropins'], NeedDaemonReload='no', ActiveState='inactive' if name in stopped else 'active',
                                  UnitFileState='disabled' if name in disabled else 'enabled')
                    return '\n'.join(k + '=' + v for k, v in values.items())
                if verb == 'stop': stopped.add(name); return ''
                if verb == '--no-reload' and args[1] == 'disable': disabled.add(name); return ''
                if verb == 'daemon-reload': return ''
            if binary == p['TAILSCALE']:
                if args == ('status', '--json'):
                    return p['json'].dumps({'BackendState': 'Running', 'Self': {'ID': proof['id'], 'DNSName': state['dns'] + '.'}})
                if args == ('serve', 'status', '--json'): return p['json'].dumps(serve)
                if args[:2] == ('serve', '--bg') and args[-1] == 'off':
                    port = args[2].split('=')[1]
                    if state['fail_port'] == port: raise p['Refused']('fake-off-failed')
                    del serve['Web'][dns + ':' + port], serve['TCP'][port]
                    return ''
            raise AssertionError((binary, args))
        p['command'] = fake
        account = SimpleNamespace(pw_uid=1000, pw_name='fixture', pw_dir='/home/fixture')
        p['pwd'] = SimpleNamespace(getpwnam=lambda name: account, getpwuid=lambda uid: account)
        os.environ.update(SUDO_UID='1000', SUDO_USER='fixture')
        yield SimpleNamespace(root=root, units=units, sudoers=sudoers, lock=lock, journal=journal, state=state, account=account)

def fails(code, fn):
    try:
        fn()
    except p['Refused'] as error:
        assert str(error) == code, str(error)
    else:
        raise AssertionError('unexpected success: ' + code)

def mutate_calls(w):
    return [args for _, args in w.state['calls'] if args[0] in ('stop', '--no-reload', 'daemon-reload') or args[-1] == 'off']

def receipt():
    out = io.StringIO()
    with contextlib.redirect_stdout(out): p['complete'](TOKEN)
    assert out.getvalue() == 'polyforge-root-uninstall-completed:' + TOKEN + '\n'

with world() as w:
    fails('coordination-unavailable', lambda: p['coordination'](TOKEN))
    fails('not-completed', lambda: p['complete'](TOKEN))
    assert not w.journal.exists() and not w.state['calls']
    w.account.pw_dir = '/home/different'
    fails('account', p['require_account'])
    w.account.pw_dir = '/home/fixture'
    os.environ['SUDO_UID'] = '1001'
    fails('account', p['require_account'])
    os.environ['SUDO_UID'] = '1000'
    p['pwd'].getpwuid = lambda uid: SimpleNamespace(pw_uid=uid, pw_name='different', pw_dir='/home/fixture')
    fails('account', p['require_account'])

with world() as w:
    (w.units / 'polyforge-aihub.service').unlink()
    fails('system-file', lambda: p['apply'](TOKEN, w.state['proof']))
    assert not mutate_calls(w) and not w.journal.exists()

with world() as w:
    w.state['dropins'] = '/etc/systemd/system/other.conf'
    fails('unit-provenance', lambda: p['apply'](TOKEN, w.state['proof']))
    assert not mutate_calls(w) and not w.journal.exists()
    w.state['dropins'] = ''
    w.sudoers.chmod(0o644)
    try: p['apply'](TOKEN, w.state['proof'])
    except AssertionError: pass
    else: raise AssertionError('wrong mode accepted')
    assert not mutate_calls(w) and not w.journal.exists()

for case in ('target', 'shared', 'funnel', 'dns', 'proof'):
    with world() as w:
        route = 'node.fixture.ts.net:8443'
        if case == 'target': w.state['serve']['Web'][route]['Handlers']['/']['Proxy'] = 'http://127.0.0.1:31000'
        if case == 'shared': w.state['serve']['Web'][route]['Handlers']['/else'] = {'Proxy': 'http://127.0.0.1:31000'}
        if case == 'funnel': w.state['serve']['AllowFunnel'] = {route: True}
        if case == 'dns': w.state['dns'] = 'changed.fixture.ts.net'
        if case == 'proof': w.state['proof'] = None
        code = {'dns': 'serve-node', 'proof': 'serve-proof'}.get(case, 'serve-provenance')
        fails(code, lambda: p['apply'](TOKEN, w.state['proof']))
        assert not mutate_calls(w) and not w.journal.exists()

with world() as w:
    w.state['fail_port'] = '8443'
    fails('fake-off-failed', lambda: p['apply'](TOKEN, w.state['proof']))
    assert p['journal']()['step'] == 'serve'
    assert w.sudoers.is_file()
    assert not list(w.units.iterdir())
    assert set(w.state['serve']['TCP']) == {'8443', '9443'}
    fails('not-completed', lambda: p['complete'](TOKEN))
    fails('operation-mismatch', lambda: p['apply'](OTHER, w.state['proof']))
    fails('operation-mismatch', lambda: p['apply'](TOKEN, {**w.state['proof'], 'port': 31000}))
    w.state['fail_port'] = None
    p['apply'](TOKEN, w.state['proof'])
    assert set(w.state['serve']['TCP']) == {'9443'}
    assert not w.sudoers.exists()
    assert sum(args[-1] == 'off' and args[-2] == '--https=443' for args in mutate_calls(w)) == 1
    assert sum(args[0] == 'stop' for args in mutate_calls(w)) == 2
    before = mutate_calls(w)
    receipt(); receipt()
    assert mutate_calls(w) == before
    w.state['serve']['TCP']['443'] = {'HTTPS': True}
    w.state['serve']['Web']['node.fixture.ts.net:443'] = {'Handlers': {'/': {'Proxy': 'http://127.0.0.1:30141'}}}
    fails('serve-remaining', lambda: p['complete'](TOKEN))
    assert mutate_calls(w) == before

with world() as w:
    real_write = p['sync_record']
    def interrupt(record):
        if record['step'] == 'done': raise p['Refused']('after-sudoers')
        real_write(record)
    p['sync_record'] = interrupt
    fails('after-sudoers', lambda: p['apply'](TOKEN, w.state['proof']))
    p['sync_record'] = real_write
    assert p['journal']()['step'] == 'sudoers' and not w.sudoers.exists()
    p['apply'](TOKEN, w.state['proof'])
    receipt()

with world() as w:
    # Exercise the kernel lock against the helper's own separate open, without entering any system command.
    p['os'] = SimpleNamespace(**{k: getattr(os, k) for k in dir(os) if not k.startswith('_')})
    p['os'].getuid = p['os'].geteuid = lambda: 0
    p['os'].dup2 = lambda *_: None
    sys.argv = [str(w.root / 'uninstall'), 'apply', TOKEN]
    with w.lock.open('rb') as hold:
        fcntl.flock(hold, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try: p['main']()
        except BlockingIOError: pass
        else: raise AssertionError('concurrent execution accepted')
    fails('coordination-unavailable', p['main'])
    assert not w.journal.exists() and not w.state['calls']

print('admin uninstall fixture passed')
`;
