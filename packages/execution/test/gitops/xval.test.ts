import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gitOut, mkHub, mustRun, renderPreReceiveHook, tempDir } from './helpers.ts';
import { CarrierAlerts, clone, commitPush, fetchTaskRef, type Opts } from '../../src/gitops/index.ts';

const defaultMaxBlob = 16 * 1024 * 1024;
const defaultMaxTaskBlob = 100 * 1024 * 1024;
const gitignoreRules = '/repos/\n/artifacts/release-*/\n/artifacts/downloads/\n';

const pinned = {
  GIT_AUTHOR_NAME: 'pf-test',
  GIT_AUTHOR_EMAIL: 'pf-test@invalid',
  GIT_COMMITTER_NAME: 'pf-test',
  GIT_COMMITTER_EMAIL: 'pf-test@invalid',
  GIT_AUTHOR_DATE: '2026-12-04T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-12-04T00:00:00Z',
};

const wantV1 = '49a2b70453a32585baa31bede3b5e73a87e1b1b0';
const wantV2 = '5606ad69708a0f40c393dadabab5e91f2bedd9ae';
const wantCarrier = '5f56e38553bb832124a897a85c0b6ea9ed99e82d';
const wantShallow = '34eb989ce47290a211c4bf84a3c9d42ae5f94949\n';

const wantHubObjects = [
  '1eb5891c0a98c912bdf0e2aa2c0839503556ac0c tree 73',
  '2557d85696ab8135c5e955d71bd1a5825f69de2a tree 42',
  '34eb989ce47290a211c4bf84a3c9d42ae5f94949 commit 155',
  '49a2b70453a32585baa31bede3b5e73a87e1b1b0 commit 172',
  '5606ad69708a0f40c393dadabab5e91f2bedd9ae commit 220',
  '59cae28ac9eead4921c3aa9909e0ef5272399c37 blob 8',
  '5dd7e73ec3a500c8b44bd88636a7f643e887fd4b tree 114',
  '5f56e38553bb832124a897a85c0b6ea9ed99e82d commit 210',
  '60969fe0615940eebed8fcd18226e039dedcef40 blob 52',
  '971df834aad2c46dba00d879adc1b5733821a40b tree 41',
  '98176a023c5e9d2868f1ce7993deaac9344a72ca tree 114',
  'aaa96ced2d9a1c8e72c56b253a0e2fe78393feb7 tree 37',
  'b77fd56a02bc63ef2f42ca7d133e3266d47a61cf blob 20',
  'bb368f48dd623c3ff382a0cb5603d786088ee9ee tree 73',
  'c12348c705e0279055a5d4257ca34ac8b570ac69 blob 10',
  'c33108ec5a3d67734642a2504349b1db4371a7bd blob 240',
  'c7581b1c2593224698a77d034d9e1ced3da93643 tree 79',
  'ce013625030ba8dba906f756967f9e9ca394464a blob 6',
  'd908ae007e12e4d761af88c4597995a1f350d15b commit 208',
  'da81108d393f8d9890c2be5c3c1ad68dce5e41ee tree 42',
  'df40d9676aa7f91cc56d0ca74fc31864b25c9169 blob 8',
  'f5acaa7b64d88b636697f0eeffe9b2b94c9a9861 blob 11',
];

const wantCapsuleTree = [
  '100644 blob 60969fe0615940eebed8fcd18226e039dedcef40      52\t.gitignore',
  '100644 blob c12348c705e0279055a5d4257ca34ac8b570ac69      10\tartifacts/handoff.md',
  '100644 blob c33108ec5a3d67734642a2504349b1db4371a7bd     240\tartifacts/oversize.json',
  '100644 blob df40d9676aa7f91cc56d0ca74fc31864b25c9169       8\truntime-state/execution.json',
  '',
].join('\n');

const wantManifest =
  JSON.stringify(
    {
      limit: defaultMaxBlob,
      files: [
        {
          path: 'artifacts/trace.bin',
          size: defaultMaxBlob + 1,
          sha256: 'a74b58f88fb5aec9422f46d00a6c017940900dae979637dbe171e1170772b4c9',
          modified: '2025-12-04T00:00:00Z',
        },
      ],
    },
    null,
    2,
  ) + '\n';

