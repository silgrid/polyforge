// workitems.test.ts — GET /task/work-items (a running task's project's work items, for the analysis to compare its
// ticket against) and the default-branch clones an analysis task's prompt names. Every expected row is derived from
// the tickets the case files, never read back from the route.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { T, World, waitFor } from './fixtures.ts';
import { prepareHeadClones } from '../../src/analysis/head_clone.ts';

const day = 24 * 3600_000;
const ago = (days: number) => new Date(Date.now() - days * day).toISOString();

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', '-c', 'init.defaultBranch=main', ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: dir, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

const analysisOf = (paths: string) => ['## 分析', '', '### 1. 改动范围', '', '估算：app 新增 0 个文件、修改 1 个文件、单元 1 个', '组件：1 个（app:core）', '底层：否（x）', '涉及路径：' + paths, ''].join('\n');

/** A running analysis task of wi in w (its runner held at the gate) and its task id. */
async function runningTask(w: World, wi = 'wi_self'): Promise<string> {
  return w.analysisTask(wi);
}

test('only a running task token reads it: the user face and a step token are refused, a finished task too', T, async () => {
  const w = await new World().start();
  try {
    const id = await runningTask(w);
    assert.equal((await w.req('GET', '/task/work-items')).code, 403);
    assert.equal((await w.req('GET', '/task/work-items', '', w.stepIdentity('wi_self'))).code, 403);
    assert.equal((await w.req('GET', '/task/work-items', '', w.taskIdentity('task_gone'))).code, 404);
    assert.equal((await w.req('GET', '/task/work-items', '', w.taskIdentity(id, 'wi_self'))).code, 200);
  } finally {
    await w.dispose();
  }
});

test('the window: unfinished work items and those finished in the last 30 days, the own ticket and other projects left out', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_b', 'body\n\n' + analysisOf('app:src/core/a.ts, app:src/core/b.ts'), {
      slug: 'proj#2', status: 'ready', goal: 'core change', attrs: { components: ['app:core'], foundational: true },
    });
    w.hub.ticket('wi_c', 'recent', { slug: 'proj#3', status: 'done', closedAt: ago(5) });
    w.hub.ticket('wi_d', 'the old parser rewrite', { slug: 'proj#4', status: 'done', closedAt: ago(60) });
    w.hub.ticket('wi_e', 'gone', { slug: 'proj#5', status: 'canceled', closedAt: ago(1) });
    w.hub.ticket('wi_x', 'elsewhere', { slug: 'other#1', project: 'other', status: 'ready' });
    const id = await runningTask(w);
    const r = await w.req('GET', '/task/work-items', '', w.taskIdentity(id, 'wi_self'));
    assert.equal(r.code, 200, r.body);
    assert.equal(r.json.project, 'proj');
    assert.equal(r.json.last_release_at, '');
    assert.deepEqual(w.hub.calls.filter(c => c.path.startsWith('/api/v1/work-items?')).map(c => c.path), [
      '/api/v1/work-items?project=proj&limit=1000', '/api/v1/work-items?project=proj&limit=1000&after=2',
      '/api/v1/work-items?project=proj&limit=1000&after=4',
    ]);
    assert.ok(Math.abs(Date.parse(r.json.since) - (Date.now() - 30 * day)) < 60_000, r.json.since);
    assert.deepEqual(r.json.items.map((i: { slug: string }) => i.slug).sort(), ['proj#2', 'proj#3']);
    const b = r.json.items.find((i: { slug: string }) => i.slug === 'proj#2');
    assert.deepEqual(
      { goal: b.goal, status: b.status, components: b.components, foundational: b.foundational, paths: b.paths, local: b.local },
      { goal: 'core change', status: 'ready', components: ['app:core'], foundational: true, paths: ['app:src/core/a.ts', 'app:src/core/b.ts'], local: undefined },
    );
    const c = r.json.items.find((i: { slug: string }) => i.slug === 'proj#3');
    assert.deepEqual({ components: c.components, foundational: c.foundational, paths: c.paths }, { components: null, foundational: null, paths: [] });
    // q searches the finished work items before the window only
    const s = await w.req('GET', '/task/work-items?q=PARSER', '', w.taskIdentity(id, 'wi_self'));
    assert.deepEqual(s.json.items.map((i: { slug: string }) => i.slug), ['proj#4']);
    const none = await w.req('GET', '/task/work-items?q=recent', '', w.taskIdentity(id, 'wi_self'));
    assert.deepEqual(none.json.items, []);
  } finally {
    await w.dispose();
  }
});

