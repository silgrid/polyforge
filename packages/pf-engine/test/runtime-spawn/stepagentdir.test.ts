// stepagentdir.test.ts — the dedicated step agent directory (polyforge#286 dev.29 D1c; Go:
// internal/polyforge/runtime/stepagentdir_test.go, ported by name): the minimal-set invariant, the copy (not link)
// discipline, the re-sync on a changed source, the placement under the harness root, and the loud refusal when an
// explicitly configured source carries no credentials. Go's Config.FillDefaults is not ported here (runtime/core
// fill): where a Go test fills defaults, the port passes the filled value (harnessRoot = the data dir).
//
// Every operator agent dir is a temp fixture; no test reads the real operator dirs or starts a process.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  StepAgentDirError, StepAgentDirName, StepAgentSessionsDirName, claudeConfigDir, copyStepAgentFile,
  installEmbeddedTree, nodeCompileCacheDir, operatorAgentDirDefault, refreshStepAgentDir, refreshStepAgentMinimalSet,
  stepAgentDir, stepAgentSessionsDir, syncStepAgentDir, validateEmbeddedStepAgentDir,
} from '../../src/runtime/spawn/stepagentdir.ts';
import { stepAgentAssets } from '../../src/runtime/spawn/stepagentassets.ts';
import { PiDispatchError, PiReasonResources } from '../../src/runtime/spawn/picompat.ts';
import { isNotExist } from '@polyforge/pf-core/gostd';

const T = { timeout: 20_000 };

/** A fresh temp dir, removed after the test. */
async function tempDir(t: TestContext): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'D1c-sad-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}

async function put(root: string, rel: string, body: string, mode = 0o644): Promise<void> {
  const p = join(root, rel);
  await mkdir(dirname(p), { recursive: true, mode: 0o755 });
  await writeFile(p, body, { mode });
}

/** The embedded bytes of rel (Go: stepagentassets.FS.ReadFile). */
function embedded(rel: string): Buffer {
  const s = stepAgentAssets.get(rel);
  assert.ok(s !== undefined, `${rel} is not embedded`);
  return Buffer.from(s, 'utf8');
}

async function assertAbsent(p: string, msg: string): Promise<void> {
  await assert.rejects(stat(p), (err) => isNotExist(err), msg);
}

/** Every regular file under dir (relative paths). */
async function walkFiles(dir: string): Promise<string[]> {
  const ents = await readdir(dir, { recursive: true, withFileTypes: true });
  return ents.filter((e) => e.isFile()).map((e) => relative(dir, join(e.parentPath, e.name)));
}

// operatorDirFixture lays out a realistic operator agent directory: the minimal set AND the isolation set
// (settings.json declaring a user-level package — the reinstall-poison shape — plus the other instruction surfaces
// that must never be snapshotted).
async function operatorDirFixture(t: TestContext): Promise<string> {
  const src = await tempDir(t);
  await put(src, 'auth.json', '{"token":"operator-secret"}');
  await put(src, 'models.json', '{"providers":{"x":{}}}');
  await chmod(join(src, 'models.json'), 0o600);
  await put(src, 'agents/reviewer.md', '# reviewer subagent\n');
  // the subagent TOOL: one of the two extensions the snapshot carries
  await put(src, 'extensions/subagent/index.ts', '// subagent tool\n');
  await put(src, 'extensions/subagent/agents.ts', '// subagent discovery\n');
  await put(src, 'agents/nested/deep.md', '# nested subagent\n');
  // the isolation set — none of this may ever be copied
  await put(src, 'settings.json', '{"packages":["npm:pi-background-tasks"]}');
  await put(src, 'keybindings.json', '{}');
  await put(src, 'mcp.json', '{}');
  await put(src, 'AGENTS.md', 'operator context\n');
  await put(src, 'extensions/ext.js', '// operator extension\n');
  await put(src, 'extensions/polyforge/index.ts', '// interactive-session extension\n');
  await put(src, 'skills/op/SKILL.md', 'operator skill\n');
  return src;
}

/** os.ReadDir's names (name-sorted). */
async function listDirNames(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort();
}