function gitPinned(...args: string[]): string {
  return mustRun('env', ...Object.entries(pinned).map(([k, v]) => `${k}=${v}`), 'git', ...args);
}

test('hub fixture matches EnsureBare config, HEAD, and pre-receive hook', { timeout: 60_000 }, (t) => {
  const root = tempDir(t);
  const cases = [
    { wi: 'wi_default', limits: {}, wantBlob: defaultMaxBlob, wantTaskBlob: defaultMaxTaskBlob },
    { wi: 'wi_small', limits: { maxBlob: 1 << 20, maxTaskBlob: 1 << 20 }, wantBlob: 1 << 20, wantTaskBlob: 1 << 20 },
    { wi: 'wi_equal', limits: { maxBlob: defaultMaxBlob, maxTaskBlob: defaultMaxBlob }, wantBlob: defaultMaxBlob, wantTaskBlob: defaultMaxBlob },
  ];
  for (const c of cases) {
    const hub = mkHub(path.join(root, c.wi), c.wi, c.limits);
    assert.equal(gitOut('--git-dir', hub, 'rev-parse', '--is-bare-repository').trim(), 'true');
    assert.equal(gitOut('--git-dir', hub, 'config', '--get', 'core.hooksPath').trim(), 'hooks');
    assert.equal(gitOut('--git-dir', hub, 'config', '--get', 'receive.shallowUpdate').trim(), 'true');
    assert.equal(gitOut('--git-dir', hub, 'symbolic-ref', 'HEAD').trim(), 'refs/heads/main');
    const hookPath = path.join(hub, 'hooks', 'pre-receive');
    assert.equal(fs.statSync(hookPath).mode & 0o777, 0o755);
    const body = fs.readFileSync(hookPath, 'utf8');
    assert.equal(body, renderPreReceiveHook(c.wantBlob, c.wantTaskBlob));
    assert.ok(body.includes(`MAXBLOB="\${GIT_PF_MAX_BLOB:-${c.wantBlob}}"`));
    assert.ok(body.includes(`MAXTASKBLOB="\${GIT_PF_MAX_TASK_BLOB:-${c.wantTaskBlob}}"`));
    assert.ok(body.includes("'%(objecttype) %(objectsize) %(objectname)'"));
    assert.ok(!body.includes('%%('));
  }
});

