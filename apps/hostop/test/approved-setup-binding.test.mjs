import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCli } from '../cli.ts';
import { accountPaths, renderRootSetup } from '../linux.ts';

test('root setup takes only a well-formed ordinary account name', () => {
  assert.deepEqual(parseCli(['root-setup', '--account', 'installer', '--remote']), { kind: 'root-setup', account: 'installer', remote: true });
  assert.deepEqual(parseCli(['root-setup', '--account', 'installer']), { kind: 'root-setup', account: 'installer', remote: false });
  for (const input of [['root-setup'], ['root-setup', '--account', 'root'], ['root-setup', '--account', 'WITH SPACE'],
    ['root-setup', '--account', 'installer', '--expected-uid', '1000'], ['root-setup', '--account', 'a', '--account', 'b']]) {
    assert.throws(() => parseCli(input), /hostop-invalid-arguments/);
  }
});

test('install argv works for either install account', () => {
  const install = ['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture'];
  assert.deepEqual(parseCli(install), { kind: 'install', id: 'test', to: '0.3.0-rc.5', client: 'fixture', remote: false, resume: false });
  assert.equal(accountPaths({ uid: 0, name: 'root', home: '/root' }).install, '/opt/polyforge');
  assert.equal(accountPaths({ uid: 1000, name: 'installer', home: '/home/installer' }).install, '/home/installer/.local/lib/polyforge');
});

test('both units read the station environment from a file and sudoers grants one unit per command', () => {
  const spec = renderRootSetup({ uid: 1000, name: 'installer', home: '/home/installer' });
  assert.match(spec.station, /^EnvironmentFile=\/home\/installer\/\.local\/state\/polyforge\/station\/host\/station\.env$/m);
  assert.match(spec.station, /^ExecStart=\/home\/installer\/\.local\/lib\/polyforge\/current\/runtime\/bin\/node \/home\/installer\/\.local\/lib\/polyforge\/current\/station\/station\.mjs$/m);
  const grants = spec.sudoers.replace(/^installer ALL=\(root\) NOPASSWD: /, '').trim().split(', ');
  assert.equal(grants.length, 8);
  for (const grant of grants) assert.match(grant, /^\/usr\/bin\/systemctl (?:start|stop|restart|is-active) polyforge-(?:aihub|station)\.service$/);
});

test('systemd restarts both services whenever their process exits', () => {
  const spec = renderRootSetup({ uid: 0, name: 'root', home: '/root' });
  for (const unit of [spec.station, spec.hub]) {
    assert.match(unit, /^Restart=always$/m);
    assert.match(unit, /^StartLimitIntervalSec=0$/m);
    assert.match(unit, /^WantedBy=multi-user\.target$/m);
  }
});
