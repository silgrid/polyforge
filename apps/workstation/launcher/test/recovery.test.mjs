// carries: apps/workstation/launcher/{hub,supervise,cli}.mjs
// The built-in AIHub's recovery and lifecycle (polyforge#286 dev.31, OD-AR D-1–D-10): unique aside names, a restore
// refused before it moved anything versus one stopped half way, delete (everything into one quarantine entry, an empty
// store for the same administrator), purge (quarantine into trash/, removed in the background), the running.json marker
// and `pf aihub check` after an unclean stop, and the 401 reissue policy — first the hub.mjs pieces against the fake
// pf / AIHub of fixtures.mjs, then the resident stage 1 end to end (hub-run.mjs, a private network and mount namespace).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { asideName, checkStore, checkTimeout, deleteHub, hubCheckMs, issueIdentity, keyProbe, keyVerdict, listQuarantine, pfEnv,
  purgeQuarantine, releasePf, restoreSnapshot, resumeRestore, rollbackHub, settleQuarantine, sweepTrash } from '../hub.mjs';
import { directory, fixtureAihub, fixturePf, skipHub } from './fixtures.mjs';
import { commands, hubRun } from './hub-run.mjs';

// dev.30's rules for a quarantine name (launcher/hub.mjs of v0.3.0-dev.30): the restore journal's aside charset and
// length, and the UTC time the quarantine list reads from its start.
const dev30Aside = /^[0-9A-Za-z.+-]{1,200}$/;
const dev30Stamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-/;
const snapshot = '20261202T000000Z-enable-0.3.0-dev.2';
const issuedKey = 'fixture-issued-key-0123456789';

function location(root) {
  const c = join(root, 'components');
  return { state: root, root: c, releases: join(c, 'releases'), selection: join(c, 'selection.json'), transition: join(c, 'transition.json'),
    bootState: join(c, 'boot-state.json'), downloads: join(c, 'downloads'), control: join(c, 'control.sock'),
    config: join(root, 'config/cli.toml'), data: join(root, 'data'), aihub: join(root, 'aihub'), tailscale: join(root, 'tailscale') };
}

