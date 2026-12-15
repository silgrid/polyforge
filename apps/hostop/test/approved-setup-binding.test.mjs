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

test('an install names an AIHub port apart from the page and preview ports; no port number is reserved', () => {
  const base = ['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--port', '30141'];
  assert.deepEqual(parseCli([...base, '--aihub-port', '8455']),
    { kind: 'install', id: 'test', to: '0.3.0-rc.5', client: 'fixture', remote: false, resume: false, port: 30141, aihubPort: 8455 });
  // 8419 and 8420 stopped being reserved: either may be the page port once the AIHub port differs.
  assert.equal(parseCli([...base, '--aihub-port', '8420']).aihubPort, 8420);
  assert.equal(parseCli(['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--port', '8419', '--aihub-port', '8455']).port, 8419);
  for (const bad of [['--aihub-port', '30141'], ['--aihub-port', '30142'], ['--aihub-port', '84x0'],
    ['--aihub-port', '1023'], ['--aihub-port', '65535'], ['--port', '8420', '--aihub-port', '8420'],
    ['--port', '30141', '--aihub-port', '30142'], ['--port', '30141', '--aihub-port']]) {
    assert.throws(() => parseCli([...base, ...bad]), /hostop-invalid-arguments/, bad.join(' '));
  }
  // Only an install names ports.
  assert.throws(() => parseCli(['upgrade', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--aihub-port', '8455']),
    /hostop-invalid-arguments/);
});

test('an install names the node by a DNS label and hands the auth key over as a file path', () => {
  const base = ['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--remote'];
  const key = 'file:/var/lib/polyforge/station/host/tailscale-auth.key';
  assert.deepEqual(parseCli([...base, '--hostname', 'build01', '--auth-key', key]),
    { kind: 'install', id: 'test', to: '0.3.0-rc.5', client: 'fixture', remote: true, resume: false, hostname: 'build01', authKey: key });
  // The node name may be absent: tailscale then takes the OS host name.
  assert.equal(parseCli(base).hostname, undefined);
  for (const bad of [['--hostname', 'Build01'], ['--hostname', '-lead'], ['--hostname', 'trail-'], ['--hostname', 'a'.repeat(64)],
    ['--hostname', 'two parts'], ['--auth-key', 'tskey-123'], ['--auth-key', 'file:relative.key'], ['--auth-key', 'file:']]) {
    assert.throws(() => parseCli([...base, ...bad]), /hostop-invalid-arguments/, bad.join(' '));
  }
  // Only an install names the node or an auth key.
  for (const kind of ['upgrade', 'rollback']) {
    assert.throws(() => parseCli([kind, '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--hostname', 'build01']),
      /hostop-invalid-arguments/);
  }
});

test('both units read the station environment from a file and sudoers grants one unit per command', () => {
  const spec = renderRootSetup({ uid: 1000, name: 'installer', home: '/home/installer' });
  assert.match(spec.station, /^EnvironmentFile=\/home\/installer\/\.local\/state\/polyforge\/station\/host\/station\.env$/m);
  assert.match(spec.station, /^ExecStart=\/home\/installer\/\.local\/lib\/polyforge\/current\/runtime\/bin\/node \/home\/installer\/\.local\/lib\/polyforge\/current\/station\/station\.mjs$/m);
  const grants = spec.sudoers.replace(/^installer ALL=\(root\) NOPASSWD: /, '').trim().split(', ');
  assert.equal(grants.length, 12);
  for (const grant of grants) assert.match(grant, /^\/usr\/bin\/systemctl (?:start|stop|restart|is-active) polyforge-(?:aihub|station|tailscale)\.service$/);
});

test('the hub unit takes its listen address from an environment file and names no port', () => {
  const spec = renderRootSetup({ uid: 1000, name: 'installer', home: '/home/installer' });
  assert.match(spec.hub, /^EnvironmentFile=\/home\/installer\/\.local\/state\/polyforge\/station\/host\/aihub\.env$/m);
  assert.match(spec.hub, /^ExecStart=\/home\/installer\/\.local\/lib\/polyforge\/current\/bin\/pf aihub --data-dir \/home\/installer\/\.local\/state\/polyforge\/station\/aihub\/data --listen \$\{PF_AIHUB_LISTEN\}$/m);
  assert.doesNotMatch(spec.hub, /:\\d+/);
});

test('the tailscale unit runs the release node outside the hold file and the station only orders after it', () => {
  const spec = renderRootSetup({ uid: 1000, name: 'installer', home: '/home/installer' });
  const state = '/home/installer/.local/state/polyforge/station';
  assert.match(spec.tailscale, /^Description=Polyforge embedded Tailscale node$/m);
  assert.match(spec.tailscale, new RegExp(`^ExecStart=/home/installer/\.local/lib/polyforge/current/tailscale/tailscaled --tun=userspace-networking --statedir=${state}/tailscale --socket=${state}/tailscale/tailscaled\.sock --port=0 --no-logs-no-support$`, 'm'));
  // The node is the remote way in: it keeps running while the hold file exists.
  assert.doesNotMatch(spec.tailscale, /ConditionPathExists/);
  assert.match(spec.tailscale, /^Restart=always$/m);
  assert.match(spec.station, /^After=network-online\.target polyforge-aihub\.service polyforge-tailscale\.service$/m);
  assert.match(spec.station, /^Wants=network-online\.target polyforge-aihub\.service$/m);
  assert.doesNotMatch(spec.station, /Wants=.*tailscale/);
});

test('systemd restarts both services whenever their process exits', () => {
  const spec = renderRootSetup({ uid: 0, name: 'root', home: '/root' });
  for (const unit of [spec.station, spec.hub]) {
    assert.match(unit, /^Restart=always$/m);
    assert.match(unit, /^StartLimitIntervalSec=0$/m);
    assert.match(unit, /^WantedBy=multi-user\.target$/m);
  }
});
