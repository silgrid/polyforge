// Port of internal/polyforge/gitops/w391_chain_size_gate_test.go (polyforge#286 dev.29 D3b).
//
// The capsule chain's blob-size guard, against the production aihub
// pre-receive hook at its shipped limit (capsule.MaxBlobBytes). The field
// failure: a step put a 30 MB trace under artifacts/, the observe commit took
// it in, and the hook refused every chain push after that. The manifest path
// and the event kind are spelled as literals on purpose: they are the
// contract the agents and the watch face read.

import { goOnPath, mkHub, mkTaskCapsule, mustRun, setIdentity, taskOpts } from './helpers.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { GitignoreContent, MaxBlobBytes } from '@polyforge/pf-core/capsule';
import { commitPush, isPermanentPushRejection, optsEnv, OversizeRefusal, pushFailureFacts, type Opts } from '../../src/gitops/index.ts';
import { infoExcludePath } from '../../src/gitops/oversize.ts';
import { seams } from '../../src/gitops/seams.ts';

const noGo = !goOnPath && 'go is not on PATH (the hub is aihub\'s own Manager, conformance/go/d3bgitxval)';

/**
 * gitArgsProbe is the Go test package's probe: when set, it observes every
 * git argv the package builds (seams.git and seams.gitTimedCtx). The probe is
 * installed for the test and removed after it (Go: t.Cleanup(gitArgsProbe = nil)).
 */
function gitArgsProbe(t: TestContext, probe: (args: string[]) => void): void {
  const git = seams.git;
  const gitTimedCtx = seams.gitTimedCtx;
  seams.git = (env, dir, ...args) => {
    probe(args);
    return git(env, dir, ...args);
  };
  seams.gitTimedCtx = (signal, timeoutMs, env, dir, ...args) => {
    probe(args);
    return gitTimedCtx(signal, timeoutMs, env, dir, ...args);
  };
  t.after(() => {
    seams.git = git;
    seams.gitTimedCtx = gitTimedCtx;
  });
}

interface W391Hub {
  o: Opts;
  kinds: string[];
  bodies: Record<string, unknown>[];
}

/**
 * w391Hub lays a capsule whose remote is a bare repo of aihub's own git
 * Manager at its default limits — the production pre-receive hook — and
 * records the gitops events.
 */
async function w391Hub(t: TestContext, wi: string): Promise<W391Hub> {
  setIdentity(t);
  const { o, base } = taskOpts(t, wi);
  const dir = mkHub(path.join(base, 'hubdata'), wi);
  // Go asserts mgr.MaxBlobBytes == capsule.MaxBlobBytes; the Manager bakes
  // that default into the hook it installs, which is what this reads.
  const hook = fs.readFileSync(path.join(dir, 'hooks', 'pre-receive'), 'utf8');
  const baked = /MAXBLOB="\$\{GIT_PF_MAX_BLOB:-([0-9]+)\}"/.exec(hook)?.[1];
  assert.equal(Number(baked), MaxBlobBytes, `the hub's chain limit is ${baked}, want the shipped ${MaxBlobBytes}`);
  o.remoteURL = dir;
  await mkTaskCapsule(o);
  const kinds: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  o.eventSink = (kind, body) => {
    kinds.push(kind);
    bodies.push(body);
  };
  return { o, kinds, bodies };
}

function w391Write(o: Opts, rel: string, data: string | Buffer): void {
  const p = path.join(o.capsuleDir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o755 });
  fs.writeFileSync(p, data, { mode: 0o644 });
}

/** w391HubTree answers the hub main's paths. */
function w391HubTree(o: Opts): Set<string> {
  const out = mustRun('git', '--git-dir', o.remoteURL, 'ls-tree', '-r', '--name-only', 'main');
  return new Set(out.trim().split('\n'));
}

interface W391Manifest {
  limit: number;
  files: { path: string; size: number; sha256: string }[] | null;
}

