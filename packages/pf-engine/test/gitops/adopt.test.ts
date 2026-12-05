// Port of internal/polyforge/gitops/adopt_test.go (polyforge#286 dev.29 D3b).

import { mkCapsule, setIdentity, tempDir, testOpts, writeDirty } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { adoptCommit, hasCommit, head, optsEnv } from '../../src/gitops/index.ts';
import { seams } from '../../src/gitops/seams.ts';

// AdoptCommit takes the sealed head from a quarantined git-dir as data:
// nothing configured inside that git-dir — hooks, a hooks path, an
// fsmonitor, a filter driver — runs, and the fresh capsule ends on the
// head with its files checked out.
test('TestAdoptCommitRunsNothingFromTheSource', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o } = testOpts(t, 'wi_adopt_source');
  await mkCapsule(o);
  const gitIn = async (...args: string[]): Promise<string> => {
    const r = await seams.git(optsEnv(o), o.capsuleDir, ...args);
    if (r.err) assert.fail(`git ${JSON.stringify(args)}: ${r.err.message}`);
    return r.out.trim();
  };
  const marker = path.join(tempDir(t), 'ran');
  const script = path.join(tempDir(t), 'mark.sh');
  fs.writeFileSync(script, '#!/bin/sh\ntouch ' + marker + '\ncat\n', { mode: 0o755 });
  writeDirty(o, '.gitattributes', '*.txt filter=mark\n');
  writeDirty(o, 'sealed.txt', 'sealed work\n');
  await gitIn('add', '-A');
  await gitIn('commit', '-q', '-m', 'sealed');
  const sealed = await gitIn('rev-parse', 'HEAD');
  const hooks = path.join(o.gitDir, 'hooks');
  fs.mkdirSync(hooks, { recursive: true, mode: 0o755 });
  for (const h of ['post-checkout', 'reference-transaction', 'post-merge', 'post-rewrite', 'pre-auto-gc', 'post-index-change']) {
    fs.writeFileSync(path.join(hooks, h), '#!/bin/sh\ntouch ' + marker + '\n', { mode: 0o755 });
  }
  for (const [k, v] of [
    ['core.hooksPath', hooks],
    ['core.fsmonitor', script],
    ['filter.mark.smudge', script],
    ['filter.mark.clean', script],
    ['uploadpack.packObjectsHook', script],
  ] as const) {
    await gitIn('config', k, v);
  }
  fs.rmSync(marker, { force: true }); // the setup's own commit may have run a hook

  const src = o.gitDir + '.quarantined.x';
  fs.renameSync(o.gitDir, src);
  fs.rmSync(o.capsuleDir, { recursive: true, force: true });
  await mkCapsule(o);
  assert.ok(await hasCommit(o, src, sealed), 'HasCommit must find the sealed head in the source');
  await adoptCommit(null, o, sealed, src);
  let got = '';
  let herr: unknown = null;
  try {
    got = await head(o);
  } catch (e) {
    herr = e;
  }
  if (herr !== null || got !== sealed) assert.fail(`adopted head = ${JSON.stringify(got)} (${String(herr)}), want ${sealed}`);
  let b = '';
  let rerr: unknown = null;
  try {
    b = fs.readFileSync(path.join(o.capsuleDir, 'sealed.txt'), 'utf8');
  } catch (e) {
    rerr = e;
  }
  if (rerr !== null || b !== 'sealed work\n') assert.fail(`sealed.txt = ${JSON.stringify(b)} (${String(rerr)})`);
  assert.ok(!fs.existsSync(marker), 'something configured in the quarantined git-dir ran during the adopt');
});
