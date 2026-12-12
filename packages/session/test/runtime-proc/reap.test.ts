// Crash-orphan reaping (polyforge#286 dev.29 D1b). Go: internal/polyforge/runtime/reap_test.go (no handle, agent pid
// 0, the step pid only in the capsule spawn journal), plus gate G3: a kill -9'd station's setsid step tree and the
// escapee that left its group are both collected. Every process is this test's own, every marker unique to the run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanupPollMs, processStartStamp, scanEnvMarker, seams } from '../../src/runtime/proc/cleanup.ts';
import { reapOrphans } from '../../src/runtime/proc/reap.ts';
import { procStat } from '../../src/runtime/proc/procinfo_linux.ts';
import { alive, groupMembers, marked, owning, readPid, runMarker, startTree, until } from './helpers.ts';

async function writeJournal(capsuleDir: string, lines: object[]): Promise<void> {
  const dir = join(capsuleDir, 'runtime-state');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'spawn-journal.jsonl'), lines.map((l) => JSON.stringify(l) + '\n').join(''));
}

const quiet = { log: () => {}, clearIndexLocks: null };

test('TestReapOrphansKillsJournaledTreeWithPidZero', { timeout: 30_000 }, () => owning(async (o) => {
  const wi = runMarker('wi_reap1');
  o.marker(wi);
  const { pid, startedAt } = await startTree(o, wi);
  const capsuleDir = await o.tempDir('cap');
  await writeJournal(capsuleDir, [{ pid, started_at: startedAt, spawn_n: 1 }]);
  // the post-crash shape: no handle, no pid on the job — only the journal names it
  await reapOrphans({ wi, capsuleDir, daemonID: 'not-the-tree-daemon', ...quiet });
  assert.ok(await until(async () => !await alive(pid)), `pid ${pid} survived`);
  assert.deepEqual(await groupMembers(pid), []);
}));

test('TestReapOrphansEnvMarkerSweepWithoutJournal', { timeout: 30_000 }, () => owning(async (o) => {
  const wi = runMarker('wi_reap2');
  o.marker(wi);
  const { pid } = await startTree(o, wi);
  // escapee-shaped: not the journaled pid, no journal at all
  await reapOrphans({ wi, capsuleDir: await o.tempDir('cap'), daemonID: '', ...quiet });
  assert.ok(await until(async () => !await alive(pid)), `pid ${pid} survived`);
}));

test('TestReapOrphansSkipsReusedPid', { timeout: 30_000 }, () => owning(async (o) => {
  // an unrelated live process (no PF_WI_ID) whose pid the journal names with a start stamp from long before it
  // was born
  const pid = o.start('sleep', ['300']).pid!;
  const capsuleDir = await o.tempDir('cap');
  const lines: string[] = [];
  await writeJournal(capsuleDir, [{ pid, started_at: '2001-01-01T00:00:00Z', spawn_n: 1 }]);
  await reapOrphans({ wi: runMarker('wi_reap3'), capsuleDir, daemonID: '', ...quiet, log: (l) => lines.push(l) });
  await sleep(100);
  assert.ok(await alive(pid), 'an unrelated process was killed through a stale journal pid');
  assert.ok(lines.some((l) => l.includes(`journal pid ${pid} no longer matches`)), lines.join('\n'));
  // and without a stamp, an unmarked live pid is not ours either
  await writeJournal(capsuleDir, [{ pid, started_at: '', spawn_n: 1 }]);
  await reapOrphans({ wi: runMarker('wi_reap3'), capsuleDir, daemonID: '', ...quiet });
  await sleep(100);
  assert.ok(await alive(pid), 'an unmarked process was killed through a stamp-less journal pid');
}));

// Two daemons on one host can both hold a step process for the SAME WI id (the WI moved from one to the other).
// A sweep by daemon A must leave daemon B's process alone: the scan needs BOTH markers.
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
  assert.deepEqual((await scanEnvMarker(wi, daemonB)).map((id) => id.pid), [b]);
}));

// A WI whose journal names many long-dead step pids costs one liveness walk plus the one env-marker/cwd sweep —
// not a full cleanup per pid — while a journaled pid that is still alive is torn down as before.
test('TestReapOrphansWalksTheProcessListOncePerWI', { timeout: 30_000 }, () => owning(async (o) => {
  const wi = runMarker('wi_reap_walks');
  o.marker(wi);
  const capsuleDir = await o.tempDir('cap');
  const lines: object[] = [];
  for (let i = 0; i < 12; i++) {
    const c = spawn('true', [], { stdio: 'ignore' });
    await new Promise((r) => c.once('exit', r));
    lines.push({ pid: c.pid, started_at: '', spawn_n: i + 1 });
  }
  const { pid: livePID, startedAt } = await startTree(o, wi);
  lines.push({ pid: livePID, started_at: startedAt, spawn_n: 13 });
  await writeJournal(capsuleDir, lines);
  const orig = seams.procListAll;
  const origEmpty = seams.groupEmpty;
  let walks = 0, polls = 0;
  seams.procListAll = () => { walks++; return orig(); };
  seams.groupEmpty = (pgid) => { polls++; return origEmpty(pgid); };
  try {
    await reapOrphans({ wi, capsuleDir, daemonID: '', ...quiet });
  } finally {
    seams.procListAll = orig;
    seams.groupEmpty = origEmpty;
  }
  assert.ok(await until(async () => !await alive(livePID)));
  // 1 liveness walk + the live tree's own cleanup (L1 snapshot) + the WI sweep (L4, its re-scan, L5) — bounded
  // independently of the dead pids; the L2 group-empty polls (one walk each) follow how fast the killed tree goes
  assert.ok(polls >= 1, 'the live tree\'s group was never proven empty');
  assert.ok(walks - polls <= 6, `reap walked the process list ${walks - polls} times beside ${polls} group polls for 13 journal pids (12 dead)`);
}));

test('TestCleanupPollIsCoarse', { timeout: 10_000 }, () => {
  assert.ok(cleanupPollMs >= 100, `cleanupPollMs = ${cleanupPollMs}, want at least 100`);
});

// G3: a fake station spawns a step in its own session (setsid, as the TS station does), the step starts an
// escapee in yet another session (it leaves the step's group), the station writes the spawn journal and is
// kill -9'd. Both orphans are quiet (stdio ignored: no SIGPIPE ends them, A1 S5). The journal path collects the
// step's group; only the marker scan can find the escapee.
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

test('G3: kill -9 the station, the reap collects the setsid step tree and the escapee', { timeout: 60_000 }, () => owning(async (o) => {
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
  await writeJournal(capsuleDir, [{ pid: stepPid, started_at: await processStartStamp(stepPid), spawn_n: 1 }]);

  const gone = new Promise((r) => station.once('exit', r));
  process.kill(station.pid!, 'SIGKILL');
  await gone;
  for (const p of [...stepGroup, escPid]) assert.ok(await alive(p), `orphan ${p} died with the station`);

  const lines: string[] = [];
  await reapOrphans({ wi, capsuleDir, daemonID, clearIndexLocks: async () => ['/x/index.lock'], log: (l) => lines.push(l) });
  for (const p of [...stepGroup, escPid]) assert.ok(await until(async () => !await alive(p)), `orphan ${p} survived the reap`);
  assert.deepEqual(await scanEnvMarker(wi, daemonID), []);
  // a complete reap clears the locks the dead processes left
  assert.deepEqual(lines, [`runtime: ${wi}: removed index lock /x/index.lock left by a dead process`]);
}));
