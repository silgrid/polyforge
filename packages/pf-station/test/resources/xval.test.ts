// xval.test.ts — gate G4 for the submit queue and the daemon-state file (polyforge#286 dev.29 E4): the Go daemon's own
// queue code (conformance/go/e4xval, built GOWORK=off with -tags e4xval and an overlay that exports it; webui's
// go:embed stubbed) and the TS port read each other's files and rewrite them to the same bytes. The Go tool runs with
// a scrubbed environment (HOME in a temp dir); TZ=Asia/Shanghai makes Go stamp +08:00 times with nanoseconds.

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JobQueue,
  ModeCtl,
  OriginAuto,
  daemonStateFile,
  loadDaemonState,
  loadPersistedQueue,
  originIdentity,
  persistDaemonState,
  persistQueue,
  queuePath,
  replaySubmitQueue,
  type ModesCell,
  type QEntry,
} from '@polyforge/pf-station/resources';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const T = { timeout: 120_000 };
const goSkip = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0 ? false : 'go is not on PATH: the Go side cannot be built';

const scratch = mkdtempSync(join(tmpdir(), 'e4-xval-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
let tool = '';

before(() => {
  if (goSkip) return;
  const stub = join(scratch, 'embed_stub.go');
  writeFileSync(stub, 'package webui\n\nimport (\n\t"io/fs"\n\t"testing/fstest"\n)\n\nfunc Dist() (fs.FS, error) {\n\treturn fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("stub")}}, nil\n}\n');
  const overlay = join(scratch, 'overlay.json');
  writeFileSync(
    overlay,
    JSON.stringify({
      Replace: {
        [resolve(repoRoot, 'webui', 'embed.go')]: stub,
        [resolve(repoRoot, 'internal', 'polyforge', 'daemon', 'zz_e4xval_export.go')]: resolve(repoRoot, 'conformance', 'go', 'e4xval', 'daemon_export.go.in'),
      },
    }),
  );
  tool = join(scratch, 'e4xval');
  const r = spawnSync('go', ['build', '-tags', 'e4xval', '-overlay', overlay, '-o', tool, './conformance/go/e4xval'], {
    cwd: repoRoot,
    env: { ...process.env, GOWORK: 'off' },
    encoding: 'utf8',
    timeout: 600_000,
  });
  assert.equal(r.status, 0, `go build e4xval: ${r.stderr}`);
});

type GoEntry = { work_item_id: string; priority?: string; enqueued_at: string; models?: string[]; submitted_at: string; origin: { kind: string; owner?: string } };
type GoResult = { op: string; err?: string; entries?: GoEntry[]; entry?: GoEntry; auto: boolean; outputs?: string[] };

function goRun(dataDir: string, steps: Record<string, unknown>[], max = 64): GoResult[] {
  const home = mkdtempSync(join(scratch, 'home-'));
  const r = spawnSync(tool, [], {
    input: JSON.stringify({ data_dir: dataDir, max, steps }),
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: home, TZ: 'Asia/Shanghai' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(r.status, 0, `e4xval: ${r.stderr}`);
  return JSON.parse(r.stdout) as GoResult[];
}

/** A TS entry as Go's qEntry JSON names it (the backoff is not part of the shape). */
function goShape(e: QEntry): GoEntry {
  return {
    work_item_id: e.workItemID,
    ...(e.priority !== '' ? { priority: e.priority } : {}),
    enqueued_at: e.enqueuedAt,
    ...(e.models !== null && e.models.length > 0 ? { models: e.models } : {}),
    submitted_at: e.submittedAt,
    origin: { kind: e.origin.kind, ...(e.origin.owner ? { owner: e.origin.owner } : {}) },
  };
}

function dataDir(): string {
  return mkdtempSync(join(scratch, 'data-'));
}

function cell(dir: string, auto: boolean): ModesCell {
  const q = new JobQueue(64, () => new Set());
  q.persist = (es) => persistQueue(dir, es);
  const modes = new ModeCtl();
  modes.setAuto(auto);
  return { dataDir: dir, modes, q, rt: { info: () => null }, obs: null, log: () => {} };
}

function takeAll(q: JobQueue): string[] {
  const out: string[] = [];
  for (let e = q.take(); e !== null; e = q.take()) out.push(e.workItemID);
  return out;
}

const goEnqueues = [
  { op: 'enqueue', entry: { work_item_id: 'wi_low', priority: 'low', origin: { kind: 'chat' } } },
  { op: 'enqueue', entry: { work_item_id: 'wi_auto1', origin: { kind: 'auto' } } },
  { op: 'enqueue', entry: { work_item_id: 'wi_chat', priority: 'normal', models: ['m-a', 'm-b'], origin: { kind: 'chat', owner: 'usr_1' } } },
  { op: 'enqueue', entry: { work_item_id: 'wi_high', priority: 'high', origin: { kind: 'chat', owner: 'usr_2' } } },
  { op: 'enqueue', entry: { work_item_id: 'wi_auto2', priority: 'urgent', origin: { kind: 'auto' } } },
];

test('G4 Go writes → TS reads: entries, take order, and the replay rewrite byte for byte (auto on and off)', { ...T, skip: goSkip }, async () => {
  const goDir = dataDir();
  const ans = goRun(goDir, [...goEnqueues, { op: 'take' }, { op: 'load_queue' }]);
  assert.equal(ans[5]!.entry!.work_item_id, 'wi_auto2');
  const goView = ans[6]!.entries!;
  assert.match(goView[0]!.enqueued_at, /\.\d+\+08:00$/);
  const tsView = await loadPersistedQueue({ dataDir: goDir });
  assert.deepEqual(tsView.map(goShape), goView);
  for (const auto of [true, false]) {
    const a = dataDir();
    const b = dataDir();
    copyFileSync(queuePath(goDir), queuePath(a));
    copyFileSync(queuePath(goDir), queuePath(b));
    const steps = auto ? [{ op: 'set_auto', auto: true }, { op: 'replay' }] : [{ op: 'replay' }];
    const goReplay = goRun(a, steps).at(-1)!.entries ?? [];
    const c = cell(b, auto);
    await replaySubmitQueue(c);
    assert.equal(readFileSync(queuePath(b), 'utf8'), readFileSync(queuePath(a), 'utf8'), `replay rewrite (auto ${auto})`);
    const order = takeAll(c.q);
    assert.deepEqual([...order].sort(), goReplay.map((e) => e.work_item_id).sort());
    // the take order Go's queue answers over the same file
    const goTakes = goRun(a, [...steps.slice(0, -1), { op: 'replay' }, ...Array.from({ length: 6 }, () => ({ op: 'take' }))])
      .filter((r) => r.op === 'take' && r.entry)
      .map((r) => r.entry!.work_item_id);
    assert.deepEqual(order, goTakes, `take order (auto ${auto})`);
  }
});

test('G4 TS writes → Go reads: entries, replay and take order', { ...T, skip: goSkip }, async () => {
  const dir = dataDir();
  const c = cell(dir, true);
  await c.q.enqueue({ workItemID: 'wi_t1', priority: 'low', origin: { kind: 'chat' } });
  await c.q.enqueue({ workItemID: 'wi_t2', models: ['x/y'], origin: { kind: 'chat', owner: 'usr_9' } });
  await c.q.enqueue({ workItemID: 'wi_t3', priority: 'urgent', origin: { kind: OriginAuto } });
  await c.q.enqueue({ workItemID: 'wi_t4', priority: 'high', origin: { kind: 'chat' }, enqueuedAt: '2026-12-04T19:00:00.123456789+08:00' });
  assert.equal(c.q.take()?.workItemID, 'wi_t3');
  await c.q.settle('wi_t3');
  assert.equal(c.q.take()?.workItemID, 'wi_t4'); // in flight: stays in the file
  const goView = goRun(dir, [{ op: 'load_queue' }])[0]!.entries!;
  assert.deepEqual(goView, (await loadPersistedQueue({ dataDir: dir })).map(goShape));
  assert.deepEqual(goView.map((e) => e.work_item_id), ['wi_t1', 'wi_t2', 'wi_t4']);
  assert.equal(goView[2]!.enqueued_at, '2026-12-04T19:00:00.123456789+08:00');
  // Go's replay rewrites the TS file to the bytes TS's replay writes
  const a = dataDir();
  const b = dataDir();
  copyFileSync(queuePath(dir), queuePath(a));
  copyFileSync(queuePath(dir), queuePath(b));
  const goTakes = goRun(a, [{ op: 'set_auto', auto: true }, { op: 'replay' }, ...Array.from({ length: 4 }, () => ({ op: 'take' }))])
    .filter((r) => r.op === 'take' && r.entry)
    .map((r) => r.entry!.work_item_id);
  const tc = cell(b, true);
  await replaySubmitQueue(tc);
  assert.equal(readFileSync(queuePath(b), 'utf8'), readFileSync(queuePath(a), 'utf8'));
  assert.deepEqual(takeAll(tc.q), goTakes);
});

test('G4 the auto-off purge writes the bytes Go writes', { ...T, skip: goSkip }, async () => {
  const goDir = dataDir();
  goRun(goDir, goEnqueues);
  const a = dataDir();
  const b = dataDir();
  copyFileSync(queuePath(goDir), queuePath(a));
  copyFileSync(queuePath(goDir), queuePath(b));
  const goPurged = goRun(a, [{ op: 'set_auto', auto: true }, { op: 'replay' }, { op: 'purge_auto' }])[2]!.entries!.map((e) => e.work_item_id);
  const c = cell(b, true);
  await replaySubmitQueue(c);
  const dropped = await c.q.purgeOrigin(OriginAuto);
  assert.deepEqual(dropped.map((e) => e.workItemID), goPurged);
  assert.equal(readFileSync(queuePath(b), 'utf8'), readFileSync(queuePath(a), 'utf8'));
});

test('G4 an unparsable queue file: both set it aside as .corrupt and rewrite the same empty queue', { ...T, skip: goSkip }, async () => {
  const a = dataDir();
  const b = dataDir();
  for (const d of [a, b]) writeFileSync(queuePath(d), '{"version":1,"entries":[{"work_item_id":"wi_x","enqueued_at":"yesterday"}]}');
  goRun(a, [{ op: 'replay' }]);
  await replaySubmitQueue(cell(b, false));
  for (const d of [a, b]) assert.ok(existsSync(queuePath(d) + '.corrupt'));
  assert.equal(readFileSync(queuePath(b), 'utf8'), readFileSync(queuePath(a), 'utf8'));
});

test('G4 daemon-state.json: the same bytes both ways, and each reads the other', { ...T, skip: goSkip }, async () => {
  const a = dataDir();
  const b = dataDir();
  goRun(a, [{ op: 'set_auto', auto: true }, { op: 'persist_state' }]);
  const m = new ModeCtl();
  m.setAuto(true);
  await persistDaemonState({ dataDir: b, modes: m });
  assert.equal(readFileSync(join(b, daemonStateFile), 'utf8'), readFileSync(join(a, daemonStateFile), 'utf8'));
  const back = new ModeCtl();
  await loadDaemonState({ dataDir: a, modes: back });
  assert.equal(back.auto(), true);
  assert.equal(goRun(b, [{ op: 'load_state' }])[0]!.auto, true);
  // a file with a key the state never had (the cap) loads in both; a broken one refuses in both
  writeFileSync(join(b, daemonStateFile), '{"version":1,"auto":true,"max_concurrent_jobs":3}');
  assert.deepEqual(goRun(b, [{ op: 'load_state' }])[0], { op: 'load_state', auto: true });
  writeFileSync(join(b, daemonStateFile), '{"auto":"yes"}');
  assert.match(goRun(b, [{ op: 'load_state' }])[0]!.err ?? '', /^daemon: daemon-state\.json unparsable: /);
  await assert.rejects(loadDaemonState({ dataDir: b, modes: new ModeCtl() }), /^WrappedError: daemon: daemon-state\.json unparsable: /);
});

test('G4 originIdentity answers what Go\'s answers', { ...T, skip: goSkip }, () => {
  const inputs = [
    'https://GitHub.com/O/App.git',
    'https://github.com/o/app/',
    'http://user:pw@host.example:8080/a/b.git',
    'ssh://git@github.com:22/o/app.git',
    'ssh://git@[::1]:22/o/app.git',
    'git://host/o/app',
    'git@github.com:o/app.git',
    'host:path/to/repo',
    'file:///srv/git/app.git',
    'file://localhost/srv/git/app.git',
    'FILE:///Srv/App.git',
    '/srv/git/./app.git/',
    './rel/../app.git',
    'https://host/a%20b/c.git',
    'https://host/a%zzb/c.git',
    'https://host:abc/o/app',
    'a b://x/y',
    'a/b://x/y',
    '  https://h/o/a.git  ',
    '',
    '/',
    'C:/repo.git',
  ];
  const go = goRun(dataDir(), [{ op: 'origin_identity', inputs }])[0]!.outputs!;
  assert.deepEqual(inputs.map(originIdentity), go);
});