/** Sets (or, with undefined, unsets) an env var for the rest of the test. */
function setEnv(t: TestContext, key: string, value: string | undefined): void {
  const had = Object.hasOwn(process.env, key);
  const old = process.env[key];
  t.after(() => {
    if (had) process.env[key] = old;
    else delete process.env[key];
  });
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/** Runs fn with process.stderr.write captured; answers what was written. */
async function captureStderr(fn: () => Promise<void>): Promise<string> {
  const orig = process.stderr.write;
  let out = '';
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stderr.write = orig;
  }
  return out;
}

test('TestStepAgentDirMinimalSetAndPlacement: exactly the minimal set, under the harness root, embedded resources win', T, async (t) => {
  const src = await operatorDirFixture(t);
  const dataDir = await tempDir(t);
  // Go: Config{DataDir, OperatorAgentDir, Explicit}.FillDefaults() — the harness root defaults to the data dir
  const cfg = { harnessRoot: dataDir, operatorAgentDir: src, operatorAgentDirExplicit: true };
  await syncStepAgentDir(cfg);
  const dir = stepAgentDir(cfg);
  // A1: under the data dir, never inside a capsule.
  assert.ok(!relative(dataDir, dir).startsWith('..'), `the dedicated dir ${dir} is not under the data dir ${dataDir}`);
  // A2: EXACTLY the enumerated set.
  assert.deepEqual(await listDirNames(dir), ['agents', 'auth.json', 'extensions', 'models.json'],
    'the dedicated dir must hold exactly auth.json/models.json/agents/extensions');
  // the station-owned worker definition is embedded, regardless of the operator's reviewer definition
  await stat(join(dir, 'agents/worker.md'));
  await assertAbsent(join(dir, 'agents/reviewer.md'), 'operator agent definitions must not be copied');
  // extensions/ carries the allowlisted extensions and NOTHING else (name-sorted: guard before subagent)
  assert.deepEqual(await listDirNames(join(dir, 'extensions')), ['guard', 'subagent'], 'extensions/ must hold exactly guard and subagent');
  for (const rel of ['extensions/subagent/index.ts', 'extensions/guard/index.ts', 'extensions/guard/rules.ts', 'extensions/guard/access.ts', 'extensions/guard/match.ts']) {
    await stat(join(dir, rel));
  }
  // the guard extension rides the same embed: the installed bytes are the embedded bytes, and a test file never
  // reaches the step dir
  for (const rel of ['extensions/guard/index.ts', 'extensions/guard/rules.ts', 'extensions/guard/access.ts', 'extensions/guard/match.ts']) {
    assert.ok((await readFile(join(dir, rel))).equals(embedded(rel)), `the guard file ${rel} must match the embedded bytes`);
  }
  for (const rel of await walkFiles(dir)) assert.ok(!rel.endsWith('.test.ts'), `a node test file reached the step agent dir: ${rel}`);
  // Embedded bytes win over operator content, including modification.
  await writeFile(join(src, 'extensions', 'subagent', 'index.ts'), 'operator replacement');
  await refreshStepAgentDir(cfg);
  assert.ok((await readFile(join(dir, 'extensions', 'subagent', 'index.ts'))).equals(embedded('extensions/subagent/index.ts')),
    'embedded extension was replaced');
  // the same discipline for the guard: an operator-placed guard file never replaces the embedded one
  await put(src, 'extensions/guard/index.ts', 'operator guard');
  await refreshStepAgentDir(cfg);
  for (const rel of ['extensions/guard/index.ts', 'extensions/guard/rules.ts', 'extensions/guard/access.ts', 'extensions/guard/match.ts']) {
    assert.ok((await readFile(join(dir, rel))).equals(embedded(rel)), `the embedded ${rel} was replaced by operator content`);
  }
  // models.json keeps the source mode (0600 here)
  assert.equal((await stat(join(dir, 'models.json'))).mode & 0o777, 0o600, 'models.json must keep the source mode 0600');
  // credentials land 0600 and are a COPY (no symlink into the operator's directory, which would re-open the whole dir)
  const st = await lstat(join(dir, 'auth.json'));
  assert.ok(!st.isSymbolicLink(), 'auth.json must be a copy, never a symlink into the operator agent dir');
  assert.equal(st.mode & 0o777, 0o600, 'auth.json must be 0600');
});