// A volume with one release (the fixture pf and AIHub), a store, an enabled hub with its identity and one snapshot.
async function volume(t) {
  const root = await directory(t);
  const paths = location(root);
  const current = { version: '0.3.0-dev.2', id: randomUUID() };
  await mkdir(join(paths.releases, current.id, 'bin'), { recursive: true });
  await writeFile(join(paths.releases, current.id, 'bin/pf'), fixturePf('v0.2.4'), { mode: 0o755 });
  await mkdir(join(paths.releases, current.id, 'station/aihub'), { recursive: true });
  await writeFile(join(paths.releases, current.id, 'station/aihub/aihub'), fixtureAihub, { mode: 0o755 });
  await mkdir(join(root, 'config'), { recursive: true });
  await writeFile(paths.config, '');
  const hub = paths.aihub;
  await mkdir(join(hub, 'data'), { recursive: true });
  await writeFile(join(hub, 'data/aihub.db'), 'store\nlater\n');
  await writeFile(join(hub, 'data/schema.json'), JSON.stringify({ versions: ['v0.3.0'] }));
  await writeFile(join(hub, 'data/user'), 'usr_fixture1\n');
  await writeFile(join(hub, 'state.json'), JSON.stringify({ enabled: true,
    identity: { userId: 'usr_fixture1', displayName: 'Alice', createdAt: '2026-12-01T00:00:00Z' } }));
  await writeSnapshot(hub, snapshot);
  const log = join(root, 'log.jsonl');
  const saved = { FIXTURE_LOG: process.env.FIXTURE_LOG, PF_STATION_STATE: process.env.PF_STATION_STATE };
  Object.assign(process.env, { FIXTURE_LOG: log, PF_STATION_STATE: root });
  t.after(() => { for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const ran = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const pf = releasePf(paths, current);
  return { root, paths, current, hub, ran, pf, env: pfEnv(paths, pf), mode: value => writeFile(join(root, 'fixture.json'), JSON.stringify(value)) };
}

async function writeSnapshot(hub, name, schema = ['v0.3.0']) {
  await mkdir(join(hub, 'snapshots', name), { recursive: true });
  await writeFile(join(hub, 'snapshots', name, 'aihub.db'), 'store\n');
  await writeFile(join(hub, 'snapshots', name, 'schema.json'), JSON.stringify({ versions: schema }));
  await writeFile(join(hub, 'snapshots', name, 'manifest.json'), JSON.stringify({ schema }));
}

const gone = path => assert.rejects(stat(path), { code: 'ENOENT' });

// ---- hub.mjs ----

test('asideName: two in one second differ, every one keeps dev.30\'s rules, a journal\'s aside and a .partial are taken', async t => {
  const { paths, hub } = await volume(t);
  const preferred = `20261205T010203Z-before-${snapshot}`;
  assert.equal(await asideName(paths, preferred), preferred);
  await mkdir(join(hub, 'quarantine', preferred), { recursive: true });
  const second = await asideName(paths, preferred);
  assert.equal(second, `20261205T010203Z-2-before-${snapshot}`);
  await writeFile(join(hub, 'restore.json'), JSON.stringify({ snapshot, aside: second, phase: 'restoring', startedAt: 'x' }));
  const third = await asideName(paths, preferred);
  assert.equal(third, `20261205T010203Z-3-before-${snapshot}`);
  await mkdir(join(hub, 'quarantine', `${third}.partial`));
  assert.equal(await asideName(paths, preferred), `20261205T010203Z-4-before-${snapshot}`);
  for (const name of [preferred, second, third]) {
    assert.match(name, dev30Aside);
    assert.match(name, dev30Stamp);
  }
  await assert.rejects(asideName(paths, 'no-stamp'), /aihub-quarantine-invalid/);
});

test('a restore twice in the same second keeps both replaced stores under different names', async t => {
  const { paths, hub, pf, env } = await volume(t);
  const preferred = `20261205T010203Z-before-${snapshot}`;
  const first = await restoreSnapshot(paths, pf, env, snapshot, preferred);
  await writeFile(join(hub, 'data/aihub.db'), 'store\nafter the first restore\n');
  const second = await restoreSnapshot(paths, pf, env, snapshot, preferred);
  assert.deepEqual([first, second], [preferred, `20261205T010203Z-2-before-${snapshot}`]);
  assert.equal(await readFile(join(hub, 'quarantine', first, 'aihub.db'), 'utf8'), 'store\nlater\n');
  assert.equal(await readFile(join(hub, 'quarantine', second, 'aihub.db'), 'utf8'), 'store\nafter the first restore\n');
  assert.equal(await readFile(join(hub, 'data/aihub.db'), 'utf8'), 'store\n');
  await gone(join(hub, 'restore.json'));
});

test('a restore pf refused before it moved anything drops its journal and says why; one stopped half way keeps it', async t => {
  const { paths, hub, pf, env, mode } = await volume(t);
  const newer = '20261203T000000Z-enable-0.3.0-dev.9';
  await writeSnapshot(hub, newer, ['v0.3.0', 'v0.9.0']);
  for (const [name, setting, code] of [[newer, {}, 'aihub-snapshot-newer'], [snapshot, { restore: 'fail' }, 'aihub-snapshot-invalid']]) {
    await mode(setting);
    await assert.rejects(restoreSnapshot(paths, pf, env, name, `20261205T010203Z-before-${name}`),
      error => error.message === code && error.untouched === true);
    assert.equal(await readFile(join(hub, 'data/aihub.db'), 'utf8'), 'store\nlater\n');
    await gone(join(hub, 'restore.json'));
    assert.deepEqual(await readdir(join(hub, 'quarantine')), []);
  }
  await writeFile(join(hub, 'running.json'), '{}');
  await mode({ restore: 'interrupt' });
  await assert.rejects(restoreSnapshot(paths, pf, env, snapshot, `20261205T010203Z-before-${snapshot}`),
    error => error.message === 'aihub-restore-required' && !error.untouched);
  assert.equal(JSON.parse(await readFile(join(hub, 'restore.json'), 'utf8')).snapshot, snapshot);
  // The next start finishes it with the same aside; the store that marker spoke of is gone, and so is the marker.
  await mode({});
  assert.equal(await resumeRestore(paths, { version: '0.3.0-dev.2', id: paths.releases && (await readdir(paths.releases))[0] }), true);
  assert.equal(await readFile(join(hub, 'data/aihub.db'), 'utf8'), 'store\n');
  await gone(join(hub, 'running.json'));
  await gone(join(hub, 'restore.json'));
});

test('a start whose restore journal names a snapshot pf refuses starts on the store it has', async t => {
  const { paths, hub, current, ran } = await volume(t);
  const newer = '20261203T000000Z-enable-0.3.0-dev.9';
  await writeSnapshot(hub, newer, ['v0.9.0']);
  await writeFile(join(hub, 'restore.json'), JSON.stringify({ snapshot: newer, aside: `20261205T010203Z-before-${newer}`,
    phase: 'restoring', startedAt: '2026-12-05T01:02:03Z' }));
  assert.equal(await resumeRestore(paths, current), false);
  await gone(join(hub, 'restore.json'));
  assert.equal(await readFile(join(hub, 'data/aihub.db'), 'utf8'), 'store\nlater\n');
  assert.deepEqual((await ran()).map(entry => entry.restore), [newer]);
});

test('delete moves the store, its staged copy, snapshots and journals into one quarantine entry, and keeps no key', async t => {
  const { paths, hub } = await volume(t);
  await mkdir(join(hub, 'data.restore'));
  await mkdir(join(hub, '.issue'));
  await writeFile(join(hub, '.issue/key'), `${issuedKey}\n`);
  await writeFile(join(hub, 'running.json'), '{}');
  await writeFile(join(hub, 'upgrade.json'), '{}');
  await writeFile(join(hub, 'restore.json'), '{}');
  const name = await deleteHub(paths);
  assert.match(name, /^\d{8}T\d{6}Z-deleted$/);
  assert.match(name, dev30Aside);
  assert.deepEqual((await readdir(join(hub, 'quarantine', name))).sort(), ['data', 'data.restore', 'restore.json', 'snapshots', 'upgrade.json']);
  assert.equal(await readFile(join(hub, 'quarantine', name, 'data/aihub.db'), 'utf8'), 'store\nlater\n');
  for (const entry of ['data', 'data.restore', 'snapshots', 'upgrade.json', 'restore.json', '.issue', 'running.json']) await gone(join(hub, entry));
  assert.deepEqual((await readdir(hub)).sort(), ['quarantine', 'state.json']);
  assert.equal(await deleteHub(paths), null);
  assert.deepEqual((await listQuarantine(paths)).map(item => item.name), [name]);
});

// A kill during the delete's renames (they are the launcher's own, without a pf to hang in): the states each step
// leaves, finished by the next start before anything else.
for (const [what, moved] of [['the entry made, nothing moved yet', []], ['the store moved, the snapshots not yet', ['data']],
  ['everything moved, not yet published', ['data', 'snapshots', 'upgrade.json']]]) {
  test(`a delete killed with ${what} is finished at the next start`, async t => {
    const { paths, hub } = await volume(t);
    await writeFile(join(hub, 'upgrade.json'), '{}');
    const name = '20261205T010203Z-deleted';
    const partial = join(hub, 'quarantine', `${name}.partial`);
    await mkdir(partial, { recursive: true });
    const { rename } = await import('node:fs/promises');
    for (const entry of moved) await rename(join(hub, entry), join(partial, entry));
    assert.deepEqual(await listQuarantine(paths), []);
    await settleQuarantine(paths);
    assert.deepEqual((await readdir(join(hub, 'quarantine', name))).sort(), ['data', 'snapshots', 'upgrade.json']);
    assert.equal(await readFile(join(hub, 'quarantine', name, 'data/aihub.db'), 'utf8'), 'store\nlater\n');
    for (const entry of ['data', 'snapshots', 'upgrade.json', `quarantine/${name}.partial`]) await gone(join(hub, entry));
    assert.deepEqual((await listQuarantine(paths)).map(item => item.name), [name]);
  });
}

test('purge takes only quarantine entries it is named, all or none, and the trash goes in the background', async t => {
  const { paths, hub } = await volume(t);
  const names = ['20261201T000000Z-before-a', '20261202T000000Z-deleted', '20261203T000000Z-0.3.0-dev.2-to-0.3.0-dev.3'];
  for (const name of names) {
    await mkdir(join(hub, 'quarantine', name, 'git/x.git/objects'), { recursive: true });
    await writeFile(join(hub, 'quarantine', name, 'aihub.db'), name);
  }
  await mkdir(join(hub, 'quarantine', '20261204T000000Z-deleted.partial'));
  await writeFile(join(hub, 'quarantine', 'stray-file'), '');
  for (const bad of [[], [names[0], names[0]], [names[0], 'absent'], ['../state.json'], ['20261204T000000Z-deleted.partial'],
    ['stray-file'], Array.from({ length: 21 }, (_, i) => `n${i}`), [7]]) {
    await assert.rejects(purgeQuarantine(paths, bad), /aihub-quarantine-invalid/, JSON.stringify(bad));
  }
  assert.deepEqual((await readdir(join(hub, 'quarantine'))).sort(), [...names, '20261204T000000Z-deleted.partial', 'stray-file'].sort());
  assert.deepEqual(await purgeQuarantine(paths, names.slice(0, 2)), names.slice(0, 2));
  assert.deepEqual((await listQuarantine(paths)).map(item => item.name), [names[2]]);
  const trash = await readdir(join(hub, 'trash'));
  assert.equal(trash.length, 2);
  for (const entry of trash) assert.match(entry, /^\d{8}T\d{6}Z-(?:before-a|deleted)-[0-9a-f]{8}$/);
  await sweepTrash(paths);
  assert.deepEqual(await readdir(join(hub, 'trash')), []);
  // What a kill left in trash/ goes with the next start's sweep.
  await mkdir(join(hub, 'trash', 'left-1234abcd', 'deep'), { recursive: true });
  let swept;
  await settleQuarantine(paths, async where => { swept = sweepTrash(where); await swept; });
  await swept;
  assert.deepEqual(await readdir(join(hub, 'trash')), []);
});

test('the check after an unclean stop: only with the marker, damaged holds, past its bound starts with a notice, a fostered release skips', async t => {
  const { paths, hub, pf, env, ran, mode } = await volume(t);
  const self = { version: '0.3.0-dev.2' };
  const seen = { checking: [], notice: [] };
  const events = { checking: on => seen.checking.push(on), notice: code => seen.notice.push(code) };
  await checkStore(paths, self, pf, env, events);
  assert.deepEqual(await ran(), []);
  await writeFile(join(hub, 'running.json'), '{}');
  await checkStore(paths, self, pf, env, events);
  await mode({ check: 'corrupt' });
  await assert.rejects(checkStore(paths, self, pf, env, events), /aihub-integrity-failed/);
  await mode({ check: 'slow' });
  await checkStore(paths, self, pf, env, events, 500);
  await checkStore(paths, { ...self, foster: true }, pf, env, events);
  assert.deepEqual((await ran()).map(entry => entry.quickcheck), ['run', 'run', 'run']);
  assert.deepEqual(seen, { checking: [true, false, true, false, true, false], notice: [undefined, undefined, 'aihub-check-timeout'] });
  // The marker stays until a hub exits 0: a damaged store is checked again at the next start.
  assert.equal(await readFile(join(hub, 'running.json'), 'utf8'), '{}');
});

// Review J5: a start before READY has stage 0's 1800 s cap (boot/CONTRACT.md §I1.10) over the check and what follows it;
// the check gets what that cap leaves after one pf step's 900 s and a minute, at most 10 minutes; after READY, 10 minutes.
test('the check\'s bound before READY leaves room for one pf step inside the READY cap', () => {
  const second = 1000;
  assert.equal(checkTimeout(10 * second, false), hubCheckMs);
  assert.equal(checkTimeout(600 * second, false), 240 * second);
  assert.equal(checkTimeout(840 * second, false), 0);
  assert.equal(checkTimeout(3600 * second, false), 0);
  assert.equal(checkTimeout(3600 * second, true), hubCheckMs);
});

test('a check with no time left runs nothing and starts with the timeout notice', async t => {
  const { paths, hub, pf, env, ran } = await volume(t);
  await writeFile(join(hub, 'running.json'), '{}');
  const notice = [];
  await checkStore(paths, { version: '0.3.0-dev.2' }, pf, env, { notice: code => notice.push(code) }, 0);
  assert.deepEqual(await ran(), []);
  assert.deepEqual(notice, ['aihub-check-timeout']);
});

// Review J4: a rollback whose restore finished, killed before the switch's journal went, finds the restore done at the
// next start (the store back, the replaced one in quarantine under the snapshot's name, nothing staged, no restore
// journal): it only drops the journal, never restores a second time.
test('a rollback killed between its restore and the journal\'s removal does not restore again', async t => {
  const { paths, hub, current, ran } = await volume(t);
  const name = '20261202T000000Z-0.3.0-dev.2-to-0.3.0-dev.3';
  await writeSnapshot(hub, name);
  await mkdir(join(hub, 'quarantine', name), { recursive: true });
  await writeFile(join(hub, 'quarantine', name, 'aihub.db'), 'store\nmigrated v0.3.1\n');
  await writeFile(join(hub, 'upgrade.json'), JSON.stringify({ pending: { version: '0.3.0-dev.3', id: randomUUID() }, from: current,
    phase: 'candidate-touched', snapshot: name }));
  await rollbackHub(paths, current);
  assert.deepEqual((await ran()).filter(entry => entry.restore), []);
  await gone(join(hub, 'upgrade.json'));
  assert.deepEqual(await readdir(join(hub, 'quarantine')), [name]);
  assert.equal(await readFile(join(hub, 'data/aihub.db'), 'utf8'), 'store\nlater\n');
});

test('init keeps the recorded administrator\'s id and refuses a store whose user differs', async t => {
  const { paths, hub, pf, env, ran } = await volume(t);
  const identity = await issueIdentity(paths, pf, env, 'usr_fixture1');
  assert.equal(identity.userId, 'usr_fixture1');
  assert.deepEqual((await ran()).at(-1).init.filter(arg => arg.startsWith('--user-id')), ['--user-id=usr_fixture1']);
  await writeFile(join(hub, 'data/user'), 'usr_other\n');
  await assert.rejects(issueIdentity(paths, pf, env, 'usr_fixture1'), /aihub-identity-mismatch/);
});

test('the 401 policy: the first reissue at once, the next ones 10 minutes apart, none after 3 in a day, ok clears', () => {
  const minute = 60_000;
  assert.deepEqual(keyVerdict('ok', [], 0), { clear: true });
  assert.deepEqual(keyVerdict('unknown', [], 0), {});
  assert.deepEqual(keyVerdict('rejected', [], 0), { reissue: 1 });
  assert.deepEqual(keyVerdict('rejected', [0], 9 * minute), { wait: true });
  assert.deepEqual(keyVerdict('rejected', [0], 10 * minute), { reissue: 2 });
  assert.deepEqual(keyVerdict('rejected', [0, 10 * minute], 20 * minute), { reissue: 3 });
  assert.deepEqual(keyVerdict('rejected', [0, 10 * minute, 20 * minute], 30 * minute), { rejected: true });
  assert.deepEqual(keyVerdict('rejected', [0, 10 * minute, 20 * minute], 24 * 60 * minute + 1), { reissue: 3 });
  assert.deepEqual([keyProbe.afterStartMs, keyProbe.everyMs, keyProbe.gapMs, keyProbe.limit], [5_000, 600_000, 600_000, 3]);
});

// ---- the resident stage 1 (hub-run.mjs, the stage 0 stand-in) ----

const owner = { PF_STATION_AIHUB_DEFAULT: 'on', PF_STATION_OWNER_LOGIN: 'alice', PF_STATION_OWNER_NAME: 'Alice Example' };
const snapshotSteps = (name, schema = ['v0.3.0']) => [['aihub.db', 'snapshot store\n'], ['schema.json', JSON.stringify({ versions: schema })],
  ['user', 'usr_fixture1\n'], ['manifest.json', JSON.stringify({ schema })]].map(([file, value]) => ({ do: 'write', path: `aihub/snapshots/${name}/${file}`, value }));

test('aihub restore: the snapshot comes back under an enabled hub, the store moves aside, a newer snapshot changes nothing', { skip: skipHub }, async t => {
  const newer = '20261203T000000Z-enable-0.3.0-dev.9';
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, ...snapshotSteps(snapshot), ...snapshotSteps(newer, ['v0.3.0', 'v0.9.0']),
    { do: 'write', path: 'aihub/data/aihub.db', value: 'written later\n', append: true },
    { do: 'cli', args: ['aihub', 'restore', newer] }, { do: 'cli', args: ['aihub', 'status'] },
    { do: 'cli', args: ['aihub', 'restore', snapshot] }, { do: 'read', path: 'aihub/data/aihub.db' }, { do: 'stop' },
  ] });
  const [, refused, still, restored, store] = run.out;
  assert.deepEqual([refused.code, refused.stderr.at(-1)], [1, 'aihub-snapshot-newer'], run.diagnostics);
  assert.deepEqual([still.stdout.state, still.stdout.quarantine], ['running', undefined]);
  assert.equal(restored.code, 0, run.diagnostics);
  assert.equal(restored.stdout.state, 'running');
  assert.match(restored.stdout.aside, new RegExp(`^\\d{8}T\\d{6}Z-before-${snapshot.replaceAll('.', '\\.')}$`));
  assert.deepEqual(restored.stdout.quarantine.map(item => item.name), [restored.stdout.aside]);
  assert.equal(store.value, 'snapshot store\n');
  assert.equal(await readFile(join(run.hub, 'quarantine', restored.stdout.aside, 'aihub.db'), 'utf8'), 'store\nwritten later\n');
  await gone(join(run.hub, 'restore.json'));
  // The refused restore moved nothing (its hub started again as it was); the second one restored and started it.
  assert.deepEqual(commands(run).slice(5).filter(item => !item.startsWith('probe')),
    ['restore@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4', 'restore@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
});

test('aihub delete: busy refused; the data into quarantine, an empty store for the same admin, the switch kept; purge clears it',
  { skip: skipHub }, async t => {
    const run = await hubRun(t, { env: owner, plan: [
      { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, ...snapshotSteps(snapshot),
      { do: 'write', path: 'fixture.json', value: '{"work":{"pending":1,"running":0}}' }, { do: 'cli', args: ['aihub', 'delete'] },
      { do: 'write', path: 'fixture.json', value: '{}' }, { do: 'cli', args: ['aihub', 'delete'] },
      { do: 'read', path: 'aihub/data/aihub.db' }, { do: 'read', path: 'aihub/.issue/key' },
      { do: 'cli', args: ['aihub', 'stop'] }, { do: 'cli', args: ['aihub', 'delete'] }, { do: 'read', path: 'aihub/.issue/key' },
      { do: 'cli', args: ['aihub', 'purge', 'absent'] }, { do: 'cli', args: ['aihub', 'status'] },
      { do: 'cli', args: ['aihub', 'start'] }, { do: 'stop' },
    ] });
    const [, busy, deleted, store, keyAfter, stopped, again, keyStopped, badPurge, before, started] = run.out;
    assert.deepEqual([busy.code, busy.stderr.slice(-2)], [1, ['{"running":0,"pending":1}', 'aihub-busy']], run.diagnostics);
    assert.equal(deleted.code, 0, JSON.stringify(deleted));
    assert.match(deleted.stdout.aside, /^\d{8}T\d{6}Z-deleted$/);
    // D-2: it ran, it runs again — on an empty store with the same administrator, the new key bound.
    assert.deepEqual([deleted.stdout.state, deleted.stdout.admin.userId, deleted.stdout.snapshots], ['running', 'usr_fixture1', []]);
    assert.equal(store.value, 'store\n');
    assert.equal(keyAfter.value, null);
    const entry = join(run.hub, 'quarantine', deleted.stdout.aside);
    assert.deepEqual((await readdir(entry)).sort(), ['data', 'snapshots']);
    assert.deepEqual(await readdir(join(entry, 'snapshots')), [snapshot]);
    const inits = run.pf.filter(item => item.init).map(item => item.init.filter(arg => arg.startsWith('--user-id')));
    assert.deepEqual(inits, [[], ['--user-id=usr_fixture1'], ['--user-id=usr_fixture1']]);
    // D-2: stopped, it stays stopped; the key waits in .issue/ for the next start's binding.
    assert.equal(stopped.stdout.state, 'stopped');
    assert.deepEqual([again.code, again.stdout.state, again.stdout.enabled], [0, 'stopped', false]);
    assert.equal(keyStopped.value, `${issuedKey}\n`);
    assert.deepEqual([badPurge.code, badPurge.stderr.at(-1)], [1, 'aihub-quarantine-invalid']);
    assert.equal(before.stdout.quarantine.length, 2);
    assert.deepEqual([started.code, started.stdout.state], [0, 'running']);
    await gone(join(run.hub, '.issue'));
    // Nothing printed or logged carries the key (but this test's own reads of .issue/key).
    const answers = run.out.filter(item => !item.step.startsWith('read '));
    for (const text of [JSON.stringify(answers), run.diagnostics, await readFile(join(run.hub, 'aihub.log'), 'utf8')]) {
      assert.equal(text.includes(issuedKey), false);
    }
  });

// The data moved is the delete done: a start or init that fails afterwards leaves the hub failed with its reason, and the
// answer is still the delete's (its aside; the page marks it seen and shows the failure in the status).
test('a delete whose init fails afterwards answers the delete with its aside and the hub failed; a start recovers', { skip: skipHub }, async t => {
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, { do: 'write', path: 'fixture.json', value: '{"init":"fail"}' },
    { do: 'cli', args: ['aihub', 'delete'] }, { do: 'write', path: 'fixture.json', value: '{}' },
    { do: 'cli', args: ['aihub', 'start'] }, { do: 'stop' },
  ] });
  const [, deleted, started] = run.out;
  assert.equal(deleted.code, 0, JSON.stringify(deleted));
  assert.match(deleted.stdout.aside, /^\d{8}T\d{6}Z-deleted$/);
  assert.deepEqual([deleted.stdout.state, deleted.stdout.reason], ['failed', 'aihub-identity-failed']);
  assert.deepEqual(deleted.stdout.quarantine.map(item => item.name), [deleted.stdout.aside]);
  assert.deepEqual([started.code, started.stdout.state, started.stdout.admin.userId], [0, 'running', 'usr_fixture1'], JSON.stringify(started));
  assert.equal(run.pf.filter(item => item.init).at(-1).init.includes('--user-id=usr_fixture1'), true);
});

