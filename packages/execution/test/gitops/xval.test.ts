import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { GitignoreContent, MaxBlobBytes, MaxTaskBlobBytes } from '../../src/gitops/layout.ts';
import { gitOut, mkHub, mustRun, renderPreReceiveHook, tempDir } from './helpers.ts';
import { CarrierAlerts, clone, commitPush, fetchTaskRef, type Opts } from '../../src/gitops/index.ts';

const pinned = {
  GIT_AUTHOR_NAME: 'pf-test',
  GIT_AUTHOR_EMAIL: 'pf-test@invalid',
  GIT_COMMITTER_NAME: 'pf-test',
  GIT_COMMITTER_EMAIL: 'pf-test@invalid',
  GIT_AUTHOR_DATE: '2026-12-04T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-12-04T00:00:00Z',
};

interface Answer {
  sha: string;
  pushed: boolean;
  err: string;
}

async function stepCommitPush(o: Opts, message: string): Promise<Answer> {
  const r = await commitPush(null, o, message);
  return { sha: r.sha, pushed: r.pushed, err: r.err?.message ?? '' };
}

async function stepClone(o: Opts): Promise<string> {
  try {
    await clone(null, o);
    return '';
  } catch (err) {
    return (err as Error).message;
  }
}

function gitPinned(...args: string[]): string {
  return mustRun('env', ...Object.entries(pinned).map(([k, v]) => `${k}=${v}`), 'git', ...args);
}

