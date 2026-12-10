// carries: apps/workstation/launcher/*.mjs with cmd/bootloader, internal/bootloader
// Two-stage integration (M-design §7.2): the real stage 0 (the Go bootloader, which takes the supervisor lock itself,
// PF_BOOT_TEST_SCALE=0.2) with the real stage 1 (this launcher inside every signed release), the fake pf / station,
// and a signed channel, in a private network and mount namespace (hub-run.mjs). The cases are split over four files
// that run at once: two-stage-switch, two-stage (revert and fallback), two-stage-revert-loss, two-stage-hub.
// This file: a power loss at each step of a revert's hub restore.
import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { bootloader } from './fixtures.mjs';
import { commands, hubRun, owner } from './hub-run.mjs';

const real = { stage0File: bootloader() };

// Power loss during a revert (AHREV §7, as boot/bootloader.powerloss.test.mjs cuts power around each write): dev.2's pf
// hangs at `point` (the fake pf writes <state>/hung), stage 0 and every process of the volume are SIGKILLed, and the next
// boot rolls the unfinished revert back to dev.3 (§I1.21 invariant 6). revertHub's writes are restore.json, pf restore's
// two renames and the removal of upgrade.json (none here: the upgrade committed); the judgement before them changes
// nothing. Afterwards the store is the one from before the revert, or (once restore.json was written) the snapshot that
// dev.3's start finished restoring from the journal (resumeRestore) and migrated again — with the replaced store whole in
// quarantine: never lost, never mixed. `again`: a second revert after the restart reaches the same conclusion.
const original = { changed: 'store\nmigrated v0.3.1\nwritten under dev.3\n', unchanged: 'store\nwritten under dev.3\n' };
async function revertPowerLoss(t, { point, offline = false, unchanged = false, again = false }) {
  const revert = { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] };
  const run = await hubRun(t, { ...real, env: owner, ...(unchanged && { nextSchema: ['v0.3.0'] }), plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
    { do: 'write', path: 'aihub/data/aihub.db', value: 'written under dev.3\n', append: true },
    ...offline ? [{ do: 'stop' }] : [],
    { do: 'write', path: 'fixture.json', value: JSON.stringify({ hang: point }) },
    { ...revert, background: true }, { do: 'wait-file', path: 'hung', ms: 60_000 }, { do: 'read', path: 'hung' },
    { do: 'kill-all' }, { do: 'join' }, { do: 'write', path: 'fixture.json', value: '{}' },
    { do: 'start' }, { do: 'boot-state' }, { do: 'read', path: 'components/selection.json' },
    { do: 'cli', args: ['aihub', 'status'] }, { do: 'read', path: 'aihub/data/aihub.db' }, { do: 'read', path: 'aihub/restore.json' },
    ...again ? [revert, { do: 'read', path: 'aihub/data/aihub.db' }] : [], { do: 'stop' },
  ] });
  const step = name => run.out.filter(item => item.step === name);
  const [upgrade] = step('upgrade 0.3.0-dev.3');
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.equal(step('read hung')[0].value, point, run.diagnostics);
  const [status] = step('aihub status');
  const [store, ...later] = step('read aihub/data/aihub.db');
  assert.equal(status.stdout.state, 'running', run.diagnostics);
  assert.equal(step('read aihub/restore.json')[0].value, null);
  await assert.rejects(stat(join(run.hub, 'data.restore')), { code: 'ENOENT' });
  // The unfinished revert was rolled back: dev.3 runs again, dev.2 is still its previous release.
  const { lastOutcome } = step('boot-state')[0].value;
  assert.deepEqual([lastOutcome.kind, lastOutcome.outcome], ['revert', 'rolled-back'], JSON.stringify(lastOutcome));
  const selection = JSON.parse(step('read components/selection.json')[0].value);
  assert.deepEqual([selection.current.version, selection.previous.version, selection.pending], ['0.3.0-dev.3', '0.3.0-dev.2', null]);
  return { run, status, store: store.value, later: later.map(item => item.value), reverts: step(revert.args.join(' ')) };
}

// The power loss came before any write: dev.3 runs on its own store, and a second revert decides as the first would have.
for (const unchanged of [true, false]) {
  test(`a power loss while the revert target judges the hub store leaves it as it was (${unchanged ? 'kept' : 'restored'} on the next revert)`, async t => {
    const { run, status, store, later, reverts } = await revertPowerLoss(t, { point: 'check', unchanged, again: true });
    assert.equal(store, unchanged ? original.unchanged : original.changed);
    assert.equal(status.stdout.quarantine, undefined);
    assert.deepEqual([run.bootState.lastOutcome.kind, run.bootState.lastOutcome.outcome], ['revert', 'reverted']);
    assert.deepEqual([reverts.at(-1).code, reverts.at(-1).stdout.status], [0, 'reverted'], JSON.stringify(reverts.at(-1)));
    assert.equal(later[0], unchanged ? original.unchanged : 'store\n');
    assert.equal(commands(run).filter(item => item.startsWith('restore')).length, unchanged ? 0 : 1);
  });
}

// The power loss came after restore.json: whichever rename it cut before, after or between, dev.3's start finishes that
// restore with its own pf (or, both renames done, only drops the journal), so the store is the snapshot, migrated again.
for (const [point, offline] of [['restore-staged', false], ['restore-between', false], ['restore-done', false], ['restore-between', true]]) {
  test(`a power loss at ${point} during an ${offline ? 'offline' : 'online'} revert ends with the snapshot restored and the store whole in quarantine`, async t => {
    const { run, status, store } = await revertPowerLoss(t, { point, offline });
    assert.equal(store, 'store\nmigrated v0.3.1\n');
    const [aside, ...more] = await readdir(join(run.hub, 'quarantine'));
    assert.deepEqual(more, []);
    assert.match(aside, /^\d{8}T\d{6}Z-before-\d{8}T\d{6}Z-0\.3\.0-dev\.2-to-0\.3\.0-dev\.3$/);
    assert.equal(await readFile(join(run.hub, 'quarantine', aside, 'aihub.db'), 'utf8'), original.changed);
    assert.deepEqual(JSON.parse(await readFile(join(run.hub, 'quarantine', aside, 'schema.json'), 'utf8')).versions, ['v0.3.0', 'v0.3.1']);
    assert.deepEqual(status.stdout.quarantine.map(item => item.name), [aside]);
    // The restore ran once more from its journal unless both renames were done.
    assert.deepEqual(commands(run).filter(item => item.startsWith('restore')),
      point === 'restore-done' ? ['restore@v0.2.4'] : ['restore@v0.2.4', 'restore@v0.2.5']);
    if (point !== 'restore-done') assert.match(run.diagnostics, /launcher aihub-restore-resumed/);
  });
}