// Review J1/J2: a delete that cannot finish its renames — at the next start (a `.partial` whose rename fails), or in
// the action itself (a read-only quarantine) — holds the hub stopped with aihub-delete-unfinished instead of starting
// it on whatever is left (or showing 启动中 for ever); a start after the cause is gone finishes the delete.
test('a delete that cannot finish holds the hub with aihub-delete-unfinished until a start finishes it', { skip: skipHub }, async t => {
  const partial = '20261205T010203Z-deleted.partial';
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, { do: 'stop' },
    // the store moved in already, and a newer store at data/ since (what a dev.30 start between leaves): the rename fails
    { do: 'write', path: `aihub/quarantine/${partial}/data/aihub.db`, value: 'store\n' },
    { do: 'start' }, { do: 'cli', args: ['aihub', 'status'] },
    { do: 'rename', from: `aihub/quarantine/${partial}/data`, to: 'aihub/quarantine/20261205T010203Z-moved-by-hand' },
    { do: 'cli', args: ['aihub', 'start'] },
    { do: 'read-only', path: 'aihub/quarantine' }, { do: 'cli', args: ['aihub', 'delete'] }, { do: 'cli', args: ['aihub', 'status'] },
    { do: 'stop' },
  ] });
  const [, , held, started, refused, after] = run.out;
  assert.deepEqual([held.stdout.state, held.stdout.reason], ['failed', 'aihub-delete-unfinished'], run.diagnostics);
  assert.deepEqual([started.code, started.stdout.state], [0, 'running'], JSON.stringify(started));
  assert.deepEqual(await readdir(join(run.hub, 'quarantine', '20261205T010203Z-deleted')), ['data']);
  assert.deepEqual([refused.code, refused.stderr.at(-1)], [1, 'aihub-delete-unfinished'], JSON.stringify(refused));
  assert.deepEqual([after.stdout.state, after.stdout.reason], ['failed', 'aihub-delete-unfinished']);
  // The held start served nothing: the hub's processes are the first boot's and the start that finished the delete.
  assert.equal(commands(run).filter(item => item.startsWith('serve')).length, 2);
});