test('hub fixture matches EnsureBare config, HEAD, and pre-receive hook', { timeout: 60_000 }, (t) => {
  const root = tempDir(t);
  const cases = [
    { wi: 'wi_default', limits: {}, wantBlob: MaxBlobBytes, wantTaskBlob: MaxTaskBlobBytes },
    { wi: 'wi_small', limits: { maxBlob: 1 << 20, maxTaskBlob: 1 << 20 }, wantBlob: 1 << 20, wantTaskBlob: 1 << 20 },
    { wi: 'wi_equal', limits: { maxBlob: 16 << 20, maxTaskBlob: 16 << 20 }, wantBlob: 16 << 20, wantTaskBlob: 16 << 20 },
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

  assert.equal(await stepClone(o), '');
  fs.writeFileSync(path.join(o.capsuleDir, '.gitignore'), GitignoreContent);
  fs.mkdirSync(path.join(o.capsuleDir, 'runtime-state'), { recursive: true });
  fs.writeFileSync(path.join(o.capsuleDir, 'runtime-state', 'execution.json'), '{"v":1}\n');
  fs.mkdirSync(path.join(o.capsuleDir, 'artifacts'), { recursive: true });
  const bigBytes = Buffer.alloc(MaxBlobBytes + 1, 7);
  const bigPath = path.join(o.capsuleDir, 'artifacts', 'trace.bin');
  fs.writeFileSync(bigPath, bigBytes);
  fs.utimesSync(bigPath, 1764806400, 1764806400);

  const origin = path.join(base, 'origin', 'demo');
  gitPinned('init', '-q', '-b', 'main', origin);
  fs.writeFileSync(path.join(origin, 'hello.txt'), 'hello\n');
  gitPinned('-C', origin, 'add', '-A');
  gitPinned('-C', origin, 'commit', '-q', '-m', 'init');
  const originInitSha = gitOut('-C', origin, 'rev-parse', 'HEAD').trim();

  const repo = path.join(o.capsuleDir, 'repos', 'demo');
  gitPinned('clone', '-q', origin, repo);
  fs.writeFileSync(path.join(repo, 'work.txt'), 'agent work\n');
  gitPinned('-C', repo, 'add', '-A');
  gitPinned('-C', repo, 'commit', '-q', '-m', 'repo work');
  const repoCommit1 = gitOut('-C', repo, 'rev-parse', 'HEAD').trim();

  const v1 = await stepCommitPush(o, 'observe: execution v1');
  assert.equal(v1.err, '');
  assert.equal(v1.pushed, true);
  assert.match(v1.sha, /^[0-9a-f]{40}$/);

  fs.writeFileSync(path.join(o.capsuleDir, 'runtime-state', 'execution.json'), '{"v":2}\n');
  fs.writeFileSync(path.join(o.capsuleDir, 'artifacts', 'handoff.md'), '# handoff\n');
  fs.writeFileSync(path.join(repo, 'work.txt'), 'agent work, round 2\n');
  gitPinned('-C', repo, 'commit', '-q', '-a', '-m', 'repo work 2');
  const repoCommit2 = gitOut('-C', repo, 'rev-parse', 'HEAD').trim();

  const v2 = await stepCommitPush(o, 'observe: execution v2');
  assert.equal(v2.err, '');
  assert.equal(v2.pushed, true);
  assert.match(v2.sha, /^[0-9a-f]{40}$/);
  assert.notEqual(v2.sha, v1.sha);

  const clean = await stepCommitPush(o, 'observe: execution v3');
  assert.deepEqual(clean, { sha: v2.sha, pushed: true, err: '' });

  const head = mustRun('git', '--git-dir', o.gitDir, 'rev-parse', 'HEAD').trim();
  assert.equal(head, v2.sha);

  const restored = path.join(base, 'restored', 'demo');
  gitPinned('clone', '-q', origin, restored);
  const carrier = await fetchTaskRef(null, o, restored, 'demo');
  assert.equal(carrier, repoCommit2);
  assert.equal(gitOut('-C', restored, 'show', `${carrier}:hello.txt`), 'hello\n');
  assert.equal(gitOut('-C', restored, 'show', `${carrier}:work.txt`), 'agent work, round 2\n');

  const hubRefs = gitOut('--git-dir', hub, 'for-each-ref', '--format=%(refname) %(objectname)');
  assert.equal(hubRefs, `refs/heads/main ${v2.sha}\nrefs/pf-task/demo ${repoCommit2}\n`);

  const objectLines = gitOut('--git-dir', hub, 'cat-file', '--batch-all-objects', '--batch-check')
    .trim()
    .split('\n')
    .filter((line) => line !== '');
  const counts = { commit: 0, tree: 0, blob: 0 };
  const commitShas = new Set<string>();
  for (const line of objectLines) {
    const [sha, type, sizeStr] = line.split(' ');
    const size = Number(sizeStr);
    if (type === 'commit') {
      counts.commit++;
      commitShas.add(sha!);
    } else if (type === 'tree') {
      counts.tree++;
    } else if (type === 'blob') {
      counts.blob++;
      assert.ok(size <= MaxBlobBytes, `oversize blob ${sha} (${size}) reached hub`);
    } else {
      assert.fail(`unexpected object type ${type}`);
    }
  }
  assert.deepEqual(counts, { commit: 5, tree: 9, blob: 8 });
  assert.deepEqual(commitShas, new Set([originInitSha, repoCommit1, repoCommit2, v1.sha, v2.sha]));

  assert.equal(fs.readFileSync(path.join(hub, 'shallow'), 'utf8'), `${originInitSha}\n`);

  const expectedManifest =
    JSON.stringify(
      {
        limit: MaxBlobBytes,
        files: [
          {
            path: 'artifacts/trace.bin',
            size: MaxBlobBytes + 1,
            sha256: createHash('sha256').update(bigBytes).digest('hex'),
            modified: '2025-12-04T00:00:00Z',
          },
        ],
      },
      null,
      2,
    ) + '\n';
  assert.equal(fs.readFileSync(path.join(o.capsuleDir, 'artifacts', 'oversize.json'), 'utf8'), expectedManifest);

  const expectedFiles: Record<string, string> = {
    '.gitignore': GitignoreContent,
    'artifacts/handoff.md': '# handoff\n',
    'artifacts/oversize.json': expectedManifest,
    'runtime-state/execution.json': '{"v":2}\n',
  };
  const treeLines = gitOut('--git-dir', o.gitDir, 'ls-tree', '-r', '-l', 'HEAD')
    .trim()
    .split('\n');
  assert.equal(treeLines.length, 4);
  const treePaths = treeLines.map((line) => {
    assert.match(line, /^100644 blob [0-9a-f]{40}\s+\d+\t/);
    assert.doesNotMatch(line, /^160000 /);
    return line.split('\t')[1]!;
  });
  assert.deepEqual(treePaths, Object.keys(expectedFiles));
  for (const [rel, want] of Object.entries(expectedFiles)) {
    assert.equal(gitOut('--git-dir', hub, 'show', `main:${rel}`), want, rel);
  }
  assert.equal(gitOut('--git-dir', hub, 'show', `${v1.sha}:runtime-state/execution.json`), '{"v":1}\n');

  const capsuleLog = gitOut('--git-dir', o.gitDir, 'log', '--format=%H %P %an %ae %ad %cd %s', '--date=raw', 'HEAD');
  assert.equal(
    capsuleLog,
    `${v2.sha} ${v1.sha} pf-test pf-test@invalid 1796342400 +0000 1796342400 +0000 observe: execution v2\n` +
      `${v1.sha}  pf-test pf-test@invalid 1796342400 +0000 1796342400 +0000 observe: execution v1\n`,
  );

  const infoExclude = fs.readFileSync(path.join(o.gitDir, 'info', 'exclude'), 'utf8');
  assert.ok(
    infoExclude.endsWith(
      '\n.*.tmp\n' +
        "# pf-oversize:begin (daemon-owned: files over the capsule chain's blob limit, rebuilt before every commit)\n" +
        '/artifacts/trace.bin\n' +
        '# pf-oversize:end\n',
    ),
    infoExclude,
  );
});