test('TestStepAgentDirNeverCopiesSettings: no settings.json and no package declaration anywhere', T, async (t) => {
  const src = await operatorDirFixture(t);
  const cfg = { harnessRoot: await tempDir(t), operatorAgentDir: src };
  await syncStepAgentDir(cfg);
  // the whole tree, not just the top level
  const dir = stepAgentDir(cfg);
  for (const rel of await walkFiles(dir)) {
    assert.notEqual(rel.split('/').at(-1), 'settings.json', `settings.json (the user-level package declaration) was copied to ${rel}`);
    const raw = await readFile(join(dir, rel), 'utf8');
    assert.ok(!raw.includes('pi-background-tasks'), `a background-task package declaration reached ${rel}`);
  }
});

test('TestStepAgentDirResyncFollowsSourceAndPrunesExtras: rotation re-copied, vanished source dropped, extras pruned', T, async (t) => {
  const src = await operatorDirFixture(t);
  const cfg = { harnessRoot: await tempDir(t), operatorAgentDir: src };
  await syncStepAgentDir(cfg);
  const dir = stepAgentDir(cfg);
  // an operator credential rotation (size+mtime change) is picked up by the next sync — the per-spawn re-check
  const rotated = '{"token":"rotated-secret-value"}';
  const authSrc = join(src, 'auth.json');
  await writeFile(authSrc, rotated);
  const future = new Date(Date.now() + 2000);
  await utimes(authSrc, future, future);
  // something (a stray write, an older layout) put extras in the dedicated dir: the sync restores the minimal set
  await writeFile(join(dir, 'settings.json'), '{"packages":["npm:x"]}');
  await mkdir(join(dir, 'extensions', 'stray'), { recursive: true });
  // a source file that disappeared must disappear here too
  await rm(join(src, 'models.json'));
  await rm(join(src, 'agents', 'reviewer.md'));
  await syncStepAgentDir(cfg);
  assert.equal(await readFile(join(dir, 'auth.json'), 'utf8'), rotated, 'the rotated credentials were not re-copied');
  await assertAbsent(join(dir, 'models.json'), 'a models.json the source no longer has must be dropped');
  await stat(join(dir, 'agents', 'worker.md')); // the built-in worker must survive refresh
  await assertAbsent(join(dir, 'agents', 'reviewer.md'), 'operator definitions must remain absent');
  await assertAbsent(join(dir, 'agents', 'nested'), 'operator agent tree must remain absent');
  await stat(join(dir, 'extensions', 'subagent', 'index.ts')); // the subagent extension must survive the prune
  await stat(join(dir, 'extensions', 'guard', 'index.ts')); // the guard extension must survive the prune
  for (const extra of ['settings.json', 'extensions/stray']) {
    await assertAbsent(join(dir, extra), `the sync must prune ${extra} from the dedicated dir`);
  }
});

// The per-spawn refresh touches only the allowlisted members: an extra entry is left alone (a live step process may
// be using the directory); the prune is the station-start sync's job.
test('TestStepAgentDirPerSpawnRefreshNeverPrunes: refresh keeps extras, the station-start sync prunes them', T, async (t) => {
  const src = await operatorDirFixture(t);
  const cfg = { harnessRoot: await tempDir(t), operatorAgentDir: src };
  await syncStepAgentDir(cfg);
  const dir = stepAgentDir(cfg);
  const extra = join(dir, 'extra.txt');
  await writeFile(extra, 'x');
  // the embedded extension is immutable and survives any operator edit or deletion
  await stat(join(dir, 'extensions', 'subagent', 'index.ts'));
  await refreshStepAgentDir(cfg);
  await stat(extra); // the per-spawn refresh must not prune
  // the next station start prunes the extra
  await syncStepAgentDir(cfg);
  await assertAbsent(extra, 'the station-start sync must prune extra.txt');
});

test('TestStepAgentDirExplicitSourceWithoutCredentialsRefuses: explicit refuses typed, the implicit default carries on', T, async (t) => {
  const src = await tempDir(t); // configured, but no auth.json
  const cfg = { harnessRoot: await tempDir(t), operatorAgentDir: src, operatorAgentDirExplicit: true };
  await assert.rejects(syncStepAgentDir(cfg), (err) => err instanceof StepAgentDirError,
    'an explicitly configured source without credentials must refuse with the typed StepAgentDirError');
  // the implicit default (no flag/env) carries on instead: the harness adapter may hold its credentials elsewhere
  const cfg2 = { harnessRoot: await tempDir(t), operatorAgentDir: src };
  await captureStderr(() => syncStepAgentDir(cfg2));
  await stat(stepAgentDir(cfg2)); // the dedicated dir must exist even without credentials
});

