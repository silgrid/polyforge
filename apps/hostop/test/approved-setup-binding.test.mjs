import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCli } from '../cli.ts';
import { accountPaths } from '../linux.ts';

test('install argv works for either install account', () => {
  const install = ['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture'];
  assert.deepEqual(parseCli(install), { kind: 'install', id: 'test', to: '0.3.0-rc.5', client: 'fixture', resume: false });
  assert.equal(accountPaths({ uid: 0, name: 'root', home: '/root' }).install, '/opt/polyforge');
  assert.equal(accountPaths({ uid: 1000, name: 'installer', home: '/home/installer' }).install, '/home/installer/.local/lib/polyforge');
  // A Mac's account name; nothing a shell would read as more than a name.
  assert.equal(accountPaths({ uid: 501, name: 'John.Doe', home: '/Users/John.Doe' }).install, '/Users/John.Doe/.local/lib/polyforge');
  for (const name of ['a b', 'a$b', '-a', '']) assert.throws(() => accountPaths({ uid: 501, name, home: '/Users/a' }), /hostop-account-invalid/);
});

test('an install names an AIHub port apart from the page and preview ports; no port number is reserved', () => {
  const base = ['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--port', '30141'];
  assert.deepEqual(parseCli([...base, '--aihub-port', '8455']),
    { kind: 'install', id: 'test', to: '0.3.0-rc.5', client: 'fixture', resume: false, port: 30141, aihubPort: 8455 });
  assert.equal(parseCli([...base, '--aihub-port', '8420']).aihubPort, 8420);
  assert.equal(parseCli(['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--port', '8419', '--aihub-port', '8455']).port, 8419);
  for (const bad of [['--aihub-port', '30141'], ['--aihub-port', '30142'], ['--aihub-port', '84x0'],
    ['--aihub-port', '1023'], ['--aihub-port', '65535'], ['--port', '8420', '--aihub-port', '8420'],
    ['--port', '30141', '--aihub-port', '30142'], ['--port', '30141', '--aihub-port']]) {
    assert.throws(() => parseCli([...base, ...bad]), /hostop-invalid-arguments/, bad.join(' '));
  }
  assert.throws(() => parseCli(['upgrade', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--aihub-port', '8455']),
    /hostop-invalid-arguments/);
});

test('an install takes no node name and no auth key', () => {
  const base = ['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--address', '192.0.2.10:8443'];
  for (const bad of [['--hostname', 'build01'], ['--auth-key', 'file:/var/lib/polyforge/station/host/tailscale-auth.key'], ['--remote']]) {
    assert.throws(() => parseCli([...base, ...bad]), /hostop-invalid-arguments/, bad.join(' '));
  }
});

test('an install accepts an external address, and no other kind takes one', () => {
  assert.deepEqual(parseCli(['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--address', '192.0.2.10:8443']),
    { kind: 'install', id: 'test', to: '0.3.0-rc.5', client: 'fixture', resume: false, address: '192.0.2.10:8443' });
  assert.deepEqual(parseCli(['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--address', 'box.example.com']),
    { kind: 'install', id: 'test', to: '0.3.0-rc.5', client: 'fixture', resume: false, address: 'box.example.com' });
  assert.deepEqual(parseCli(['readdress', '--op', 'test', '--client', 'fixture', '--address', 'box.example.com', '--rotate-cert']),
    { kind: 'readdress', id: 'test', client: 'fixture', address: 'box.example.com', rotateCert: true, resume: false });
  for (const bad of [
    ['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--address', '[2001:db8::1]:8443'],
    ['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--address', 'bad host'],
    ['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--address', '192.0.2.256:999999'],
    ['readdress', '--op', 'test', '--client', 'fixture'],
    ['readdress', '--op', 'test', '--client', 'fixture', '--address', 'bad host'],
    ['readdress', '--op', 'test', '--client', 'fixture', '--address', 'box.example.com', '--to', '0.3.0-rc.5'],
    ['upgrade', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture', '--address', 'box.example.com'],
  ]) {
    assert.throws(() => parseCli(bad), /hostop-invalid-arguments/, bad.join(' '));
  }
});

test('the supervisor CLI takes a state path, and root setup no longer exists', () => {
  assert.deepEqual(parseCli(['supervise', '--state', '/var/lib/polyforge/station']),
    { kind: 'supervise', state: '/var/lib/polyforge/station' });
  assert.deepEqual(parseCli(['status']), { kind: 'status' });
  assert.deepEqual(parseCli(['start-host']), { kind: 'start-host' });
  for (const bad of [['supervise'], ['supervise', '--state', 'relative'], ['supervise', '--state', '/a', '--state', '/b'],
    ['status', '--state', '/a'], ['start-host', '--json'], ['root-setup', '--account', 'installer'],
    ['uninstall', '--op', 'op', '--from', '0.3.0-rc.5', '--client', 'fixture', '--account', 'installer']]) {
    assert.throws(() => parseCli(bad), /hostop-invalid-arguments/, bad.join(' '));
  }
});
