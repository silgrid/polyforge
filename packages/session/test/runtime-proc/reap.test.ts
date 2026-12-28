// The sweep needs no recorded pid. Every process is this test's own, every marker unique to the run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { scanEnvMarker } from '../../src/runtime/proc/cleanup.ts';
import { reapOrphans } from '../../src/runtime/proc/reap.ts';
import { procStat } from '../../src/runtime/proc/procinfo_linux.ts';
import { alive, groupMembers, marked, owning, readPid, runMarker, until } from './helpers.ts';

const quiet = { log: () => {} };

// Two daemons on one host can both hold a step process for the same work item, which moved from one to the other.
test('TestEnvMarkerSweepRequiresBothMarkers', { timeout: 30_000 }, () => owning(async (o) => {
  const wi = runMarker('wi_two_daemons');
  const daemonA = runMarker('daemon-a'), daemonB = runMarker('daemon-b');
  o.marker(wi, daemonA);
  o.marker(wi, daemonB);
  const a = o.start('sleep', ['300'], { env: marked(wi, daemonA) }).pid!;
  const b = o.start('sleep', ['300'], { env: marked(wi, daemonB) }).pid!;
  assert.ok(await until(async () => (await scanEnvMarker(wi, daemonB)).length === 1));
  await reapOrphans({ wi, capsuleDir: await o.tempDir('cap'), daemonID: daemonA, ...quiet });
  assert.ok(await until(async () => !await alive(a)), "daemon A's own marked process must be swept");
  assert.ok(await alive(b), "daemon A's sweep killed daemon B's process for the same WI id");
  assert.deepEqual(await scanEnvMarker(wi, daemonA), []);
  assert.deepEqual(await scanEnvMarker(wi, daemonB), [b]);
}));

// The step starts an escapee in a session of its own, then the station is kill -9'd. Both orphans are quiet (stdio
// ignored: no SIGPIPE ends them), so only the marker scan finds them.
const stationJS = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const step = spawn(process.execPath, ['-e', process.env.STEP_JS], {
  detached: true, stdio: 'ignore',
  env: { PATH: process.env.PATH, PF_WI_ID: process.env.WI, PF_DAEMON_ID: process.env.DAEMON, ESC_PID: process.env.ESC_PID },
});
writeFileSync(process.env.STEP_PID, String(step.pid));
setInterval(() => {}, 1000);
`;
const stepJS = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
spawn('sleep', ['300'], { stdio: 'ignore' }); // a member of the step's own group
const esc = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' }); // setsid: leaves the group
writeFileSync(process.env.ESC_PID, String(esc.pid));
setInterval(() => {}, 1000);
`;

test('after station SIGKILL the marker sweep collects the setsid step tree and the escapee', { timeout: 60_000 }, () => owning(async (o) => {
  const wi = runMarker('wi_g3');
  const daemonID = runMarker('daemon-g3');
  o.marker(wi, daemonID);
  const dir = await o.tempDir('g3');
  const capsuleDir = join(dir, 'capsule');
  const stepPidFile = join(dir, 'step.pid'), escPidFile = join(dir, 'esc.pid');
  const station = o.start(process.execPath, ['-e', stationJS], {
    env: { PATH: process.env.PATH, WI: wi, DAEMON: daemonID, STEP_JS: stepJS, STEP_PID: stepPidFile, ESC_PID: escPidFile },
  });
  const stepPid = await readPid(stepPidFile);
  const escPid = await readPid(escPidFile);
  assert.ok(await until(async () => (await groupMembers(stepPid)).length >= 2), 'the step never grew its group member');
  const stepGroup = await groupMembers(stepPid);
  const escStat = await procStat(escPid);
  assert.ok(escStat && escStat.pgrp === escPid && !stepGroup.includes(escPid), 'the escapee did not leave the group');

  const gone = new Promise((r) => station.once('exit', r));
  process.kill(station.pid!, 'SIGKILL');
  await gone;
  for (const p of [...stepGroup, escPid]) assert.ok(await alive(p), `orphan ${p} died with the station`);

  await reapOrphans({ wi, capsuleDir, daemonID, ...quiet });
  for (const p of [...stepGroup, escPid]) assert.ok(await until(async () => !await alive(p)), `orphan ${p} survived the reap`);
  assert.deepEqual(await scanEnvMarker(wi, daemonID), []);
}));