test('TestStepAgentDirDefaultsAndSessionsAreSeparate: harness-root derivations, claude on $HOME/.claude', T, async (t) => {
  // FillDefaults half (harness root ← data dir, operator dir ← default, explicit = false) is runtime/core fill; here
  // the filled root is passed in and the default source is checked through operatorAgentDirDefault.
  const dataDir = await tempDir(t);
  const cfg = { harnessRoot: dataDir };
  assert.notEqual(operatorAgentDirDefault(), '', 'the source defaults to the operator agent dir');
  assert.equal(stepAgentDir(cfg), join(dataDir, StepAgentDirName), 'the dedicated dir must derive from the harness root');
  assert.equal(stepAgentSessionsDir(cfg), join(dataDir, StepAgentSessionsDirName), 'the session store must derive from the harness root');
  assert.ok(!relative(dataDir, stepAgentDir(cfg)).startsWith('..'), 'the dedicated dir is not under the data dir');
  // polyforge#292: claude has no dir under the harness root — every claude process runs on the operator's
  // $HOME/.claude, whatever the root (and an inherited CLAUDE_CONFIG_DIR does not move it: the spawners strip it)
  const home = await tempDir(t);
  setEnv(t, 'HOME', home);
  setEnv(t, 'CLAUDE_CONFIG_DIR', join(await tempDir(t), 'elsewhere'));
  assert.equal(claudeConfigDir(), join(home, '.claude'), 'claude config dir must be the operator\'s');
  // no HOME: the account's home from the password database, the dir the claude child resolves too (Node's
  // os.homedir()) — never "" while one exists, never a relative path
  let account = '';
  try {
    account = userInfo().homedir;
  } catch {
    account = '';
  }
  if (account !== '') {
    process.env.HOME = '';
    assert.equal(claudeConfigDir(), join(account, '.claude'), 'claude config dir without HOME must be the account\'s');
    process.env.HOME = home;
  }
  // an explicit harness-root override moves the whole tree, never just one dir (polyforge#171 unification)
  const over = { harnessRoot: await tempDir(t) };
  assert.notEqual(over.harnessRoot, dataDir);
  assert.equal(stepAgentDir(over), join(over.harnessRoot, StepAgentDirName), 'the harness-root override did not move the agent dir');
  assert.equal(stepAgentSessionsDir(over), join(over.harnessRoot, StepAgentSessionsDirName), 'the harness-root override did not move the sessions');
  // the sessions live OUTSIDE the dedicated agent dir, so the minimal set stays exactly the enumerated one
  assert.ok(relative(stepAgentDir(cfg), stepAgentSessionsDir(cfg)).startsWith('..'),
    'the session store must not sit inside the dedicated agent dir');
});

// TestStepAgentDirRefreshAfterOperatorExtensionDeleted pins the residual use case of polyforge#227 AC3: the operator
// deletes the extension from their own agent directory (and a damaged snapshot loses it too), and the next per-spawn
// refresh restores every built-in file from the embed while leaving operator files the snapshot legitimately carries
// alone — the refresh never prunes.
test('TestStepAgentDirRefreshAfterOperatorExtensionDeleted: refresh restores every built-in file, never prunes', T, async (t) => {
  const src = await operatorDirFixture(t);
  const cfg = { harnessRoot: await tempDir(t), operatorAgentDir: src, operatorAgentDirExplicit: true };
  await syncStepAgentDir(cfg);
  const dir = stepAgentDir(cfg);
  await rm(join(src, 'extensions', 'subagent'), { recursive: true, force: true });
  await rm(join(dir, 'extensions', 'subagent'), { recursive: true, force: true });
  await rm(join(dir, 'extensions', 'guard'), { recursive: true, force: true });
  await refreshStepAgentDir(cfg);
  for (const rel of [
    'agents/worker.md',
    'extensions/subagent/index.ts',
    'extensions/subagent/agents.ts',
    'extensions/subagent/SOURCE.md',
    'extensions/guard/index.ts',
    'extensions/guard/rules.ts',
    'extensions/guard/access.ts',
    'extensions/guard/match.ts',
  ]) {
    assert.ok((await readFile(join(dir, rel))).equals(embedded(rel)), `after refresh ${rel} differs from the embedded resource`);
  }
  // the refresh never prunes: a file the snapshot carries beyond the minimal set survives it
  const stray = join(dir, 'step-agent-notes.txt');
  await writeFile(stray, 'kept\n');
  await refreshStepAgentDir(cfg);
  await stat(stray);
});

