// Layered cleanup regressions (polyforge#286 dev.29 D1b). Go: internal/polyforge/runtime/cleanup_test.go and
// identity_stamp_delay_test.go, against REAL child processes: a parent that forks a grandchild, the
// (pid, starttime) PID-reuse guard, the env-marker sweep and the warn-only cwd scan. Every process is this test's
// own (helpers.ts Owned), every marker unique to the run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  cleanup, groupProvableOurs, killGroup, procIdentOf, processStartStamp, rootIdentityHolds, scanEnvMarker,
  signalIdent, type CleanupReport,
} from '../../src/runtime/proc/cleanup.ts';
import { alive, groupMembers, marked, nowStamp, owning, readPid, runMarker, startTree, until } from './helpers.ts';

const emptyReport = (): CleanupReport => ({ layers: [], warnings: [], killed: [], survivors: [] });

test('TestCleanupFullTreeWithoutCgroup', { timeout: 30_000 }, () => owning(async (o) => {
  const wi = runMarker('wi_c1');
  o.marker(wi);
  const { pid, startedAt } = await startTree(o, wi);
  const { report, err } = await cleanup({ pid, pgid: pid, startedAt, wiID: wi }, 5_000);
  assert.equal(err, null, JSON.stringify(report));
  assert.ok(await until(async () => !await alive(pid)), `pid ${pid} survived`);
  assert.deepEqual(await groupMembers(pid), []);
  for (const layer of ['l1-ppid-snapshot', 'l2-pgid', 'l3-identity', 'l4-env-marker', 'l5-cwd-scan']) {
    assert.ok(report.layers.includes(layer), `layer ${layer} not applied: ${report.layers}`);
  }
  assert.deepEqual(report.survivors, []);
}));

test('TestCleanupPidReuseGuard', { timeout: 30_000 }, () => owning(async (o) => {
  // signalIdent refuses to touch a pid whose CURRENT occupant no longer matches the snapshot's starttime
  const pid = o.start('sleep', ['300']).pid!;
  const id = await procIdentOf(pid);
  assert.ok(id, 'no ident for the fresh sleeper');
  const rep = emptyReport();
  // a snapshot from "before" this process existed: mismatched starttime
  await signalIdent({ pid, start: id.start - 12345 }, 'SIGKILL', rep);
  await sleep(100);
  assert.ok(await alive(pid), 'a mismatched identity was signaled');
  assert.deepEqual(rep.killed, []);
  // matching identity: killed
  await signalIdent(id, 'SIGKILL', rep);
  assert.ok(await until(async () => !await alive(pid)));
  assert.deepEqual(rep.killed, [pid]);
}));

test('TestCleanupReusedRootPidIsNotKilled', { timeout: 30_000 }, () => owning(async (o) => {
  // the recorded pid is occupied by a process whose creation time does not match: the root/group signals are
  // skipped and the process survives
  const pid = o.start('sleep', ['300']).pid!;
  const stale = new Date(Date.now() - 3_600_000).toISOString();
  const { report, err } = await cleanup({ pid, pgid: pid, startedAt: stale }, 3_000);
  assert.equal(err, null);
  await sleep(100);
  assert.ok(await alive(pid), 'the reused root pid was killed');
  assert.ok(report.warnings.some((w) => w.includes('reuse')), `no reuse warning: ${report.warnings}`);
  assert.equal(report.layers.includes('l2-pgid'), false);
}));

test('TestCleanupLayer4EnvMarkerSweep', { timeout: 30_000 }, () => owning(async (o) => {
  const wi = runMarker('wi_c5_marker');
  o.marker(wi);
  const pid = o.start('sleep', ['300'], { env: marked(wi) }).pid!;
  assert.ok(await until(async () => (await scanEnvMarker(wi, '')).length === 1));
  // the escapee sits OUTSIDE any target tree: only the env marker finds it
  const { report, err } = await cleanup({ wiID: wi }, 5_000);
  assert.equal(err, null, JSON.stringify(report));
  assert.ok(report.layers.includes('l4-env-marker'), `${report.layers}`);
  assert.ok(await until(async () => !await alive(pid)), `pid ${pid} survived`);
}));

test('closing a dispatch leaves another dispatch of the same ticket running', () => owning(async o => {
  const wiID = runMarker('ticket');
  const daemonID = runMarker('station');
  const start = (token: string) => o.start('sleep', ['300'], { env: marked(wiID, daemonID, { PF_STEP_TOKEN: token }) }).pid!;
  const current = start('current');
  const next = start('next');
  assert.ok(await until(async () => (await scanEnvMarker(wiID, daemonID)).length === 2));
  const { err } = await cleanup({ wiID, daemonID, stepToken: 'current' }, 2_000);
  assert.equal(err, null);
  assert.equal(await alive(current), false);
  assert.equal(await alive(next), true);
}));

