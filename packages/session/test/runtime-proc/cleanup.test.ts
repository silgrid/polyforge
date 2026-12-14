// The env-marker sweep regressions (polyforge#286 dev.29 D1b; converged in polyforge#572 S4). Go:
// internal/polyforge/runtime/cleanup_test.go, against REAL child processes: a marked step tree, the
// step-token scoping and the TERM-spawned late child (polyforge#200). Every process is this test's own
// (helpers.ts Owned), every marker unique to the run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { cleanup, scanEnvMarker } from '../../src/runtime/proc/cleanup.ts';
import { alive, groupMembers, marked, owning, readPid, runMarker, startTree, until } from './helpers.ts';

test('the sweep collects a whole marked step tree', { timeout: 30_000 }, () => owning(async (o) => {
  const wi = runMarker('wi_c1');
  o.marker(wi);
  const { pid } = await startTree(o, wi);
  const { report, err } = await cleanup({ wiID: wi }, 5_000);
  assert.equal(err, null, JSON.stringify(report));
  assert.ok(await until(async () => !await alive(pid)), `pid ${pid} survived`);
  assert.deepEqual(await groupMembers(pid), []);
  assert.ok(report.layers.includes('l4-env-marker'), `layer l4-env-marker not applied: ${report.layers}`);
  assert.deepEqual(report.survivors, []);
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
  assert.deepEqual(await scanEnvMarker(wi, ''), [parentPid]);

  const { report, err } = await cleanup({ wiID: wi }, 2_000);
  assert.ok(await until(async () => !await alive(parentPid), 3_000), `the marked parent survived: ${JSON.stringify(report)}`);
  const latePid = await readPid(latePidFile);
  assert.ok(report.layers.includes('l4-late-resweep'), `${report.layers}`);
  assert.deepEqual(await scanEnvMarker(wi, ''), [], 'the TERM-spawned marked child must be collected by the re-sweep');
  assert.equal(await alive(latePid), false);
  assert.equal(err, null, `a sweep that collects every marked process must not report incomplete: ${JSON.stringify(report)}`);
  assert.ok(report.layers.includes('l4-env-marker'));
}));