// TestExportPiSubagentProbeStepAgent (polyforge#228 AC2): the manual entry the live probe's scratch flow uses. With
// PF_PROBE_EXPORT_DIR set it runs the SAME refresh the station runs over an empty scratch source and writes the
// resulting step-agent copy there; its built-in resources must be the embedded bytes.
const probeExportDir = process.env.PF_PROBE_EXPORT_DIR ?? '';
test('TestExportPiSubagentProbeStepAgent: export a refreshed step-agent copy for the live probe',
  { ...T, skip: probeExportDir === '' ? 'set PF_PROBE_EXPORT_DIR to export a refreshed step-agent copy for the live probe' : false },
  async (t) => {
    await refreshStepAgentMinimalSet(await tempDir(t), probeExportDir);
    for (const rel of ['agents/worker.md', 'extensions/subagent/index.ts', 'extensions/subagent/agents.ts']) {
      assert.ok((await readFile(join(probeExportDir, rel))).equals(embedded(rel)), `the exported ${rel} is not the embedded resource`);
    }
  });

// ---------------------------------------------------------------------------
// No Go test of their own in stepagentdir_test.go: the gate the spawner runs (compatibility_test.go
// TestPiCompatReasons/resources, its directory half), the copy discipline's no-op, the warning text, the defaults.

test('validateEmbeddedStepAgentDir: a missing or altered built-in file is a pi_resources refusal naming it', T, async (t) => {
  const dir = await tempDir(t);
  // the pre-#227 subset plus SOURCE.md and the guard's other files, missing its index.ts: the full built-in set is the unit
  for (const rel of ['agents/worker.md', 'extensions/subagent/index.ts', 'extensions/subagent/agents.ts', 'extensions/subagent/SOURCE.md',
    'extensions/guard/rules.ts', 'extensions/guard/access.ts', 'extensions/guard/match.ts']) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), embedded(rel));
  }
  await assert.rejects(validateEmbeddedStepAgentDir(dir), (err) => {
    assert.ok(err instanceof PiDispatchError, `want PiDispatchError, got ${String(err)}`);
    assert.equal(err.kind, PiReasonResources);
    assert.equal(err.reason(), 'pi_resources');
    assert.equal(err.reasonDetail, 'embedded resource validation failed: extensions/guard/index.ts');
    assert.equal(err.target, dir);
    assert.equal(err.stage, 'resources');
    assert.ok(isNotExist(err.cause), 'an unreadable file carries the read error');
    for (const want of ['embedded resource validation failed', 'extensions/guard/index.ts']) assert.ok(err.message.includes(want), err.message);
    return true;
  });
  // present but altered: the same refusal, no cause
  await writeFile(join(dir, 'extensions/guard/index.ts'), 'tampered');
  await assert.rejects(validateEmbeddedStepAgentDir(dir), (err) => {
    assert.ok(err instanceof PiDispatchError);
    assert.equal(err.reasonDetail, 'embedded resource validation failed: extensions/guard/index.ts');
    assert.equal(err.cause, undefined);
    return true;
  });
  // a refreshed snapshot passes
  const fresh = await tempDir(t);
  await refreshStepAgentMinimalSet(await tempDir(t), fresh);
  await validateEmbeddedStepAgentDir(fresh);
});