/** w391HubManifest reads the manifest as the hub holds it. */
function w391HubManifest(o: Opts): { limit: number; files: { path: string; size: number; sha256: string }[] } {
  const raw = mustRun('git', '--git-dir', o.remoteURL, 'show', 'main:artifacts/oversize.json');
  let m: W391Manifest;
  try {
    m = JSON.parse(raw) as W391Manifest;
  } catch (err) {
    assert.fail(`the hub's artifacts/oversize.json does not decode: ${String(err)} (${raw})`);
  }
  // Go's json.Unmarshal leaves a null slice empty
  return { limit: m.limit, files: m.files ?? [] };
}

function w391Digest(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

// AC1 (+AC4): a file over the limit written under artifacts/ stays out of
// the chain, the push lands, and the manifest and one event name it; a file
// exactly at the limit and every small file beside it are in the chain.
test('TestW391OversizeFileStaysOutAndThePushLands', { timeout: 300_000, skip: noGo }, async (t) => {
  const { o, kinds, bodies } = await w391Hub(t, 'wi_w391_gate');
  const big = Buffer.alloc(MaxBlobBytes + 1, 7);
  w391Write(o, 'artifacts/ci-42412860259/trace.zip', big);
  w391Write(o, 'artifacts/ci-42412860259/summary.txt', '1 failed\n');
  w391Write(o, 'artifacts/at-limit.bin', Buffer.alloc(MaxBlobBytes, 9));

  {
    const { pushed, err } = await commitPush(null, o, 'observe: execution v1');
    if (err || !pushed) assert.fail(`the chain push must land with a file over the limit in the capsule: pushed=${pushed} err=${err?.message}`);
  }
  const tree = w391HubTree(o);
  assert.ok(!tree.has('artifacts/ci-42412860259/trace.zip'), 'the file over the limit reached the hub');
  for (const want of ['artifacts/ci-42412860259/summary.txt', 'artifacts/at-limit.bin', 'artifacts/oversize.json']) {
    assert.ok(tree.has(want), `the chain is missing ${want} (hub tree ${JSON.stringify([...tree])})`);
  }
  const m = w391HubManifest(o);
  assert.ok(
    m.limit === MaxBlobBytes &&
      m.files.length === 1 &&
      m.files[0]!.path === 'artifacts/ci-42412860259/trace.zip' &&
      m.files[0]!.size === big.length &&
      m.files[0]!.sha256 === w391Digest(big),
    `manifest = ${JSON.stringify(m)}, want the trace with its size and sha256`,
  );
  assert.ok(fs.existsSync(path.join(o.capsuleDir, 'artifacts/ci-42412860259/trace.zip')), 'the left-out file must stay in the capsule');
  assert.ok(kinds.length === 1 && kinds[0] === 'chain_oversize_left_out', `events = ${JSON.stringify(kinds)}, want one chain_oversize_left_out`);
  const body = JSON.stringify(bodies[0]);
  assert.ok(body.includes('artifacts/ci-42412860259/trace.zip') && body.includes(w391Digest(big)), `the event must name the file and its sha256: ${body}`);

  // the next boundary: still out, still pushed, no second announcement
  w391Write(o, 'artifacts/next.md', 'next\n');
  {
    const { pushed, err } = await commitPush(null, o, 'observe: execution v2');
    if (err || !pushed) assert.fail(`the next push must land too: pushed=${pushed} err=${err?.message}`);
  }
  {
    const tree2 = w391HubTree(o);
    assert.ok(!tree2.has('artifacts/ci-42412860259/trace.zip') && tree2.has('artifacts/next.md'), `hub tree after the next boundary: ${JSON.stringify([...tree2])}`);
  }
  assert.equal(kinds.length, 1, `an unchanged left-out file is announced once, events = ${JSON.stringify(kinds)}`);
});

// AC1 (tracked) + AC4: a tracked file whose new version is over the limit
// leaves the chain (the commit records its removal) and returns once it is
// back under the limit.
test('TestW391TrackedFileGrowsOutAndComesBack', { timeout: 300_000, skip: noGo }, async (t) => {
  const { o, kinds } = await w391Hub(t, 'wi_w391_tracked');
  w391Write(o, 'artifacts/run.log', 'small\n');
  {
    const { err } = await commitPush(null, o, 'v1');
    if (err) assert.fail(`first publish: ${err.message}`);
  }
  assert.ok(w391HubTree(o).has('artifacts/run.log'), 'the small log must be in the chain');
  const big = Buffer.alloc(MaxBlobBytes + 10, 1);
  w391Write(o, 'artifacts/run.log', big);
  {
    const { pushed, err } = await commitPush(null, o, 'v2');
    if (err || !pushed) assert.fail(`a tracked file grown over the limit must not fail the push: pushed=${pushed} err=${err?.message}`);
  }
  assert.ok(!w391HubTree(o).has('artifacts/run.log'), 'the grown file must leave the chain');
  {
    const m = w391HubManifest(o);
    assert.ok(m.files.length === 1 && m.files[0]!.path === 'artifacts/run.log' && m.files[0]!.sha256 === w391Digest(big), `manifest = ${JSON.stringify(m)}`);
  }
  assert.ok(kinds.length === 1 && kinds[0] === 'chain_oversize_left_out', `events = ${JSON.stringify(kinds)}`);

  w391Write(o, 'artifacts/run.log', 'small again\n');
  {
    const { pushed, err } = await commitPush(null, o, 'v3');
    if (err || !pushed) assert.fail(`v3: pushed=${pushed} err=${err?.message}`);
  }
  const got = mustRun('git', '--git-dir', o.remoteURL, 'show', 'main:artifacts/run.log');
  assert.equal(got, 'small again\n', `the file back under the limit must return to the chain, hub has ${JSON.stringify(got)}`);
  {
    const m = w391HubManifest(o);
    assert.equal(m.files.length, 0, `the manifest must list nothing once the file is back, got ${JSON.stringify(m)}`);
  }
  let raw = '';
  try {
    raw = fs.readFileSync(infoExcludePath(o), 'utf8');
  } catch {
    // Go ignores the read error: an absent file holds no block
  }
  assert.ok(!raw.includes('run.log'), `the exclude block must release the file: ${JSON.stringify(raw)}`);
});

// The guard's second half: a file that grows over the limit between the
// working-tree pass and `git add -A` (a download still being written) is
// caught on the staged tree, so the commit never holds it.
test('TestW391FileGrowingDuringTheAddIsCaught', { timeout: 300_000, skip: noGo }, async (t) => {
  const { o, kinds } = await w391Hub(t, 'wi_w391_race');
  w391Write(o, 'artifacts/download.part', 'partial\n');
  const big = Buffer.alloc(MaxBlobBytes + 1, 3);
  let grown = false;
  gitArgsProbe(t, (args) => {
    if (!grown && args.length >= 2 && args[0] === 'add' && args[1] === '-A') {
      grown = true;
      w391Write(o, 'artifacts/download.part', big);
    }
  });
  {
    const { pushed, err } = await commitPush(null, o, 'v1');
    if (err || !pushed) assert.fail(`pushed=${pushed} err=${err?.message}`);
  }
  assert.ok(grown, 'the probe never grew the file');
  {
    const tree = w391HubTree(o);
    assert.ok(!tree.has('artifacts/download.part') && tree.has('artifacts/oversize.json'), `hub tree ${JSON.stringify([...tree])}: the grown file must stay out and the manifest go in`);
  }
  {
    const m = w391HubManifest(o);
    assert.ok(m.files.length === 1 && m.files[0]!.path === 'artifacts/download.part', `manifest = ${JSON.stringify(m)}`);
  }
  assert.equal(kinds.length, 1, `events = ${JSON.stringify(kinds)}`);
});

// AC2 at the commit: an existing capsule whose chain tracks a file under
// artifacts/downloads/ (committed under the old .gitignore) gets the new
// .gitignore — what claim and resume write — and from the next commit on
// nothing under the downloads directory is in the chain, whatever its size;
// the files stay on disk.
test('TestW391DownloadsDirLeavesTheChain', { timeout: 300_000, skip: noGo }, async (t) => {
  const { o, kinds } = await w391Hub(t, 'wi_w391_downloads');
  w391Write(o, '.gitignore', '/repos/\n/artifacts/release-*/\n');
  w391Write(o, 'artifacts/downloads/old.txt', 'an old download\n');
  {
    const { err } = await commitPush(null, o, 'v1');
    if (err) assert.fail(`v1: ${err.message}`);
  }
  assert.ok(w391HubTree(o).has('artifacts/downloads/old.txt'), 'setup: the old .gitignore lets the download in');
  w391Write(o, '.gitignore', GitignoreContent);
  w391Write(o, 'artifacts/downloads/new.txt', 'small\n');
  w391Write(o, 'artifacts/downloads/ci/trace.zip', Buffer.alloc(MaxBlobBytes + 1, 5));
  w391Write(o, 'artifacts/conclusion.md', 'the trace shows a timeout\n');
  {
    const { pushed, err } = await commitPush(null, o, 'v2');
    if (err || !pushed) assert.fail(`v2: pushed=${pushed} err=${err?.message}`);
  }
  const tree = w391HubTree(o);
  for (const p of tree) {
    assert.ok(!p.startsWith('artifacts/downloads/'), `${p} is in the chain`);
  }
  assert.ok(tree.has('artifacts/conclusion.md'), 'the conclusion beside the downloads must be in the chain');
  assert.ok(
    !tree.has('artifacts/oversize.json') && kinds.length === 0,
    `a download is not an oversize file: manifest in tree=${tree.has('artifacts/oversize.json')}, events=${JSON.stringify(kinds)}`,
  );
  for (const p of ['artifacts/downloads/old.txt', 'artifacts/downloads/new.txt', 'artifacts/downloads/ci/trace.zip']) {
    assert.ok(fs.existsSync(path.join(o.capsuleDir, p)), `${p} must stay on disk`);
  }
});

/** asOversizeRefusal is errors.As(err, &*OversizeRefusal) along the cause chain. */
function asOversizeRefusal(err: unknown): OversizeRefusal | null {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e instanceof OversizeRefusal) return e;
  }
  return null;
}

