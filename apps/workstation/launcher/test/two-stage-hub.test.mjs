// carries: apps/workstation/launcher/*.mjs with cmd/bootloader, internal/bootloader
// Two-stage integration (M-design §7.2): the real stage 0 (the Go bootloader, which takes the supervisor lock itself,
// PF_BOOT_TEST_SCALE=0.2) with the real stage 1 (this launcher inside every signed release), the fake pf / station,
// and a signed channel, in a private network and mount namespace (hub-run.mjs). The cases are split over four files
// that run at once: two-stage-switch, two-stage (revert and fallback), two-stage-revert-loss, two-stage-hub.
// This file: a power loss during the built-in AIHub's own steps.
import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { bootloader } from './fixtures.mjs';
import { commands, hubRun, owner } from './hub-run.mjs';

const real = { stage0File: bootloader() };

// Power loss — stage 0 and every process of the volume SIGKILLed — during the built-in AIHub's new steps, through the
// real stage 0. A restore asked from 设置 (restore.json written first: the next start finishes it), a delete's init (an
// empty store for the same administrator), a 401 reissue's init (its key lost: the next probe reissues again), the
// check after an unclean stop; and what a kill left of a delete's renames or a purge's trash, finished before anything
// else. Each ends with the data whole: the snapshot's or the store's, the store it replaced whole in quarantine, no
// journal, staged copy or `.partial` left.
const restoreName = '20261202T000000Z-enable-0.3.0-dev.2';
const snapshotFiles = schema => [['aihub.db', 'snapshot store\n'], ['schema.json', JSON.stringify({ versions: schema })], ['user', 'usr_fixture1\n'],
  ['manifest.json', JSON.stringify({ schema })]].map(([name, value]) => ({ do: 'write', path: `aihub/snapshots/${restoreName}/${name}`, value }));
const leftovers = async run => {
  for (const path of ['aihub/restore.json', 'aihub/data.restore', 'aihub/trash']) {
    await stat(join(run.state, path)).then(info => assert.ok(info.isDirectory() && path.endsWith('trash'), path), error => assert.equal(error.code, 'ENOENT'));
  }
  assert.deepEqual((await readdir(join(run.hub, 'quarantine')).catch(() => [])).filter(name => name.endsWith('.partial')), []);
};

for (const point of ['restore-precheck', 'restore-staged', 'restore-between', 'restore-done']) {
  test(`a power loss at ${point} of a restore from 设置 ends with the snapshot restored and the store whole in quarantine`, async t => {
    const run = await hubRun(t, { ...real, env: owner, plan: [
      { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, ...snapshotFiles(['v0.3.0']),
      { do: 'write', path: 'aihub/data/aihub.db', value: 'written later\n', append: true },
      { do: 'write', path: 'fixture.json', value: JSON.stringify({ hang: point }) },
      { do: 'cli', args: ['aihub', 'restore', restoreName], background: true }, { do: 'wait-file', path: 'hung', ms: 30_000 },
      { do: 'kill-all' }, { do: 'join' }, { do: 'write', path: 'fixture.json', value: '{}' },
      { do: 'start' }, { do: 'until', state: 'running', ms: 15_000 }, { do: 'read', path: 'aihub/data/aihub.db' }, { do: 'stop' },
    ] });
    const status = run.out.find(item => item.step === 'until running' && item.status?.quarantine);
    assert.ok(status, run.diagnostics);
    assert.equal(run.out.find(item => item.step === 'read aihub/data/aihub.db').value, 'snapshot store\n');
    const [aside, ...more] = await readdir(join(run.hub, 'quarantine'));
    assert.deepEqual(more, []);
    assert.match(aside, new RegExp(`^\\d{8}T\\d{6}Z-before-${restoreName.replaceAll('.', '\\.')}$`));
    assert.equal(await readFile(join(run.hub, 'quarantine', aside, 'aihub.db'), 'utf8'), 'store\nwritten later\n');
    assert.deepEqual(status.status.quarantine.map(item => item.name), [aside]);
    await leftovers(run);
    // Finished from its journal at the next start unless both renames were done; the same aside both times.
    const restores = run.pf.filter(item => item.restore);
    assert.deepEqual(restores.map(item => item.aside), point === 'restore-done' ? [aside] : [aside, aside]);
  });
}

test('a power loss in a delete\'s init ends with the data in quarantine and an empty store for the same administrator', async t => {
  const run = await hubRun(t, { ...real, env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, ...snapshotFiles(['v0.3.0']),
    { do: 'write', path: 'fixture.json', value: JSON.stringify({ hang: 'init-committed' }) },
    { do: 'cli', args: ['aihub', 'delete'], background: true }, { do: 'wait-file', path: 'hung', ms: 30_000 },
    { do: 'kill-all' }, { do: 'join' }, { do: 'write', path: 'fixture.json', value: '{}' },
    { do: 'start' }, { do: 'until', state: 'running', ms: 15_000 }, { do: 'read', path: 'aihub/data/aihub.db' },
    { do: 'read', path: 'aihub/data/user' }, { do: 'stop' },
  ] });
  const [entry, ...more] = await readdir(join(run.hub, 'quarantine'));
  assert.deepEqual(more, [], run.diagnostics);
  assert.match(entry, /^\d{8}T\d{6}Z-deleted$/);
  assert.deepEqual((await readdir(join(run.hub, 'quarantine', entry))).sort(), ['data', 'snapshots']);
  assert.equal(await readFile(join(run.hub, 'quarantine', entry, 'data/aihub.db'), 'utf8'), 'store\n');
  assert.equal(run.out.find(item => item.step === 'read aihub/data/aihub.db').value, 'store\n');
  assert.equal(run.out.find(item => item.step === 'read aihub/data/user').value, 'usr_fixture1\n');
  await assert.rejects(stat(join(run.hub, 'snapshots')), { code: 'ENOENT' });
  await leftovers(run);
  // Every init after the first kept the administrator's id.
  assert.deepEqual(run.pf.filter(item => item.init).slice(1).map(item => item.init.filter(arg => arg.startsWith('--user-id'))),
    [['--user-id=usr_fixture1']]);
});

