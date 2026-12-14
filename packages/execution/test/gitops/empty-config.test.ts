// Port of internal/polyforge/gitops/empty_config_test.go (polyforge#286 dev.29 D3b).
//
// The daemon's hub and carrier git calls read their global config from a
// daemon-owned empty file next to the external git-dirs, never from the
// null device. A null device replaced by a regular file holding text makes
// git fail on every call that reads it as config ("bad config line 1"); the
// daemon-owned file is checked and rebuilt before each use, so such text
// there never reaches git either.

import {
  bareRefSHA,
  mkBare,
  mkCapsule,
  mkTaskCapsule,
  mkTaskRepoWithWork,
  run,
  runIn,
  setIdentity,
  taskOpts,
  tempDir,
  testOpts,
  writeDirty,
} from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { clone, commitPush } from '../../src/gitops/index.ts';
import { taskRefName } from '../../src/gitops/gitops.ts';

const brokenNullText = 'bash: line 1: x: command not found\n';

// plantBrokenConfig writes the broken null device's bytes at p as a
// regular 0644 file.
function plantBrokenConfig(p: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o755 });
  fs.rmSync(p, { force: true });
  fs.writeFileSync(p, brokenNullText, { mode: 0o644 });
}

// assertEmptyConfig requires p to be a regular, empty, read-only file.
function assertEmptyConfig(p: string, when: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch (err) {
    assert.fail(`${when}: the daemon-owned empty config ${p}: ${String(err)}`);
  }
  const perm = st.mode & 0o777;
  if (!st.isFile() || st.size !== 0 || perm !== 0o444) {
    assert.fail(`${when}: ${p} is mode ${perm.toString(8)}, size ${st.size}; want a regular empty file, mode 0444`);
  }
}

test('TestCapsuleGitSurvivesBrokenNullDevice', { timeout: 120_000 }, async (t) => {
  setIdentity(t);

  // 1–2. A stand-in for a null device turned into a regular file holding
  // shell error text reproduces the failure: git refuses it as config.
  const standIn = path.join(tempDir(t), 'null');
  plantBrokenConfig(standIn);
  const repro = runIn(tempDir(t), { GIT_CONFIG_GLOBAL: standIn, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' }, 'git', 'config', '--list');
  if (repro.ok || !repro.out.includes('bad config line 1')) {
    assert.fail(`the stand-in must reproduce the failure: ok=${repro.ok} out=${repro.out}`);
  }

  // 3–5. The capsule clone succeeds with those bytes at the daemon-owned
  // path, and the file is an empty read-only regular file afterwards.
  const { o, bare: barePath } = testOpts(t, 'wi_nullclone');
  mkBare(barePath, false);
  const sym = run('git', '--git-dir', barePath, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  if (!sym.ok) assert.fail(`bare HEAD: ${sym.out}`);
  const { o: seed } = testOpts(t, 'wi_nullclone_seed');
  seed.remoteURL = barePath;
  await mkCapsule(seed);
  writeDirty(seed, 'seed.txt', 'seed\n');
  const sp = await commitPush(null, seed, 'seed');
  if (sp.err || !sp.pushed) assert.fail(`seed push: ${String(sp.err)}`);
  fs.rmSync(o.capsuleDir, { recursive: true, force: true });
  const cfg = path.join(path.dirname(o.gitDir), 'empty.config');
  plantBrokenConfig(cfg);
  try {
    await clone(null, o);
  } catch (err) {
    assert.fail(`Clone with a broken config at the daemon-owned path: ${String(err)}`);
  }
  assert.ok(fs.existsSync(path.join(o.capsuleDir, 'seed.txt')), 'the clone did not check the history out');
  assertEmptyConfig(cfg, 'after Clone');

  // 6. The carrier lane (a publish with a task repo) lands its ref with
  // the same bytes planted, and leaves the file empty again.
  const { o: to, base } = taskOpts(t, 'wi_nullcarrier');
  mkBare(to.remoteURL, false);
  await mkTaskCapsule(to);
  const workHead = mkTaskRepoWithWork(to.capsuleDir, 'demo-src', path.join(base, 'origin'));
  const tcfg = path.join(path.dirname(to.gitDir), 'empty.config');
  plantBrokenConfig(tcfg);
  const cp = await commitPush(null, to, 'boundary');
  if (cp.err) assert.fail(`CommitPush with a broken config at the daemon-owned path: ${cp.err.message}`);
  const c = bareRefSHA(to.remoteURL, taskRefName('demo-src'));
  if (!c.ok || c.sha !== workHead) {
    assert.fail(`carrier ref = ${JSON.stringify(c.sha)} (${c.ok}), want the task work head ${JSON.stringify(workHead)}`);
  }
  assertEmptyConfig(tcfg, 'after CommitPush');
});