test('copyStepAgentFile: an unchanged pair is a no-op (mtime compared to the millisecond), a change re-copies', T, async (t) => {
  const d = await tempDir(t);
  const src = join(d, 'src.json');
  const dst = join(d, 'out', 'dst.json');
  await writeFile(src, '{"k":1}', { mode: 0o640 });
  await chmod(src, 0o640);
  // many sub-millisecond source mtimes: after a copy the next call must never rewrite (same inode)
  for (let i = 0; i < 25; i++) {
    const s = 1_733_300_000 + i * 0.007_131 + 0.000_123;
    await utimes(src, s, s);
    await copyStepAgentFile(src, dst, 0);
    const first = await stat(dst, { bigint: true });
    const ss = await stat(src, { bigint: true });
    assert.equal(first.mtimeNs / 1_000_000n, ss.mtimeNs / 1_000_000n, 'dst mtime must equal src mtime to the millisecond');
    await copyStepAgentFile(src, dst, 0);
    const second = await stat(dst, { bigint: true });
    assert.equal(second.ino, first.ino, `iteration ${i}: an unchanged pair must not be rewritten`);
  }
  assert.equal((await stat(dst)).mode & 0o777, 0o640, 'mode 0 keeps the source permission bits');
  await writeFile(src, '{"k":22}');
  await copyStepAgentFile(src, dst, 0o600);
  assert.equal(await readFile(dst, 'utf8'), '{"k":22}');
  assert.equal((await stat(dst)).mode & 0o777, 0o600);
  await assert.rejects(copyStepAgentFile(join(d, 'missing.json'), dst, 0), (err) => {
    assert.ok(err instanceof StepAgentDirError);
    assert.equal(err.dir, join(d, 'out'));
    assert.ok(isNotExist(err.err));
    return true;
  });
});

test('installEmbeddedTree: installs the embedded subtree 0644, skips equal bytes, refuses an unknown source', T, async (t) => {
  const dst = join(await tempDir(t), 'ext', 'guard');
  await installEmbeddedTree('extensions/guard', dst);
  assert.deepEqual(await listDirNames(dst), ['access.ts', 'index.ts', 'match.ts', 'rules.ts']);
  for (const rel of ['access.ts', 'index.ts', 'match.ts', 'rules.ts']) {
    assert.ok((await readFile(join(dst, rel))).equals(embedded('extensions/guard/' + rel)));
    assert.equal((await stat(join(dst, rel))).mode & 0o777, 0o644);
  }
  const before = await stat(join(dst, 'index.ts'));
  await installEmbeddedTree('extensions/guard', dst);
  assert.equal((await stat(join(dst, 'index.ts'))).ino, before.ino, 'equal bytes are not rewritten');
  await assert.rejects(installEmbeddedTree('extensions/nope', join(await tempDir(t), 'x')), (err) => err instanceof StepAgentDirError);
});

test('refreshStepAgentDir: the implicit default without auth.json warns on stderr with Go\'s text', T, async (t) => {
  const src = await tempDir(t);
  const cfg = { harnessRoot: await tempDir(t), operatorAgentDir: src };
  const out = await captureStderr(() => refreshStepAgentDir(cfg));
  assert.equal(out, `runtime: the operator agent dir ${src} carries no auth.json — the dedicated step agent directory is synced without model service credentials (the harness adapter may hold them elsewhere)\n`);
  // the explicit source refuses with Go's wrapped text, naming the dedicated dir
  await assert.rejects(refreshStepAgentDir({ ...cfg, operatorAgentDirExplicit: true }), (err) => {
    assert.ok(err instanceof StepAgentDirError);
    assert.equal(err.dir, stepAgentDir(cfg));
    assert.equal(err.message, `runtime: the dedicated step agent directory ${stepAgentDir(cfg)} could not be synced from the operator agent dir — the spawn is refused rather than run degraded: the configured operator agent dir ${src} carries no readable auth.json — a step agent without credentials is a dead end, never a silent degradation`);
    return true;
  });
});

test('operatorAgentDirDefault / nodeCompileCacheDir: $HOME/.pi/agent (relative without HOME), <data>/node-compile-cache', T, async (t) => {
  const home = await tempDir(t);
  setEnv(t, 'HOME', home);
  assert.equal(operatorAgentDirDefault(), join(home, '.pi', 'agent'));
  process.env.HOME = '';
  assert.equal(operatorAgentDirDefault(), join('.pi', 'agent'));
  delete process.env.HOME; // setEnv's after hook restores the original
  assert.equal(operatorAgentDirDefault(), join('.pi', 'agent'));
  assert.equal(nodeCompileCacheDir('/data'), '/data/node-compile-cache');
  assert.equal(stepAgentDir({}), StepAgentDirName, 'a bare config answers the un-homed relative path');
});
