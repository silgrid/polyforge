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

test('the fixed entry handles scoped system teardown, Serve outcomes and interrupted delivery in isolation', t => {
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
        calls, stopped, enabled = [], set(), set(p['UNITS'])
        cached_units, cached_enabled = enabled.copy(), enabled.copy()
        def reload():
            cached_units.clear()
            cached_units.update(path.name for path in units.iterdir())
            cached_enabled.clear()
            cached_enabled.update(enabled)
        dns = 'node.fixture.ts.net'
        def handler(target): return {'Handlers': {'/': {'Proxy': 'http://127.0.0.1:' + str(target)}}}
        serve = {'TCP': {'443': {'HTTPS': True}, '8443': {'HTTPS': True}, '9443': {'HTTPS': True}},
                 'Web': {dns + ':443': handler(30141), dns + ':8443': handler(30142), dns + ':9443': handler(30143)}}
        state = dict(calls=calls, serve=serve, stopped=stopped, dropins='', fail_port=None, dns=dns, raw=None,
                     no_effect=False, fail_stop=False, observations=0, change_after_observation=False, timeout=False,
                     enabled=enabled, interrupt_disable=False)
        def fake(binary, *args, **_):
            calls.append((binary, args))
            if binary == p['SYSTEMCTL']:
                verb, name = args[0], args[-1]
                if verb == 'show':
                    if name not in cached_units:
                        return 'LoadState=not-found\nActiveState=inactive\nFragmentPath=\nDropInPaths=\n'
                    stale = cached_enabled != enabled or cached_units != {path.name for path in units.iterdir()}
                    values = dict(Id=name, Names=name, User='fixture', LoadState='loaded', FragmentPath=str(units / name),
                                  DropInPaths=state['dropins'], NeedDaemonReload='yes' if stale else 'no',
                                  ActiveState='inactive' if name in stopped else 'active',
                                  UnitFileState='enabled' if name in cached_enabled else 'disabled')
                    return '\n'.join(k + '=' + v for k, v in values.items())
                if verb == 'stop':
                    if state['fail_stop']: raise p['Refused']('system-command')
                    stopped.add(name)
                    return ''
                if verb == 'disable' or args[:2] == ('--no-reload', 'disable'):
                    enabled.discard(name)
                    if state['interrupt_disable']: raise KeyboardInterrupt
                    if verb == 'disable': reload()
                    return ''
                if verb == 'daemon-reload': reload(); return ''
            if binary == p['TAILSCALE']:
                assert set(p['UNITS']) == stopped and not list(units.iterdir()), 'Serve must follow system teardown'
                if args == ('status', '--json', '--peers=false'):
                    return p['json'].dumps({'BackendState': 'Running', 'Self': {'DNSName': state['dns'] + '.'}})
                if args == ('serve', 'status', '--json'):
                    state['observations'] += 1
                    snapshot = state['raw'] if state['raw'] is not None else p['json'].dumps(serve)
                    if state['change_after_observation'] and state['observations'] == 1:
                        serve['Web'][dns + ':443'] = handler(31000)
                    return snapshot
                if args[:2] == ('serve', '--bg') and args[-1] == 'off':
                    port = args[2].split('=')[1]
                    if state['fail_port'] == port: raise p['Refused']('system-command')
                    if state['timeout']: raise p['subprocess'].TimeoutExpired('fixture-id', 1)
                    if not state['no_effect']:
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
    return [args for _, args in w.state['calls'] if args[0] in ('stop', 'disable', '--no-reload', 'daemon-reload') or args[-1] == 'off']

def expected(first='removed', second='removed', token=TOKEN):
    return 'polyforge-root-uninstall-completed:' + token + ':443=' + first + ',8443=' + second + '\n'

def cli(w, verb, token=TOKEN, extra=()):
    sys.argv = [str(w.root / 'uninstall'), verb, token, *extra]
    out = io.StringIO()
    with contextlib.redirect_stdout(out): p['main']()
    return out.getvalue()

# Use the production dispatcher without entering root or changing stdin in this fixture.
p['os'] = SimpleNamespace(**{k: getattr(os, k) for k in dir(os) if not k.startswith('_')})
p['os'].getuid = p['os'].geteuid = lambda: 0
p['os'].dup2 = lambda *_: None

with world() as w:
    fails('arguments', lambda: cli(w, 'apply', extra=('31000',)))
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
    p['command'](p['SYSTEMCTL'], 'daemon-reload')
    w.state['calls'].clear()
    fails('system-file', lambda: cli(w, 'apply'))
    assert not mutate_calls(w) and not w.journal.exists()

with world() as w:
    w.state['dropins'] = '/etc/systemd/system/other.conf'
    fails('unit-provenance', lambda: cli(w, 'apply'))
    assert not mutate_calls(w) and not w.journal.exists()
    w.state['dropins'] = ''
    w.sudoers.chmod(0o644)
    try: cli(w, 'apply')
    except AssertionError: pass
    else: raise AssertionError('wrong mode accepted')
    assert not mutate_calls(w) and not w.journal.exists()

with world() as w:
    w.state['fail_stop'] = True
    fails('system-command', lambda: cli(w, 'apply'))
    assert p['journal']()['step'] == 'stop' and w.sudoers.exists()
    fails('not-completed', lambda: cli(w, 'status'))
    assert not any(binary == p['TAILSCALE'] for binary, _ in w.state['calls'])

with world() as w:
    assert cli(w, 'apply') == expected()
    assert set(w.state['serve']['TCP']) == {'9443'}
    assert not w.state['enabled'] and not list(w.units.iterdir()) and not w.sudoers.exists()
    assert [args for args in mutate_calls(w) if 'disable' in args] == [('disable', name) for name in p['UNITS']]
    assert sum(args[0] == 'stop' for args in mutate_calls(w)) == 2
    before = list(w.state['calls'])
    assert cli(w, 'status') == cli(w, 'apply') == expected()
    assert all(args[0] == 'show' for _, args in w.state['calls'][len(before):])
    fails('operation-mismatch', lambda: cli(w, 'apply', OTHER))
    fails('operation-mismatch', lambda: cli(w, 'status', OTHER))

for step in ('disable', 'unlink'):
    with world() as w:
        station, hub = p['UNITS']
        real_unlink = p['os'].unlink
        def interrupt_unlink(path):
            real_unlink(path)
            if path == str(w.units / station): raise KeyboardInterrupt
        if step == 'disable': w.state['interrupt_disable'] = True
        else: p['os'].unlink = interrupt_unlink
        try: cli(w, 'apply')
        except KeyboardInterrupt: pass
        else: raise AssertionError('expected interruption: ' + step)
        finally: p['os'].unlink = real_unlink
        w.state['interrupt_disable'] = False
        assert p['journal']()['step'] == step
        assert w.state['enabled'] == ({hub} if step == 'disable' else set())
        assert (w.units / station).exists() == (step == 'disable') and (w.units / hub).exists()
        assert p['unit_status'](hub)['NeedDaemonReload'] == 'yes'
        fails('operation-mismatch', lambda: cli(w, 'apply', OTHER))
        (w.units / hub).write_text('unexpected unit')
        fails('system-file', lambda: cli(w, 'apply'))
        (w.units / hub).write_text(p['UNITS'][hub])
        assert p['unit_status'](hub)['NeedDaemonReload'] == 'yes'
        assert cli(w, 'apply') == expected()
        assert not w.state['enabled'] and not list(w.units.iterdir()) and not w.sudoers.exists()

for case in ('target', 'shared', 'multiple-listeners', 'funnel', 'http', 'dns', 'bad-dns', 'malformed', 'foreground', 'duplicate'):
    with world() as w:
        route = 'node.fixture.ts.net:8443'
        if case == 'target': w.state['serve']['Web'][route]['Handlers']['/']['Proxy'] = 'http://127.0.0.1:31000'
        if case == 'shared': w.state['serve']['Web'][route]['Handlers']['/else'] = {'Proxy': 'http://127.0.0.1:31000'}
        if case == 'multiple-listeners': w.state['serve']['Web']['other.fixture.ts.net:8443'] = w.state['serve']['Web'][route]
        if case == 'funnel': w.state['serve']['AllowFunnel'] = {route: True}
        if case == 'http': w.state['serve']['TCP']['8443'] = {'HTTP': True}
        if case == 'dns': w.state['dns'] = 'changed.fixture.ts.net'
        if case == 'bad-dns': w.state['dns'] = 'not-a-tailnet-name'
        if case == 'malformed': w.state['serve']['Web'] = []
        if case == 'foreground': w.state['serve']['Foreground'] = {'session': {}}
        if case == 'duplicate': w.state['raw'] = '{"TCP":{},"TCP":{}}'
        if case in ('bad-dns', 'malformed', 'foreground', 'duplicate'):
            verdict = expected('unverified', 'unverified')
        elif case == 'dns': verdict = expected('preserved', 'preserved')
        else: verdict = expected('removed', 'preserved')
        assert cli(w, 'apply') == verdict, case
        assert '8443' in w.state['serve']['TCP'] and '9443' in w.state['serve']['TCP']
        assert not w.sudoers.exists() and not list(w.units.iterdir())

with world() as w:
    w.state['change_after_observation'] = True
    assert cli(w, 'apply') == expected('preserved', 'removed')
    assert set(w.state['serve']['TCP']) == {'443', '9443'}

with world() as w:
    p['BOUND']['remote'] = False
    try:
        assert cli(w, 'apply') == expected('not-configured', 'not-configured')
        assert not any(binary == p['TAILSCALE'] for binary, _ in w.state['calls'])
    finally:
        p['BOUND']['remote'] = True

with world() as w:
    w.state['raw'] = 'null'
    assert cli(w, 'apply') == expected('absent', 'absent')
    assert all(args[-1] != 'off' for args in mutate_calls(w))

with world() as w:
    w.state['fail_port'] = '8443'
    assert cli(w, 'apply') == expected('removed', 'off-failed')
    assert not w.sudoers.exists()
    assert set(w.state['serve']['TCP']) == {'8443', '9443'}
    before = len(w.state['calls'])
    w.state['raw'] = 'unreachable'
    assert cli(w, 'status') == cli(w, 'apply') == expected('removed', 'off-failed')
    assert all(args[0] == 'show' for _, args in w.state['calls'][before:])

for condition in ('no_effect', 'timeout'):
    with world() as w:
        w.state[condition] = True
        assert cli(w, 'apply') == expected('unverified', 'unverified')
        assert sum(args[-1] == 'off' for args in mutate_calls(w)) == 2
        assert '443' in w.state['serve']['TCP'] and '8443' in w.state['serve']['TCP']

with world() as w:
    real_cmd = p['command']
    def interrupt(binary, *args, **kwargs):
        result = real_cmd(binary, *args, **kwargs)
        if args[-2:] == ('--https=443', 'off'): raise KeyboardInterrupt
        return result
    p['command'] = interrupt
    try: cli(w, 'apply')
    except KeyboardInterrupt: pass
    else: raise AssertionError('expected interruption')
    p['command'] = real_cmd
    assert p['journal']()['step'] == 'serve'
    fails('not-completed', lambda: cli(w, 'status'))
    assert cli(w, 'apply') == expected('unverified', 'removed')
    assert sum(args[-2:] == ('--https=443', 'off') for args in mutate_calls(w)) == 1

with world() as w:
    real_write = p['sync_record']
    def interrupt(record):
        if record['step'] == 'done': raise p['Refused']('after-sudoers')
        real_write(record)
    p['sync_record'] = interrupt
    fails('after-sudoers', lambda: cli(w, 'apply'))
    p['sync_record'] = real_write
    assert p['journal']()['step'] == 'sudoers' and not w.sudoers.exists()
    fails('not-completed', lambda: cli(w, 'status'))
    assert cli(w, 'apply') == cli(w, 'status') == expected()

with world() as w:
    # Exercise the kernel lock against the helper's own separate open, without entering any system command.
    with w.lock.open('rb') as hold:
        fcntl.flock(hold, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try: cli(w, 'apply')
        except BlockingIOError: pass
        else: raise AssertionError('concurrent execution accepted')
    assert not w.journal.exists() and not w.state['calls']

print('admin uninstall fixture passed')
`;