test('a release older than 30 days moves the window back to it', T, async () => {
  const w = await new World().start();
  try {
    const rel = ago(90);
    w.hub.ticket('wi_r', 'v1', { slug: 'proj#1', status: 'done', closedAt: rel, attrs: { release: { milestone: 'v1' } } });
    w.hub.ticket('wi_d', 'old', { slug: 'proj#4', status: 'done', closedAt: ago(60) });
    w.hub.ticket('wi_o', 'older', { slug: 'proj#0', status: 'done', closedAt: ago(120) });
    const id = await runningTask(w);
    const r = await w.req('GET', '/task/work-items', '', w.taskIdentity(id, 'wi_self'));
    assert.equal(r.json.last_release_at, rel);
    assert.equal(r.json.since, rel);
    assert.deepEqual(r.json.items.map((i: { slug: string }) => i.slug).sort(), ['proj#1', 'proj#4']);
  } finally {
    await w.dispose();
  }
});

test('a work item this Cell runs carries its capsule step and the files its repos changed since the checkout', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_run', 'running', { slug: 'proj#7', status: 'running' });
    w.hub.ticket('wi_elsewhere', 'running on another machine', { slug: 'proj#8', status: 'running' });
    w.jobs.add('wi_run');
    const cap = join(w.dataDir, 'runs', 'wi_run');
    const repo = join(cap, 'repos', 'app');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    writeFileSync(join(repo, 'b.txt'), 'b\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    const base = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(join(repo, 'a.txt'), 'a2\n');
    git(repo, 'commit', '-qam', 'step work');
    writeFileSync(join(repo, 'b.txt'), 'b2\n');
    writeFileSync(join(cap, 'run.json'), JSON.stringify({ wi: 'wi_run', step: 'build', lane: { repos: [{ name: 'app', dir: repo, base }] } }));
    const id = await runningTask(w);
    const r = await w.req('GET', '/task/work-items', '', w.taskIdentity(id, 'wi_self'));
    const run = r.json.items.find((i: { slug: string }) => i.slug === 'proj#7');
    assert.deepEqual(run.local, { current_step: 'build', changed: ['app:a.txt', 'app:b.txt'] });
    assert.equal(r.json.items.find((i: { slug: string }) => i.slug === 'proj#8').local, undefined);
  } finally {
    await w.dispose();
  }
});

