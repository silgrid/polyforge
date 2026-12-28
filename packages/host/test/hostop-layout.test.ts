// carries: packages/host/src/hostop/layout.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { currentPath, hostConfigPath, readCurrentRelease, readHostConfig, readSupervisor, supervisorPath } from '../src/hostop/layout.ts';

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hostop-layout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('current names the release it points to; none, or a link elsewhere, is no release', t => {
  const install = directory(t);
  assert.equal(readCurrentRelease(install), undefined);
  symlinkSync('releases/0.3.0-rc.5', currentPath(install));
  assert.equal(readCurrentRelease(install), '0.3.0-rc.5');
  rmSync(currentPath(install));
  symlinkSync('/opt/other/0.3.0-rc.5', currentPath(install));
  assert.equal(readCurrentRelease(install), undefined);
});

test('host.json reads as recorded, bad values included; absent or broken it is no configuration', t => {
  const hostDir = directory(t);
  assert.equal(readHostConfig(hostDir), undefined);
  for (const text of ['not json', 'null']) {
    writeFileSync(hostConfigPath(hostDir), text);
    assert.equal(readHostConfig(hostDir), undefined);
  }
  writeFileSync(hostConfigPath(hostDir), '{"port":"30999","tailscaleEnabled":false}');
  assert.deepEqual(readHostConfig(hostDir), { port: '30999', tailscaleEnabled: false });
});

test('supervisor.json reads whole or not at all', t => {
  const hostDir = directory(t);
  assert.equal(readSupervisor(hostDir), undefined);
  const startedAt = '2026-12-11T09:30:00Z';
  const record = { v: 1, pid: 41, pidStart: '4100', bootId: 'boot', startedAt, version: '0.3.0-rc.5',
    services: { station: { pid: 42, pidStart: '4200', startedAt } } };
  const write = (value: object) => writeFileSync(supervisorPath(hostDir), JSON.stringify(value));
  write(record);
  assert.deepEqual(readSupervisor(hostDir), record);
  for (const lacking of [{ pid: undefined }, { bootId: undefined }, { version: undefined }, { services: { station: { pid: 42 } } }]) {
    write({ ...record, ...lacking });
    assert.equal(readSupervisor(hostDir), undefined);
  }
});