test('TestCleanupLayer5CwdScanWarnsOnly', { timeout: 30_000 }, () => owning(async (o) => {
  const capDir = await o.tempDir('cap');
  const pid = o.start('sleep', ['300'], { cwd: capDir }).pid!; // cwd inside the capsule; no marker, own group
  const { err, report } = await cleanup({ wiID: runMarker('wi_nobody'), capsuleDir: capDir }, 3_000);
  assert.equal(err, null);
  await sleep(100);
  assert.ok(await alive(pid), 'layer 5 must never kill');
  assert.ok(report.warnings.some((w) => w.includes('cwd inside the capsule') && w.includes(`pid ${pid} `)),
    `no cwd warning: ${report.warnings}`);
}));

// polyforge#200: a marked process's TERM handler leaves a marked child behind, born only AFTER the first scan.
// The sweep must collect it with one bounded re-sweep and report nothing incomplete. The fixtures are node
// processes that start no transient children: Go's version (cleanup_test.go:220) runs `sleep` loops whose
// marked sleeps, orphaned when late.sh dies, race the re-sweep's scan (GATE-3C A) — nothing here can.
const parentJS = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
process.on('SIGTERM', () => {
  const late = spawn(process.execPath, ['-e', process.env.LATE_JS], { stdio: 'ignore' });
  writeFileSync(process.env.LATE_PID, String(late.pid));
});
setInterval(() => {}, 1000);
writeFileSync(process.env.READY, String(process.pid));
`;
const lateJS = `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`;

test('TestCleanupLayer4ReapsTermSpawnedDescendants', { timeout: 30_000 }, () => owning(async (o) => {
  const wi = runMarker('wi_pf200_l4_late');
  o.marker(wi);
  const dir = await o.tempDir('late');
  const ready = join(dir, 'ready'), latePidFile = join(dir, 'late.pid');
  const parent = o.start(process.execPath, ['-e', parentJS], {
    env: marked(wi, '', { LATE_JS: lateJS, LATE_PID: latePidFile, READY: ready }),
  });
  const parentPid = parent.pid!;
  assert.equal(await readPid(ready), parentPid); // the TERM handler is installed
  assert.ok(await until(async () => (await scanEnvMarker(wi, '')).length === 1), 'parent never marked');
  // the pre-signal scan sees only the parent: the late child is born from the TERM handler
  const pre = await scanEnvMarker(wi, '');
  assert.deepEqual(pre.map((id) => id.pid), [parentPid]);

  const { report, err } = await cleanup({ wiID: wi }, 2_000);
  assert.ok(await until(async () => !await alive(parentPid), 3_000), `the marked parent survived: ${report.warnings}`);
  const latePid = await readPid(latePidFile);
  assert.ok(report.layers.includes('l4-late-resweep'), `${report.layers}`);
  assert.deepEqual(await scanEnvMarker(wi, ''), [], 'the TERM-spawned marked child must be collected by the re-sweep');
  assert.equal(await alive(latePid), false);
  assert.equal(err, null, `a sweep that collects every marked process must not report incomplete: ${JSON.stringify(report)}`);
  assert.ok(report.layers.includes('l4-env-marker'));
}));

// identity_stamp_delay_test.go TestStepIdentityStampSurvivesASlowStamp: the stamp a step is journaled under is
// its kernel birth, not the moment the station got round to stamping it (its startHarness half is D1c's).
test('TestStepIdentityStampSurvivesASlowStamp', { timeout: 30_000 }, () => owning(async (o) => {
  const c = o.start('sh', ['-c', 'sleep 300 & exec sleep 300']);
  const pid = c.pid!;
  assert.ok(await until(async () => (await groupMembers(pid)).length >= 2));
  await sleep(3_000); // beyond the ±2 s identity window
  const stamp = await processStartStamp(pid);
  const target = { pid, pgid: pid, startedAt: stamp };
  assert.ok(await rootIdentityHolds(target), `a live step's own stamp ${stamp} fails its identity proof after the stall`);
  // negative control: a wall-clock stamp taken after the stall is what the window rejects
  assert.equal(await rootIdentityHolds({ pid, startedAt: nowStamp() }), false, 'control: the stall does not exercise the window');
  const member = (await groupMembers(pid)).filter((p) => p !== pid);
  assert.equal(member.length, 1);
  const exited = new Promise((r) => c.once('exit', r));
  process.kill(pid, 'SIGKILL');
  await exited;
  assert.ok(await until(async () => !await alive(pid)));
  assert.ok(await groupProvableOurs(target), `the reaped step's own group member ${member} is not provable under ${stamp}`);
  await killGroup(pid, 2_000);
  assert.ok(await until(async () => !await alive(member[0]!)));
}));