test('capsule chain publish, oversize exclusion, shallow carrier push, and restore produce exact refs, objects, log, and file bytes', { timeout: 300_000 }, async (t) => {
  const saved = { ...process.env };
  Object.assign(process.env, pinned);
  t.after(() => {
    for (const k of Object.keys(pinned)) {
      if (k in saved) process.env[k] = saved[k];
      else delete process.env[k];
    }
  });

  const base = tempDir(t);
  const wi = 'wi_xval';
  const hub = mkHub(path.join(base, 'hub'), wi);
  const o: Opts = {
    workItemID: wi,
    capsuleDir: path.join(base, 'capsules', wi),
    gitDir: path.join(base, 'data', 'git', wi + '.git'),
    remoteURL: 'file://' + hub,
    username: wi,
    secret: 'push-secret',
    carrierAlerts: new CarrierAlerts(),
  };

  await clone(null, o);
  const initialExclude = fs.readFileSync(path.join(o.gitDir, 'info', 'exclude'), 'utf8');

  fs.writeFileSync(path.join(o.capsuleDir, '.gitignore'), gitignoreRules);
  fs.mkdirSync(path.join(o.capsuleDir, 'runtime-state'), { recursive: true });
  fs.writeFileSync(path.join(o.capsuleDir, 'runtime-state', 'execution.json'), '{"v":1}\n');
  fs.mkdirSync(path.join(o.capsuleDir, 'artifacts'), { recursive: true });
  const bigPath = path.join(o.capsuleDir, 'artifacts', 'trace.bin');
  fs.writeFileSync(bigPath, Buffer.alloc(defaultMaxBlob + 1, 7));
  fs.utimesSync(bigPath, 1764806400, 1764806400);

  const origin = path.join(base, 'origin', 'demo');
  gitPinned('init', '-q', '-b', 'main', origin);
  fs.writeFileSync(path.join(origin, 'hello.txt'), 'hello\n');
  gitPinned('-C', origin, 'add', '-A');
  gitPinned('-C', origin, 'commit', '-q', '-m', 'init');

  const repo = path.join(o.capsuleDir, 'repos', 'demo');
  gitPinned('clone', '-q', origin, repo);
  fs.writeFileSync(path.join(repo, 'work.txt'), 'agent work\n');
  gitPinned('-C', repo, 'add', '-A');
  gitPinned('-C', repo, 'commit', '-q', '-m', 'repo work');

  const v1 = await commitPush(null, o, 'observe: execution v1');
  assert.deepEqual({ sha: v1.sha, pushed: v1.pushed, err: v1.err?.message ?? '' }, { sha: wantV1, pushed: true, err: '' });

  fs.writeFileSync(path.join(o.capsuleDir, 'runtime-state', 'execution.json'), '{"v":2}\n');
  fs.writeFileSync(path.join(o.capsuleDir, 'artifacts', 'handoff.md'), '# handoff\n');
  fs.writeFileSync(path.join(repo, 'work.txt'), 'agent work, round 2\n');
  gitPinned('-C', repo, 'commit', '-q', '-a', '-m', 'repo work 2');

  const v2 = await commitPush(null, o, 'observe: execution v2');
  assert.deepEqual({ sha: v2.sha, pushed: v2.pushed, err: v2.err?.message ?? '' }, { sha: wantV2, pushed: true, err: '' });

  const clean = await commitPush(null, o, 'observe: execution v3');
  assert.deepEqual({ sha: clean.sha, pushed: clean.pushed, err: clean.err?.message ?? '' }, { sha: wantV2, pushed: true, err: '' });

  assert.equal(mustRun('git', '--git-dir', o.gitDir, 'rev-parse', 'HEAD').trim(), wantV2);

  const restored = path.join(base, 'restored', 'demo');
  gitPinned('clone', '-q', origin, restored);
  const carrier = await fetchTaskRef(null, o, restored, 'demo');
  assert.equal(carrier, wantCarrier);
  assert.equal(gitOut('-C', restored, 'show', `${carrier}:hello.txt`), 'hello\n');
  assert.equal(gitOut('-C', restored, 'show', `${carrier}:work.txt`), 'agent work, round 2\n');

  assert.equal(
    gitOut('--git-dir', hub, 'for-each-ref', '--format=%(refname) %(objectname)'),
    `refs/heads/main ${wantV2}\nrefs/pf-task/demo ${wantCarrier}\n`,
  );

  const hubObjects = gitOut('--git-dir', hub, 'cat-file', '--batch-all-objects', '--batch-check')
    .trim()
    .split('\n')
    .sort();
  assert.deepEqual(hubObjects, wantHubObjects);

  assert.equal(fs.readFileSync(path.join(hub, 'shallow'), 'utf8'), wantShallow);
  assert.equal(gitOut('--git-dir', o.gitDir, 'ls-tree', '-r', '-l', 'HEAD'), wantCapsuleTree);
  assert.equal(
    gitOut('--git-dir', o.gitDir, 'log', '--format=%H %P %an %ae %ad %cd %s', '--date=raw', 'HEAD'),
    `${wantV2} ${wantV1} pf-test pf-test@invalid 1796342400 +0000 1796342400 +0000 observe: execution v2\n` +
      `${wantV1}  pf-test pf-test@invalid 1796342400 +0000 1796342400 +0000 observe: execution v1\n`,
  );

  assert.equal(
    fs.readFileSync(path.join(o.gitDir, 'info', 'exclude'), 'utf8'),
    initialExclude +
      '.*.tmp\n' +
      "# pf-oversize:begin (daemon-owned: files over the capsule chain's blob limit, rebuilt before every commit)\n" +
      '/artifacts/trace.bin\n' +
      '# pf-oversize:end\n',
  );
  assert.equal(fs.readFileSync(path.join(o.capsuleDir, 'artifacts', 'oversize.json'), 'utf8'), wantManifest);
  assert.equal(gitOut('--git-dir', hub, 'show', 'main:.gitignore'), gitignoreRules);
  assert.equal(gitOut('--git-dir', hub, 'show', 'main:artifacts/handoff.md'), '# handoff\n');
  assert.equal(gitOut('--git-dir', hub, 'show', 'main:runtime-state/execution.json'), '{"v":2}\n');
});
