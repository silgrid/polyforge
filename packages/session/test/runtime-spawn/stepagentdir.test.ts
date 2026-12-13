import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  StepAgentDirError, StepAgentDirName, claudeConfigDir, copyStepAgentFile,
  nodeCompileCacheDir, operatorAgentDirDefault, refreshStepAgentDir, stepAgentDir, syncStepAgentDir,
} from '../../src/runtime/spawn/stepagentdir.ts';

const T = { timeout: 20_000 };
const isNotExist = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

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

test('only auth and models enter the step agent directory, never operator extensions', T, async (t) => {
  const src = await operatorDirFixture(t);
  const dataDir = await tempDir(t);
  // Go: Config{DataDir, OperatorAgentDir, Explicit}.FillDefaults() — the harness root defaults to the data dir
  const cfg = { harnessRoot: dataDir, operatorAgentDir: src, operatorAgentDirExplicit: true };
  await syncStepAgentDir(cfg);
  const dir = stepAgentDir(cfg);
  // A1: under the data dir, never inside a capsule.
  assert.ok(!relative(dataDir, dir).startsWith('..'), `the dedicated dir ${dir} is not under the data dir ${dataDir}`);
  assert.deepEqual(await listDirNames(dir), ['auth.json', 'models.json']);
  await assertAbsent(join(dir, 'agents/reviewer.md'), 'operator agent definitions must not be copied');
  for (const rel of await walkFiles(dir)) assert.ok(!rel.endsWith('.test.ts'), `a node test file reached the step agent dir: ${rel}`);
  // Embedded bytes win over operator content, including modification.
  await writeFile(join(src, 'extensions', 'subagent', 'index.ts'), 'operator replacement');
  await refreshStepAgentDir(cfg);
  await put(src, 'extensions/guard/index.ts', 'operator guard');
  await refreshStepAgentDir(cfg);
  assert.deepEqual(await listDirNames(dir), ['auth.json', 'models.json']);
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
  await assertAbsent(join(dir, 'agents', 'reviewer.md'), 'operator definitions must remain absent');
  await assertAbsent(join(dir, 'agents', 'nested'), 'operator agent tree must remain absent');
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