test('aihub purge removes the named quarantine entries for good and frees their space', { skip: skipHub }, async t => {
  // Three long names: one request line past dev.30's 512-byte bound of the control socket.
  const names = ['20261201T000000Z-before-a', '20261202T000000Z-deleted', '20261203T000000Z-0.3.0-dev.2-to-0.3.0-dev.3']
    .map(name => `${name}${'x'.repeat(150)}`);
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 },
    ...names.map(name => ({ do: 'write', path: `aihub/quarantine/${name}/aihub.db`, value: 'x'.repeat(8192) })),
    { do: 'cli', args: ['aihub', 'purge', ...names] }, { do: 'sleep', ms: 500 }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [, purged, after] = run.out;
  assert.equal(purged.code, 0, run.diagnostics);
  assert.equal(purged.stdout.quarantine, undefined);
  assert.deepEqual(await readdir(join(run.hub, 'trash')), []);
  // The empty quarantine directory itself is all du counts.
  assert.ok(after.stdout.usage.quarantineBytes < 65_536, JSON.stringify(after.stdout.usage));
  assert.match(run.diagnostics, /launcher aihub-purged/);
});

test('a hub that did not exit cleanly is checked before its next start; a damaged store is held until a restore', { skip: skipHub }, async t => {
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, { do: 'read', path: 'aihub/running.json' }, ...snapshotSteps(snapshot),
    { do: 'cli', args: ['aihub', 'stop'] }, { do: 'read', path: 'aihub/running.json' }, { do: 'cli', args: ['aihub', 'start'] },
    { do: 'kill-hub' }, { do: 'until', state: 'failed', ms: 3000 }, { do: 'until', state: 'running', ms: 20_000 },
    { do: 'kill-hub' }, { do: 'write', path: 'aihub/data/aihub.db', value: 'corrupt\n', append: true },
    { do: 'sleep', ms: 13_000 }, { do: 'cli', args: ['aihub', 'status'] },
    { do: 'cli', args: ['aihub', 'restore', snapshot] }, { do: 'stop' },
  ] });
  const [, marker, , unmarked, started, , back, held, restored] = run.out;
  assert.deepEqual(Object.keys(JSON.parse(marker.value)).sort(), ['release', 'startedAt'], run.diagnostics);
  assert.equal(unmarked.value, null);
  assert.equal(started.stdout.state, 'running');
  assert.equal(back.status.state, 'running');
  assert.deepEqual([held.stdout.state, held.stdout.reason], ['failed', 'aihub-integrity-failed'], JSON.stringify(held));
  assert.deepEqual([restored.code, restored.stdout.state], [0, 'running'], JSON.stringify(restored));
  // The clean stop's start ran no check; each start after a kill did, and the damaged store was never migrated or served.
  const after = commands(run).slice(commands(run).indexOf('rotate@v0.2.4') + 1).filter(item => !item.startsWith('probe'));
  assert.deepEqual(after, ['check@v0.2.4', 'serve@v0.2.4', 'quickcheck@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4', 'quickcheck@v0.2.4',
    'restore@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.match(run.diagnostics, /launcher aihub-check-ok[\s\S]*launcher aihub-integrity-failed/);
});

