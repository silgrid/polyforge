import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { adminUninstallScript } from '../admin-uninstall.ts';

test('the root uninstall program is one fixed text that takes only apply', () => {
  assert.match(adminUninstallScript, /^#!\/bin\/sh\n/);
  assert.doesNotMatch(adminUninstallScript, /\/home\/|\/root|polyforge\/station/);
});

test('it removes the sudoers grant and all three units, and a second run is a no-op', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hostop-admin-uninstall-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const units = join(dir, 'units'), sudoers = join(dir, 'sudoers'), calls = join(dir, 'calls');
  mkdirSync(units);
  writeFileSync(sudoers, 'grant\n');
  for (const unit of ['polyforge-station.service', 'polyforge-aihub.service', 'polyforge-tailscale.service']) writeFileSync(join(units, unit), 'unit\n');
  const systemctl = join(dir, 'systemctl');
  writeFileSync(systemctl, `#!/bin/sh\necho "$*" >> ${calls}\n`);
  chmodSync(systemctl, 0o755);
  const script = join(dir, 'uninstall');
  writeFileSync(script, adminUninstallScript.replaceAll('/usr/bin/systemctl', systemctl)
    .replaceAll('/etc/systemd/system', units).replaceAll('/etc/sudoers.d/polyforge', sudoers));
  chmodSync(script, 0o700);
  const run = (...args) => spawnSync(script, args, { encoding: 'utf8' });
  assert.equal(run().status, 2);
  assert.equal(run('apply', 'extra').status, 2);
  assert.equal(existsSync(sudoers), true);
  assert.equal(run('apply').status, 0);
  assert.equal(existsSync(sudoers), false);
  assert.equal(existsSync(join(units, 'polyforge-station.service')), false);
  assert.equal(existsSync(join(units, 'polyforge-aihub.service')), false);
  assert.equal(existsSync(join(units, 'polyforge-tailscale.service')), false);
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), ['stop polyforge-station.service', 'disable polyforge-station.service',
    'stop polyforge-aihub.service', 'disable polyforge-aihub.service',
    'stop polyforge-tailscale.service', 'disable polyforge-tailscale.service', 'daemon-reload']);
  assert.equal(run('apply').status, 0);
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n').slice(7), ['daemon-reload']);
});

test('a failed systemctl stops the program so a rerun can finish', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hostop-admin-uninstall-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const units = join(dir, 'units');
  mkdirSync(units);
  writeFileSync(join(units, 'polyforge-station.service'), 'unit\n');
  const systemctl = join(dir, 'systemctl');
  writeFileSync(systemctl, '#!/bin/sh\n[ "$1" != disable ]\n');
  chmodSync(systemctl, 0o755);
  const script = join(dir, 'uninstall');
  writeFileSync(script, adminUninstallScript.replaceAll('/usr/bin/systemctl', systemctl)
    .replaceAll('/etc/systemd/system', units).replaceAll('/etc/sudoers.d/polyforge', join(dir, 'sudoers')));
  chmodSync(script, 0o700);
  assert.notEqual(spawnSync(script, ['apply']).status, 0);
  assert.equal(existsSync(join(units, 'polyforge-station.service')), true);
});