// AC3: a size refusal of a blob already in the unpushed range (a step's own
// `git commit` in the capsule root bypasses the guard; a blob from before the
// guard is the same shape) answers an error that names the path, the commit
// that records it and the unpushed range.
test('TestW391SizeRefusalNamesPathAndRange', { timeout: 300_000, skip: noGo }, async (t) => {
  const { o } = await w391Hub(t, 'wi_w391_refusal');
  w391Write(o, 'artifacts/a.md', 'a\n');
  {
    const { err } = await commitPush(null, o, 'v1');
    if (err) assert.fail(`v1: ${err.message}`);
  }
  const pushed = mustRun('git', '--git-dir', o.remoteURL, 'rev-parse', 'main').trim();

  const big = Buffer.alloc(MaxBlobBytes + 5, 8);
  w391Write(o, 'artifacts/ci/trace.zip', big);
  {
    const r = await seams.git(optsEnv(o), o.capsuleDir, 'add', 'artifacts/ci/trace.zip');
    if (r.err) assert.fail(r.err.message);
  }
  {
    const r = await seams.git(optsEnv(o), o.capsuleDir, 'commit', '-q', '-m', "a step's own commit");
    if (r.err) assert.fail(r.err.message);
  }
  const offender = mustRun('git', '--git-dir', o.gitDir, 'rev-parse', 'HEAD').trim();
  const blob = mustRun('git', '--git-dir', o.gitDir, 'rev-parse', 'HEAD:artifacts/ci/trace.zip').trim();

  const { pushed: ok, err } = await commitPush(null, o, 'v2');
  if (err === null || ok) assert.fail(`the hub must refuse a range holding a blob over the limit: pushed=${ok} err=${err?.message}`);
  const head = mustRun('git', '--git-dir', o.gitDir, 'rev-parse', 'HEAD').trim();
  const ref = asOversizeRefusal(err);
  if (ref === null) assert.fail(`the size refusal is not resolved: ${err.constructor.name} ${err.message}`);
  const wantRange = pushed + '..' + head;
  assert.ok(
    ref.range === wantRange && ref.limit === MaxBlobBytes && ref.blobs.length === 1,
    `refusal = ${JSON.stringify({ limit: ref.limit, range: ref.range, blobs: ref.blobs })}, want range ${wantRange} and one blob`,
  );
  const b = ref.blobs[0]!;
  assert.ok(
    b.path === 'artifacts/ci/trace.zip' && b.commit === offender && b.blob === blob && b.size === big.length,
    `refused blob = ${JSON.stringify(b)}, want the trace committed in ${offender} (blob ${blob})`,
  );
  for (const want of ['artifacts/ci/trace.zip', wantRange, offender, 'blob exceeds']) {
    assert.ok(err.message.includes(want), `the error must name ${JSON.stringify(want)}: ${err.message}`);
  }
  assert.ok(isPermanentPushRejection(err), `the resolved refusal must still read as permanent: ${err.message}`);
  const facts = pushFailureFacts(err);
  const oversize = JSON.stringify(facts?.['oversize']) ?? '';
  assert.ok(
    facts?.['range'] === wantRange && oversize !== '' && oversize.includes('artifacts/ci/trace.zip'),
    `push failure facts = ${JSON.stringify(facts)}`,
  );
  assert.equal(pushFailureFacts(new Error('connection refused')), null, 'another failure carries no size facts');
});