test('a key the hub refuses (401) is reissued for the same administrator and bound again; never while the Cell drains', { skip: skipHub }, async t => {
  const garbage = 'server = "http://localhost:8420"\nuser_id = "usr_fixture1"\napi_key = "not-the-key"\n';
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, { do: 'stop' },
    { do: 'write', path: 'fixture.json', value: '{"work":{"draining":true}}' },
    { do: 'write', path: 'polyforge-config/polyforge/cli.toml', value: garbage },
    { do: 'start' }, { do: 'sleep', ms: 8000 }, { do: 'stop' },
    { do: 'write', path: 'fixture.json', value: '{}' },
    { do: 'start' }, { do: 'wait-log', text: 'launcher aihub-key-reissue', ms: 15_000 },
    { do: 'until', state: 'running', ms: 20_000 }, { do: 'sleep', ms: 1000 },
    { do: 'read', path: 'polyforge-config/polyforge/cli.toml' }, { do: 'stop' },
  ] });
  const reissued = run.out.find(item => item.step === 'wait-log');
  assert.equal(reissued.found, true, run.diagnostics);
  const config = run.out.find(item => item.step === 'read polyforge-config/polyforge/cli.toml').value;
  assert.match(config, new RegExp(`^api_key = "${issuedKey}"$`, 'm'));
  // While the Cell drained (the second boot) nothing was probed; the third boot's probe was refused, one reissue (init
  // for usr_fixture1) and one binding followed.
  const serves = run.pf.flatMap((item, at) => item.serve ? [at] : []);
  assert.equal(serves.length, 4, JSON.stringify(run.pf));
  assert.deepEqual(run.pf.slice(serves[1], serves[2]).filter(item => item.probe), []);
  assert.deepEqual(run.pf.slice(serves[2], serves[3]).filter(item => item.probe || item.init).map(item => item.probe ?? 'init'),
    ['rejected', 'init']);
  const log = await readFile(join(run.hub, 'aihub.log'), 'utf8');
  assert.match(log, /hub-key: rejected \(AUTH-401\), reissue 1\/3/);
  assert.equal(run.pf.filter(item => item.init).at(-1).init.includes('--user-id=usr_fixture1'), true);
  const answers = run.out.filter(item => !item.step.startsWith('read '));
  for (const text of [JSON.stringify(answers), run.diagnostics, log]) assert.equal(text.includes(issuedKey), false);
});
