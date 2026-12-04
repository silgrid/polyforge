// Gate G4 for capsule git (polyforge#286 dev.29 D3b): the capsule chain
// resumes across the Go and the TS implementation in both directions.
//
// One scenario — clone an empty hub (aihub's own Manager: the production
// pre-receive hook), lay the capsule (.gitignore, execution.json, a file over
// the chain's blob limit, a task repo with agent work under repos/), publish
// v1, edit both, publish v2, publish a clean tree, read the head and restore
// the task carrier into a fresh clone — runs four times with each step on
// the Go side (conformance/go/d3bgitxval) or the TS side:
//
//   GGG  the Go reference
//   TTT  TS alone: the same refs, objects and trees as Go on the same input
//   GTG  Go writes the chain → TS continues → Go reads
//   TGT  TS writes the chain → Go continues → TS reads
//
// Commit dates and identity are pinned, so every variant must leave a hub
// with byte-identical refs (chain and carrier), the same object set, the same
// shallow roots, the same capsule tree and the same per-step answers. Every
// remote is a file:// URL; nothing leaves the temp dir.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { GitignoreContent, MaxBlobBytes } from '@polyforge/pf-core/capsule';
import { goOnPath, goOpts, gitOut, mkHub, mustRun, runGo, tempDir, type GoResult } from './helpers.ts';
import { CarrierAlerts, clone, commitPush, fetchTaskRef, head, type Opts } from '../../src/gitops/index.ts';

const pinned = {
  GIT_AUTHOR_NAME: 'pf-test',
  GIT_AUTHOR_EMAIL: 'pf-test@invalid',
  GIT_COMMITTER_NAME: 'pf-test',
  GIT_COMMITTER_EMAIL: 'pf-test@invalid',
  GIT_AUTHOR_DATE: '2026-12-04T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-12-04T00:00:00Z',
};

type Side = 'go' | 'ts';

/** One step's answer, side-independent. */
interface Answer {
  sha: string;
  pushed: boolean;
  err: string;
}

const alertsByVariant = new Map<string, CarrierAlerts>();

async function stepCommitPush(side: Side, o: Opts, message: string): Promise<Answer> {
  if (side === 'go') {
    const [r] = runGo([{ op: 'commitpush', opts: goOpts(o), message }]) as [GoResult];
    return { sha: r.sha ?? '', pushed: r.pushed ?? false, err: r.err ?? '' };
  }
  const r = await commitPush(null, o, message);
  return { sha: r.sha, pushed: r.pushed, err: r.err?.message ?? '' };
}

async function stepClone(side: Side, o: Opts): Promise<string> {
  if (side === 'go') return runGo([{ op: 'clone', opts: goOpts(o) }])[0]!.err ?? '';
  try {
    await clone(null, o);
    return '';
  } catch (err) {
    return (err as Error).message;
  }
}

async function stepHead(side: Side, o: Opts): Promise<string> {
  if (side === 'go') return runGo([{ op: 'head', opts: goOpts(o) }])[0]!.sha ?? '';
  return head(o);
}

async function stepFetchTaskRef(side: Side, o: Opts, dir: string, name: string): Promise<string> {
  if (side === 'go') return runGo([{ op: 'fetchtaskref', opts: goOpts(o), dir, name }])[0]!.sha ?? '';
  return fetchTaskRef(null, o, dir, name);
}

/** git with the pinned identity and dates (the fixture's own commits). */
function gitPinned(...args: string[]): string {
  return mustRun('env', ...Object.entries(pinned).map(([k, v]) => `${k}=${v}`), 'git', ...args);
}

interface Snapshot {
  answers: unknown[];
  hubRefs: string;
  hubObjects: string;
  hubShallow: string;
  capsuleTree: string;
  capsuleLog: string;
  infoExclude: string;
  manifest: string;
}