test('an analysis task is prompted with a clone of the default branch head in its scratch, not the workspace branch', T, async () => {
  const w = await new World().start();
  try {
    const up = join(w.root, 'upstream');
    mkdirSync(up);
    git(up, 'init', '-q');
    writeFileSync(join(up, 'f.txt'), 'main\n');
    git(up, 'add', '.');
    git(up, 'commit', '-qm', 'main head');
    const mainHead = git(up, 'rev-parse', 'HEAD');
    mkdirSync(join(w.ws, '.repo'), { recursive: true });
    git(join(w.ws, '.repo'), 'clone', '-q', up, 'app');
    const local = join(w.ws, '.repo', 'app');
    git(local, 'checkout', '-qb', 'feature');
    writeFileSync(join(local, 'f.txt'), 'feature\n');
    git(local, 'commit', '-qam', 'feature work');
    w.hub.projectRepos.set('proj', ['app']);
    const id = await runningTask(w);
    const dir = join(w.ws, 'scratch', 'tasks', id, 'head', 'app');
    await waitFor('the prompt', () => w.runner.specOf(id) !== undefined);
    const prompt = w.runner.specOf(id)!.prompt;
    assert.ok(prompt.includes('# 默认分支的只读副本'), prompt.slice(-800));
    assert.ok(prompt.includes(`\`${dir}\`（main @ ${mainHead.slice(0, 12)}）`), prompt.slice(-800));
    assert.ok(prompt.indexOf('# 默认分支的只读副本') < prompt.indexOf('# 工单'), 'the clones come before the ticket');
    assert.equal(git(dir, 'rev-parse', 'HEAD'), mainHead);
    assert.equal(git(local, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature', 'the workspace clone is untouched');
  } finally {
    await w.dispose();
  }
});

test('refresh head: a new analysis clone follows the remote default branch and leaves the workspace clone alone', T, async () => {
  const w = await new World().start();
  try {
    const up = join(w.root, 'upstream');
    mkdirSync(up);
    git(up, 'init', '-q');
    writeFileSync(join(up, 'f.txt'), 'main A\n');
    git(up, 'add', '.');
    git(up, 'commit', '-qm', 'main A');
    const a = git(up, 'rev-parse', 'HEAD');
    mkdirSync(join(w.ws, '.repo'), { recursive: true });
    git(join(w.ws, '.repo'), 'clone', '-q', up, 'app');
    const local = join(w.ws, '.repo', 'app');
    git(local, 'checkout', '-qb', 'feature');
    writeFileSync(join(local, 'f.txt'), 'feature F\n');
    git(local, 'commit', '-qam', 'feature F');
    const feature = git(local, 'rev-parse', 'HEAD');
    // uncommitted work in the workspace clone must survive the refresh untouched
    writeFileSync(join(local, 'f.txt'), 'dirty worktree\n');
    writeFileSync(join(local, 'untracked.txt'), 'keep me\n');
    const before = {
      branch: git(local, 'symbolic-ref', '--short', 'HEAD'),
      head: git(local, 'rev-parse', 'HEAD'),
      roots: git(local, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
      index: git(local, 'ls-files', '--stage'),
      status: git(local, 'status', '--porcelain=v1'),
      dirty: readFileSync(join(local, 'f.txt'), 'utf8'),
      untracked: readFileSync(join(local, 'untracked.txt'), 'utf8'),
      originHead: git(local, 'symbolic-ref', 'refs/remotes/origin/HEAD'),
    };
    writeFileSync(join(up, 'f.txt'), 'main B\n');
    git(up, 'commit', '-qam', 'main B');
    const b = git(up, 'rev-parse', 'HEAD');
    assert.notEqual(b, a);
    w.hub.projectRepos.set('proj', ['app']);
    const id = await runningTask(w);
    const dir = join(w.ws, 'scratch', 'tasks', id, 'head', 'app');
    await waitFor('the prompt', () => w.runner.specOf(id) !== undefined);
    const prompt = w.runner.specOf(id)!.prompt;
    const appLine = prompt.split('\n').find((l) => l.startsWith('- `app`')) ?? '';
    assert.ok(appLine.includes(`（main @ ${b.slice(0, 12)}）`), prompt.slice(-800));
    assert.ok(!appLine.includes('未能刷新'), appLine);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), b);
    assert.notEqual(git(dir, 'rev-parse', 'HEAD'), a);
    assert.notEqual(git(dir, 'rev-parse', 'HEAD'), feature);
    assert.equal(git(local, 'rev-parse', 'refs/remotes/origin/main'), b);
    assert.equal(git(local, 'symbolic-ref', '--short', 'HEAD'), before.branch);
    assert.equal(git(local, 'rev-parse', 'HEAD'), before.head);
    assert.equal(git(local, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'), before.roots);
    assert.equal(git(local, 'ls-files', '--stage'), before.index);
    assert.equal(git(local, 'status', '--porcelain=v1'), before.status);
    assert.equal(readFileSync(join(local, 'f.txt'), 'utf8'), before.dirty);
    assert.equal(readFileSync(join(local, 'untracked.txt'), 'utf8'), before.untracked);
    assert.equal(git(local, 'symbolic-ref', 'refs/remotes/origin/HEAD'), before.originHead);
  } finally {
    await w.dispose();
  }
});

test('refresh head: a renamed remote default branch is followed without refreshing the old branch', T, async () => {
  const w = await new World().start();
  try {
    const up = join(w.root, 'upstream');
    mkdirSync(up);
    git(up, 'init', '-q');
    writeFileSync(join(up, 'f.txt'), 'main A\n');
    git(up, 'add', '.');
    git(up, 'commit', '-qm', 'main A');
    const a = git(up, 'rev-parse', 'HEAD');
    mkdirSync(join(w.ws, '.repo'), { recursive: true });
    git(join(w.ws, '.repo'), 'clone', '-q', up, 'app');
    const local = join(w.ws, '.repo', 'app');
    git(local, 'checkout', '-qb', 'feature');
    writeFileSync(join(local, 'f.txt'), 'feature F\n');
    git(local, 'commit', '-qam', 'feature F');
    git(up, 'checkout', '-qb', 'trunk');
    writeFileSync(join(up, 'f.txt'), 'trunk T\n');
    git(up, 'commit', '-qam', 'trunk T');
    const trunkHead = git(up, 'rev-parse', 'HEAD');
    git(up, 'checkout', '-q', 'main');
    writeFileSync(join(up, 'f.txt'), 'main C\n');
    git(up, 'commit', '-qam', 'main C');
    const mainAdvanced = git(up, 'rev-parse', 'HEAD');
    git(up, 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
    w.hub.projectRepos.set('proj', ['app']);
    const id = await runningTask(w);
    const dir = join(w.ws, 'scratch', 'tasks', id, 'head', 'app');
    await waitFor('the prompt', () => w.runner.specOf(id) !== undefined);
    const prompt = w.runner.specOf(id)!.prompt;
    const appLine = prompt.split('\n').find((l) => l.startsWith('- `app`')) ?? '';
    assert.ok(appLine.includes(`（trunk @ ${trunkHead.slice(0, 12)}）`), prompt.slice(-800));
    assert.ok(!appLine.includes('main @'), appLine);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), trunkHead);
    assert.equal(git(local, 'rev-parse', 'refs/remotes/origin/trunk'), trunkHead);
    assert.equal(git(local, 'rev-parse', 'refs/remotes/origin/main'), a, 'the old branch must not be refreshed');
    assert.notEqual(git(local, 'rev-parse', 'refs/remotes/origin/main'), mainAdvanced);
    assert.equal(git(local, 'symbolic-ref', 'refs/remotes/origin/HEAD'), 'refs/remotes/origin/main', 'origin/HEAD is not rewritten');
    assert.equal(git(local, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature');
  } finally {
    await w.dispose();
  }
});

test('fallback head: a failed refresh keeps the cached default-branch head and marks it in the prompt', T, async () => {
  const w = await new World().start();
  try {
    const up = join(w.root, 'upstream');
    mkdirSync(up);
    git(up, 'init', '-q');
    writeFileSync(join(up, 'f.txt'), 'main A\n');
    git(up, 'add', '.');
    git(up, 'commit', '-qm', 'main A');
    const a = git(up, 'rev-parse', 'HEAD');
    mkdirSync(join(w.ws, '.repo'), { recursive: true });
    git(join(w.ws, '.repo'), 'clone', '-q', up, 'app');
    const local = join(w.ws, '.repo', 'app');
    git(local, 'checkout', '-qb', 'feature');
    writeFileSync(join(local, 'f.txt'), 'feature F\n');
    git(local, 'commit', '-qam', 'feature F');
    const feature = git(local, 'rev-parse', 'HEAD');
    git(local, 'remote', 'set-url', 'origin', join(w.root, 'missing-origin'));
    w.hub.projectRepos.set('proj', ['app']);
    const id = await runningTask(w);
    const dir = join(w.ws, 'scratch', 'tasks', id, 'head', 'app');
    await waitFor('the prompt', () => w.runner.specOf(id) !== undefined);
    const prompt = w.runner.specOf(id)!.prompt;
    assert.ok(prompt.includes('# 默认分支的只读副本'), prompt.slice(-800));
    const appLine = prompt.split('\n').find((l) => l.startsWith('- `app`')) ?? '';
    assert.ok(appLine.includes(`（main @ ${a.slice(0, 12)}；未能刷新，可能不是最新）`), prompt.slice(-800));
    assert.equal(git(dir, 'rev-parse', 'HEAD'), a);
    assert.notEqual(git(dir, 'rev-parse', 'HEAD'), feature);
    assert.equal(git(local, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature');
    const failures = w.logs.filter((l) => l.includes(id) && l.includes('app: default branch refresh failed'));
    assert.equal(failures.length, 1, w.logs.join('\n'));
    assert.ok(!w.logs.some((l) => l.includes(id) && l.includes('no head clone of app')), w.logs.join('\n'));
  } finally {
    await w.dispose();
  }
});

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs one clone preparation bounded by the test's own race, unblocking the pending old-code call before failing. */
async function stalledClone(w: World, taskID: string, timeoutMs: number, unblock: () => void) {
  mkdirSync(join(w.ws, 'scratch', 'tasks', taskID), { recursive: true });
  const task = { id: taskID, spec: { project: 'proj', analysis_of: 'wi_self' } } as unknown as Parameters<typeof prepareHeadClones>[1];
  const pending = prepareHeadClones(w.face, task, timeoutMs);
  const result = await Promise.race([pending, delay(2_000).then(() => 'blocked' as const)]);
  if (result === 'blocked') {
    unblock();
    await pending;
  }
  return result;
}

test('stalled remote: default-branch query is bounded and keeps the cached head', { timeout: 30_000 }, async () => {
  const w = await new World().start();
  const sockets: Socket[] = [];
  const stall = createServer((s) => {
    sockets.push(s);
    s.on('error', () => {});
  });
  let closed = false;
  const unblock = () => {
    if (closed) return;
    closed = true;
    for (const s of sockets) s.destroy();
    stall.close();
  };
  try {
    const up = join(w.root, 'upstream');
    mkdirSync(up);
    git(up, 'init', '-q');
    writeFileSync(join(up, 'f.txt'), 'main A\n');
    git(up, 'add', '.');
    git(up, 'commit', '-qm', 'main A');
    const a = git(up, 'rev-parse', 'HEAD');
    mkdirSync(join(w.ws, '.repo'), { recursive: true });
    git(join(w.ws, '.repo'), 'clone', '-q', up, 'app');
    const local = join(w.ws, '.repo', 'app');
    git(local, 'checkout', '-qb', 'feature');
    writeFileSync(join(local, 'f.txt'), 'feature F\n');
    git(local, 'commit', '-qam', 'feature F');
    await new Promise<void>((r) => stall.listen(0, '127.0.0.1', () => r()));
    const port = (stall.address() as AddressInfo).port;
    git(local, 'remote', 'set-url', 'origin', `http://127.0.0.1:${port}/app.git`);
    w.hub.projectRepos.set('proj', ['app']);
    const result = await stalledClone(w, 'task_query_stall', 300, unblock);
    assert.notEqual(result, 'blocked', 'the query must finish within the injected limit');
    assert.equal(result.length, 1);
    assert.equal(result[0].stale, true);
    assert.equal(result[0].commit, a);
    assert.equal(result[0].branch, 'main');
    const line = w.logs.find((l) => l.includes('task_query_stall') && l.includes('app: default branch refresh failed'));
    assert.ok(line?.includes('git ls-remote timed out'), w.logs.join('\n'));
    await delay(50);
    const ps = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
    assert.ok(!ps.includes(`127.0.0.1:${port}`), ps);
  } finally {
    unblock();
    await w.dispose();
  }
});

test('stalled remote: default-branch fetch is bounded and keeps the cached head', { timeout: 30_000 }, async () => {
  const w = await new World().start();
  const oldPath = process.env.PATH ?? '';
  try {
    const up = join(w.root, 'upstream');
    mkdirSync(up);
    git(up, 'init', '-q');
    writeFileSync(join(up, 'f.txt'), 'main A\n');
    git(up, 'add', '.');
    git(up, 'commit', '-qm', 'main A');
    const a = git(up, 'rev-parse', 'HEAD');
    mkdirSync(join(w.ws, '.repo'), { recursive: true });
    git(join(w.ws, '.repo'), 'clone', '-q', up, 'app');
    const local = join(w.ws, '.repo', 'app');
    git(local, 'checkout', '-qb', 'feature');
    writeFileSync(join(local, 'f.txt'), 'feature F\n');
    git(local, 'commit', '-qam', 'feature F');
    const bin = join(w.root, 'fakebin');
    mkdirSync(bin);
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const wrapper = join(bin, 'git');
    writeFileSync(wrapper, [
      '#!/bin/sh',
      'for arg in "$@"; do',
      '  if [ "$arg" = fetch ]; then',
      '    sleep 3.14159 &',
      '    wait',
      '    exit 0',
      '  fi',
      'done',
      `exec '${realGit}' "$@"`,
      '',
    ].join('\n'));
    chmodSync(wrapper, 0o755);
    w.hub.projectRepos.set('proj', ['app']);
    process.env.PATH = bin + ':' + oldPath;
    const result = await stalledClone(w, 'task_fetch_stall', 300, () => {});
    assert.notEqual(result, 'blocked', 'the fetch must finish within the injected limit');
    assert.equal(result.length, 1);
    assert.equal(result[0].stale, true);
    assert.equal(result[0].commit, a);
    assert.equal(result[0].branch, 'main');
    const line = w.logs.find((l) => l.includes('task_fetch_stall') && l.includes('app: default branch refresh failed'));
    assert.ok(line?.includes('git fetch timed out'), w.logs.join('\n'));
    await delay(50);
    const ps = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
    assert.ok(!ps.includes('sleep 3.14159'), ps);
  } finally {
    process.env.PATH = oldPath;
    await w.dispose();
  }
});

test('no workspace clone: no clone section, the prompt as before', T, async () => {
  const w = await new World().start();
  try {
    w.hub.projectRepos.set('proj', ['app']);
    const id = await runningTask(w);
    await waitFor('the prompt', () => w.runner.specOf(id) !== undefined);
    assert.ok(!w.runner.specOf(id)!.prompt.includes('# 默认分支的只读副本'));
  } finally {
    await w.dispose();
  }
});

test('two tickets on one component: the second analysis reads the first through the route, names it after, and waits for confirmation', T, async () => {
  const w = await new World().start();
  try {
    const report = (item4: string) => [
      '### 1. 改动范围', '', '- core', '', '估算：app 新增 0 个文件、修改 1 个文件、单元 1 个', '组件：1 个（app:core）', '底层：否（内部实现）', '涉及路径：app:src/core/a.ts', '',
      '### 2. 验收', '', '- AC1 运行 (proof: `go test ./x`, run in app; expect: PASS) [能失败]', '',
      '### 3. 断言旧行为的已有测试与文档', '', '无', '', '### 4. 与其他未完成票的依赖或冲突', '', item4, '', '### 5. 相关记忆', '', '无', '',
      '### 6. 风险', '', '无', '', '### 7. 已定（原型验证）', '', '无', '', '### 8. 问人清单', '', '无', '',
      '### 9. 建议车道', '', '建议车道：develop', '', '改的是代码', '', '### 何时必须交回', '', '无',
    ].join('\n');
    const seen: string[] = [];
    w.runner.custom = async (_signal, spec) => {
      const tk = await w.tasks.show(spec.taskID);
      // what `pf task queue` asks: the project's work items, as this task's token
      const q = await w.req('GET', '/task/work-items', '', w.taskIdentity(spec.taskID, tk.spec.analysis_of ?? ''));
      assert.equal(q.code, 200, q.body);
      const overlapping = (q.json.items as { slug: string; components: string[] | null }[]).filter((i) => (i.components ?? []).includes('app:core'));
      seen.push(`${tk.spec.analysis_of}:${overlapping.map((i) => i.slug).join(',')}`);
      const item4 = overlapping.length === 0 ? '依赖：无' : overlapping.map((i) => `- ${i.slug} 也改 app:core`).join('\n') + '\n\n依赖：' + overlapping.map((i) => 'after #' + i.slug.split('#')[1]).join(', ');
      const res = await w.probeWrite(spec.taskID, report(item4));
      assert.equal(res.code, 200, res.body);
      return { result: { report: 'done', tokens: 5, tokenCapped: false }, err: null };
    };
    w.hub.ticket('wi_1', '## 背景\n\nfirst\n\n## 验收\n\n- AC1 it works\n', { slug: 'proj#1', status: 'draft' });
    assert.equal((await w.enqueue('wi_1')).state, 'scheduled');
    await waitFor('the first decision', () => w.hub.tickets.get('wi_1')!.status !== 'draft' && !w.face.rounds.has('wi_1'), 20_000);
    assert.equal(w.hub.tickets.get('wi_1')!.status, 'needs_owner', JSON.stringify({ c: w.hub.commentsOf('wi_1'), logs: w.logs }));
    w.hub.ticket('wi_2', '## 背景\n\nsecond\n\n## 验收\n\n- AC1 it works\n', { slug: 'proj#2', status: 'draft' });
    assert.equal((await w.enqueue('wi_2')).state, 'scheduled');
    await waitFor('the second decision', () => w.hub.tickets.get('wi_2')!.status === 'needs_owner' && !w.face.rounds.has('wi_2'), 20_000);
    assert.deepEqual(seen, ['wi_1:', 'wi_2:proj#1']);
    assert.match(w.hub.content('wi_2'), /依赖：after #1/);
    assert.deepEqual(w.hub.deps, [], 'the edge is written on confirmation, not by the decision');
  } finally {
    await w.dispose();
  }
});

test('a draft already on a lane, re-bound to the same lane with a hand-written analysis, stops at needs_owner without a task', T, async () => {
  const w = await new World().start();
  try {
    const report = [
      '## 分析', '',
      '### 1. 改动范围', '', '估算：app 新增 0 个文件、修改 1 个文件、单元 1 个', '组件：1 个（app:core）', '底层：否（内部实现）', '涉及路径：app:src/core/a.ts', '',
      '### 2. 验收', '', '- AC1 运行 (proof: `go test ./x`, run in app; expect: PASS) [能失败]', '',
      '### 7. 已定（原型验证）', '', '无', '',
      '### 8. 问人清单', '', '无', '',
      '### 9. 建议车道', '', '建议车道：develop', '', '改的是代码', '',
    ].join('\n');
    const content = '## 背景\n\nrebound\n\n## 验收\n\n- AC1 it works\n\n' + report;
    w.hub.ticket('wi_rebind', 'old', { slug: 'proj#10', status: 'draft', bundle: 'develop' });
    await w.hub.client.patchWorkItem('wi_rebind', { bundle_name: 'develop', content, expected_updated_at: '2026-11-16T00:00:00Z' });
    const r = await w.req('POST', '/analysis/enqueue', JSON.stringify({ work_item_id: 'wi_rebind', project: 'proj' }));
    assert.equal(r.code, 200, r.body);
    assert.deepEqual(r.json, { outcome: 'needs_owner', state: 'decided' });
    assert.equal(w.hub.tickets.get('wi_rebind')!.status, 'needs_owner');
    assert.equal((await w.tasks.list()).length, 0);
  } finally {
    await w.dispose();
  }
});