// The guard names agent-chosen paths to git as literal paths, never as
// pathspecs: a `:`-prefixed name is pathspec magic and a `[x]` name a glob,
// so either one could otherwise drop a small sibling (`big`, `s1.png`) from
// the chain while the oversize file itself stays staged and refuses every
// later commit. Both shapes are covered for a tracked file grown over the
// limit (the working-tree pass) and for one that grows during `git add -A`
// (the staged-tree pass).
test('TestW391PathspecMagicNamesStayLiteral', { timeout: 600_000, skip: noGo }, async (t) => {
  for (const c of [
    { name: 'colon', big: ':big', sibling: 'big' },
    { name: 'glob', big: 'artifacts/s[1].png', sibling: 'artifacts/s1.png' },
  ]) {
    for (const during of [false, true]) {
      const pass = during ? 'staged-tree' : 'working-tree';
      await t.test(c.name + '/' + pass, async (t) => {
        const { o } = await w391Hub(t, 'wi_w391_literal');
        w391Write(o, c.big, 'small\n');
        w391Write(o, c.sibling, 'small sibling\n');
        {
          const { err } = await commitPush(null, o, 'v1');
          if (err) assert.fail(`v1: ${err.message}`);
        }
        const huge = Buffer.alloc(MaxBlobBytes + 1, 6);
        if (during) {
          w391Write(o, 'artifacts/note.md', 'a change\n');
          let grown = false;
          gitArgsProbe(t, (args) => {
            if (!grown && args.length >= 2 && args[0] === 'add' && args[1] === '-A') {
              grown = true;
              w391Write(o, c.big, huge);
            }
          });
        } else {
          w391Write(o, c.big, huge);
        }
        const errs: string[] = [];
        for (let round = 2; round <= 3; round++) {
          w391Write(o, 'artifacts/round.md', `round ${round}\n`);
          const { pushed, err } = await commitPush(null, o, `v${round}`);
          if (err || !pushed) assert.fail(`v${round}: the chain must keep advancing: pushed=${pushed} err=${err?.message}`);
          // every pushed commit, not only the last: a later `add -A` would
          // re-add a sibling one commit dropped
          const tree = w391HubTree(o);
          if (tree.has(c.big)) errs.push(`v${round}: ${c.big} (over the limit) reached the hub`);
          if (!tree.has(c.sibling)) errs.push(`v${round}: the small sibling ${c.sibling} left the chain (tree ${JSON.stringify([...tree])})`);
        }
        const got = mustRun('git', '--git-dir', o.remoteURL, 'show', 'main:' + c.sibling);
        if (got !== 'small sibling\n') errs.push(`the small sibling ${c.sibling} must keep its content, hub has ${JSON.stringify(got)}`);
        const m = w391HubManifest(o);
        if (m.files.length !== 1 || m.files[0]!.path !== c.big) errs.push(`manifest = ${JSON.stringify(m)}, want only ${c.big}`);
        // Go reports these with t.Errorf (the subtest goes on); all of them at once here
        assert.deepEqual(errs, []);
      });
    }
  }
});