test('a power loss in a 401 reissue\'s init: the next start probes again, reissues and binds', async t => {
  const garbage = 'server = "http://localhost:8420"\nuser_id = "usr_fixture1"\napi_key = "not-the-key"\n';
  const run = await hubRun(t, { ...real, env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, { do: 'stop' },
    { do: 'write', path: 'polyforge-config/polyforge/cli.toml', value: garbage },
    { do: 'write', path: 'fixture.json', value: JSON.stringify({ hang: 'init-committed' }) },
    { do: 'start' }, { do: 'wait-file', path: 'hung', ms: 30_000 }, { do: 'kill-all' },
    { do: 'write', path: 'fixture.json', value: '{}' },
    { do: 'start' }, { do: 'sleep', ms: 15_000 }, { do: 'until', state: 'running', ms: 15_000 },
    { do: 'read', path: 'polyforge-config/polyforge/cli.toml' }, { do: 'stop' },
  ] });
  assert.match(run.out.find(item => item.step === 'read polyforge-config/polyforge/cli.toml').value, /^api_key = "fixture-issued-key-0123456789"$/m);
  assert.equal(run.pf.filter(item => item.probe === 'rejected').length, 2);
  assert.match(await readFile(join(run.hub, 'aihub.log'), 'utf8'), /reissue 1\/3[\s\S]*reissue 1\/3/);
});

test('a power loss during the check after an unclean stop: the next start checks again before it serves', async t => {
  const run = await hubRun(t, { ...real, env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 },
    { do: 'write', path: 'fixture.json', value: JSON.stringify({ hang: 'quick-check' }) },
    { do: 'kill-hub' }, { do: 'wait-file', path: 'hung', ms: 30_000 }, { do: 'kill-all' },
    { do: 'write', path: 'fixture.json', value: '{}' },
    { do: 'start' }, { do: 'until', state: 'running', ms: 15_000 }, { do: 'read', path: 'aihub/data/aihub.db' }, { do: 'stop' },
  ] });
  assert.equal(run.out.find(item => item.step === 'read aihub/data/aihub.db').value, 'store\n', run.diagnostics);
  const after = commands(run).slice(commands(run).indexOf('rotate@v0.2.4') + 1);
  assert.deepEqual(after, ['quickcheck@v0.2.4', 'quickcheck@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.match(run.diagnostics, /launcher aihub-check-ok/);
});

test('what a kill left of a delete\'s renames and a purge\'s trash is finished before the hub starts', async t => {
  const partial = '20261205T010203Z-deleted.partial';
  const run = await hubRun(t, { ...real, env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, { do: 'stop' },
    { do: 'write', path: `aihub/quarantine/${partial}/upgrade.json`, value: '{}' },
    { do: 'write', path: 'aihub/trash/20261201T000000Z-before-x-0011aabb/git/x.git/objects/ab/cd', value: 'object' },
    { do: 'start' }, { do: 'until', state: 'running', ms: 15_000 }, { do: 'sleep', ms: 500 }, { do: 'stop' },
  ] });
  // The partial delete moved the store too (it held it when the kill came): published whole, then an empty store.
  const entry = '20261205T010203Z-deleted';
  assert.deepEqual((await readdir(join(run.hub, 'quarantine', entry))).sort(), ['data', 'upgrade.json'], run.diagnostics);
  assert.deepEqual(await readdir(join(run.hub, 'trash')), []);
  assert.match(run.diagnostics, /launcher aihub-delete-resumed/);
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\n');
  await leftovers(run);
});