/** scenario runs the publish sequence with the clone/v1 steps on a, the v2 publish on b and the reads on c. */
async function scenario(root: string, variant: string, a: Side, b: Side, c: Side): Promise<Snapshot> {
  const base = path.join(root, variant);
  fs.mkdirSync(base, { recursive: true });
  const wi = 'wi_xval';
  const hub = mkHub(path.join(base, 'hub'), wi);
  const alerts = new CarrierAlerts();
  alertsByVariant.set(variant, alerts);
  const o: Opts = {
    workItemID: wi,
    capsuleDir: path.join(base, 'capsules', wi),
    gitDir: path.join(base, 'data', 'git', wi + '.git'),
    remoteURL: 'file://' + hub,
    username: wi,
    secret: 'push-secret',
    carrierAlerts: alerts,
  };
  const answers: unknown[] = [];

  // clone the empty hub; materialize the capsule
  answers.push({ clone: await stepClone(a, o) });
  fs.writeFileSync(path.join(o.capsuleDir, '.gitignore'), GitignoreContent);
  fs.mkdirSync(path.join(o.capsuleDir, 'runtime-state'), { recursive: true });
  fs.writeFileSync(path.join(o.capsuleDir, 'runtime-state', 'execution.json'), '{"v":1}\n');
  fs.mkdirSync(path.join(o.capsuleDir, 'artifacts'), { recursive: true });
  const big = path.join(o.capsuleDir, 'artifacts', 'trace.bin');
  fs.writeFileSync(big, Buffer.alloc(MaxBlobBytes + 1, 7));
  fs.utimesSync(big, 1764806400, 1764806400);
  // a task repo: an origin with one commit, cloned under repos/, one agent commit on top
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

  answers.push({ v1: await stepCommitPush(a, o, 'observe: execution v1') });

  // the next session's edits: the chain and the task repo move on
  fs.writeFileSync(path.join(o.capsuleDir, 'runtime-state', 'execution.json'), '{"v":2}\n');
  fs.writeFileSync(path.join(o.capsuleDir, 'artifacts', 'handoff.md'), '# handoff\n');
  fs.writeFileSync(path.join(repo, 'work.txt'), 'agent work, round 2\n');
  gitPinned('-C', repo, 'commit', '-q', '-a', '-m', 'repo work 2');

  answers.push({ v2: await stepCommitPush(b, o, 'observe: execution v2') });
  // a clean tree: no commit, the standing HEAD is pushed again
  answers.push({ clean: await stepCommitPush(c, o, 'observe: execution v3') });
  answers.push({ head: await stepHead(c, o) });
  // the claim side: restore the task carrier into a fresh clone of the origin
  const restored = path.join(base, 'restored', 'demo');
  gitPinned('clone', '-q', origin, restored);
  answers.push({ carrier: await stepFetchTaskRef(c, o, restored, 'demo') });

  const read = (p: string): string => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '<absent>');
  return {
    answers,
    hubRefs: gitOut('--git-dir', hub, 'for-each-ref', '--format=%(refname) %(objectname)'),
    hubObjects: gitOut('--git-dir', hub, 'cat-file', '--batch-all-objects', '--batch-check').split('\n').sort().join('\n'),
    hubShallow: read(path.join(hub, 'shallow')),
    capsuleTree: gitOut('--git-dir', o.gitDir, 'ls-tree', '-r', '-l', 'HEAD'),
    capsuleLog: gitOut('--git-dir', o.gitDir, 'log', '--format=%H %P %an %ae %ad %cd %s', '--date=raw', 'HEAD'),
    infoExclude: read(path.join(o.gitDir, 'info', 'exclude')),
    manifest: read(path.join(o.capsuleDir, 'artifacts', 'oversize.json')),
  };
}

test('xval: the capsule chain resumes across Go and TS in both directions (G4)', { timeout: 300_000, skip: !goOnPath && 'go is not on PATH' }, async (t) => {
  const saved = { ...process.env };
  Object.assign(process.env, pinned);
  t.after(() => {
    for (const k of Object.keys(pinned)) {
      if (k in saved) process.env[k] = saved[k];
      else delete process.env[k];
    }
  });
  const root = tempDir(t);
  const ref = await scenario(root, 'GGG', 'go', 'go', 'go');

  // the reference itself is the shape the gate is about
  const v1 = (ref.answers[1] as { v1: Answer }).v1;
  const v2 = (ref.answers[2] as { v2: Answer }).v2;
  const clean = (ref.answers[3] as { clean: Answer }).clean;
  assert.equal(v1.err, '');
  assert.equal(v1.pushed, true);
  assert.equal(v2.err, '');
  assert.notEqual(v2.sha, v1.sha);
  assert.deepEqual(clean, { sha: v2.sha, pushed: true, err: '' }, 'a clean tree pushes the standing HEAD, no new commit');
  assert.match(ref.hubRefs, /^refs\/heads\/main [0-9a-f]{40}\nrefs\/pf-task\/demo [0-9a-f]{40}\n$/);
  assert.match(ref.manifest, /"path": "artifacts\/trace\.bin"/);
  assert.doesNotMatch(ref.capsuleTree, /trace\.bin/);
  assert.match(ref.infoExclude, /# pf-oversize:begin[^\n]*\n\/artifacts\/trace\.bin\n# pf-oversize:end\n/);

  for (const [variant, a, b, c] of [
    ['TTT', 'ts', 'ts', 'ts'],
    ['GTG', 'go', 'ts', 'go'],
    ['TGT', 'ts', 'go', 'ts'],
  ] as const) {
    const got = await scenario(root, variant, a, b, c);
    assert.deepEqual(got.answers, ref.answers, `${variant}: the per-step answers (sha, pushed, err)`);
    assert.equal(got.hubRefs, ref.hubRefs, `${variant}: the hub's refs (chain main + refs/pf-task/demo)`);
    assert.equal(got.hubObjects, ref.hubObjects, `${variant}: the hub's object set`);
    assert.equal(got.hubShallow, ref.hubShallow, `${variant}: the hub's shallow roots (carrier boundary)`);
    assert.equal(got.capsuleTree, ref.capsuleTree, `${variant}: the capsule HEAD tree`);
    assert.equal(got.capsuleLog, ref.capsuleLog, `${variant}: the capsule chain (no trailer, dirty-only commits)`);
    assert.equal(got.infoExclude, ref.infoExclude, `${variant}: info/exclude (temp-file line, oversize block)`);
    assert.equal(got.manifest, ref.manifest, `${variant}: artifacts/oversize.json bytes`);
  }
});
