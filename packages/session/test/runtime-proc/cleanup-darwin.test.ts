// carries: packages/session/src/runtime/proc/procinfo_darwin.ts packages/session/src/runtime/proc/cleanup.ts
// The sweep on a Mac, against real processes: ps is a stand-in that prints them as macOS does (helpers.ts onMac).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { cleanup, killGroup } from '../../src/runtime/proc/cleanup.ts';
import { darwinProcesses, darwinPs, noteStepProcesses } from '../../src/runtime/proc/procinfo_darwin.ts';
import { reapOrphans } from '../../src/runtime/proc/reap.ts';
import { alive, groupMembers, marked, onMac, owning, readPid, runMarker, until } from './helpers.ts';

const linux = { skip: process.platform !== 'linux', timeout: 30_000 };

/** A harness that starts one command in its own group, one in a new group, and one whose shell exits at once. */
const harnessJS = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const plain = spawn('/bin/sleep', ['300'], { stdio: 'ignore' });
const group = spawn('/bin/sh', ['-c', '/bin/sleep 300 & wait'], { stdio: 'ignore', detached: true });
const shell = spawn('/bin/sh', ['-c', '"$NODE" -e "setInterval(() => {}, 1000)" & echo $! > "$ORPHAN"'], { stdio: 'ignore', detached: true });
shell.on('exit', () => { writeFileSync(process.env.PLAIN, String(plain.pid)); writeFileSync(process.env.GROUP, String(group.pid)); });
setInterval(() => {}, 1000);
`;

for (const detached of [true, false]) {
  test(`a closed step leaves no command behind, its harness ${detached ? 'leading a group' : 'in the group of the station'}`, linux, t => owning(async o => {
    onMac(t);
    const wiID = runMarker('mac'), daemonID = runMarker('station'), stepToken = runMarker('step');
    o.marker(wiID, daemonID);
    const dir = await o.tempDir('mac');
    const files = { PLAIN: join(dir, 'plain'), GROUP: join(dir, 'group'), ORPHAN: join(dir, 'orphan') };
    const harness = spawn(process.execPath, ['-e', harnessJS], { detached, stdio: 'ignore',
      env: marked(wiID, daemonID, { ...files, NODE: process.execPath, PF_STEP_TOKEN: stepToken }) });
    t.after(() => harness.kill('SIGKILL'));
    const strangers = [o.start('/bin/sleep', ['300']).pid!,
      o.start(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: marked(wiID, daemonID, { PF_STEP_TOKEN: 'next' }) }).pid!];
    const [plain, group, orphan] = [await readPid(files.PLAIN), await readPid(files.GROUP), await readPid(files.ORPHAN)];
    t.after(() => { for (const pid of [plain, -group, orphan]) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } });
    assert.ok(await until(async () => (await groupMembers(group)).length === 2, 20_000));

    noteStepProcesses({ PF_STEP_TOKEN: stepToken }, harness.pid);
    harness.kill('SIGKILL');
    assert.ok(await until(async () => !await alive(harness.pid!), 20_000));
    assert.equal(await alive(plain), true);
    const { report, err } = await cleanup({ wiID, daemonID, stepToken }, 5_000);
    assert.equal(err, null, JSON.stringify(report));
    assert.deepEqual(await Promise.all([plain, group, orphan].map(alive)), [false, false, false]);
    assert.deepEqual(await groupMembers(group), []);
    assert.deepEqual(await Promise.all(strangers.map(alive)), [true, true]);
  }));
}

test('a step\'s commands are ended even when ps shows no environment at all', linux, t => owning(async o => {
  onMac(t);
  const read = darwinPs.read;
  t.mock.method(darwinPs, 'read', async (args: string[]) => {
    if (args.includes('-E')) throw new Error('ps failed: fixture');
    return read(args);
  });
  const { pid } = o.start('/bin/sh', ['-c', '/bin/sleep 300 & wait']);
  assert.ok(await until(async () => (await groupMembers(pid!)).length === 2, 20_000));
  noteStepProcesses({ PF_STEP_TOKEN: 'unseen' }, pid);
  assert.equal((await cleanup({ wiID: 'wi', daemonID: 'station', stepToken: 'unseen' }, 5_000)).err, null);
  assert.deepEqual(await groupMembers(pid!), []);
}));

test('after a station crash a Mac ends what still names the work item, with what it started', linux, t => owning(async o => {
  onMac(t);
  const wi = runMarker('crash'), daemonID = runMarker('station');
  o.marker(wi, daemonID);
  const dir = await o.tempDir('crash');
  const file = join(dir, 'child');
  const left = o.start(process.execPath, ['-e', `const c = require('node:child_process').spawn('/bin/sleep', ['300'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(process.env.CHILD, String(c.pid)); setInterval(() => {}, 1000);`], { env: marked(wi, daemonID, { CHILD: file }) }).pid!;
  const other = o.start(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: marked(wi, 'another-station') }).pid!;
  const child = await readPid(file);
  await reapOrphans({ wi, daemonID, capsuleDir: '', clearIndexLocks: null });
  assert.deepEqual(await Promise.all([left, child, other].map(alive)), [false, false, true]);
}));

test('a group that is gone is known to be gone', linux, t => owning(async o => {
  onMac(t);
  const { pid } = o.start('/bin/sleep', ['300']);
  await killGroup(pid!, 5_000);
  assert.equal(await alive(pid!), false);
}));

test('the process list of a Mac: ids, group and state of each live process', async t => {
  const read = t.mock.method(darwinPs, 'read', async () => [
    '    1     0     1 Ss  ', '  501     1   501 Ss  ', ' 9120   501  9120 S+  ', ' 9121  9120  9120 Z   ', '99817  9120 99817 R   ', '',
  ].join('\n'));
  assert.deepEqual(await darwinProcesses(), [
    { pid: 501, ppid: 1, pgrp: 501, state: 'S' }, { pid: 9120, ppid: 501, pgrp: 9120, state: 'S' },
    { pid: 99817, ppid: 9120, pgrp: 99817, state: 'R' },
  ]);
  assert.deepEqual(read.mock.calls[0].arguments, [['-Ax', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'stat=']]);
});
