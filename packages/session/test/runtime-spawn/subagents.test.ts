// A claude step's subagent sidecars ride the main session's sync into the capsule (polyforge#286 dev.29 D1c). Go:
// internal/polyforge/runtime/subagents_test.go. The sidecars (<config>/projects/<cwd>/<uuid>/subagents/agent-*.jsonl
// and .meta.json) land beside the capsule transcript that first holds the conversation
// (session/session-<token>/subagents/), so a resumed dispatch never copies them a second time and a later sync never
// drops one. Tests marked "addition" have no Go counterpart.
//
// Every claude config dir is a temp dir; HOME is pointed at a temp dir where the code under test asks for it, so the
// operator's ~/.claude is never read.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join } from 'node:path';
import {
  DirRuntimeState, DirSession, DirSubagents, SpawnJournalFile, type SpawnJournalEntry,
} from '../../../execution/src/capsule/index.ts';
import { formatRFC3339NanoUTC } from '@polyforge/pf-core/gostd';
import { claudeProjectDirName } from '../../src/harness/index.ts';
import { sessionPathFor } from '../../../pf-engine/src/runtime/core/index.ts';
import { syncLiveTranscript } from '../../src/runtime/spawn/pitranscript.ts';
import { copyIfChanged, syncSubagentTranscripts } from '../../src/runtime/spawn/subagents.ts';

const testSession = '0b9f6a52-3c1d-4e8f-9a7b-1c2d3e4f5a6b';
const testSession2 = '1c0a7b63-4d2e-4f9a-8b8c-2d3e4f5a6b7c';

async function tempDir(t: TestContext): Promise<string> {
  const d = await mkdtemp(os.tmpdir() + '/D1c-tr-');
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}

/** Go: claudeHome — HOME pointed at a fresh dir; its .claude is the config dir every claude step runs on. */
async function claudeHome(t: TestContext): Promise<string> {
  const home = await tempDir(t);
  const had = Object.hasOwn(process.env, 'HOME');
  const old = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (had) process.env.HOME = old;
    else delete process.env.HOME;
  });
  return join(home, '.claude');
}

async function exists(p: string): Promise<boolean> {
  return stat(p).then(() => true, () => false);
}

async function readOrEmpty(p: string): Promise<string> {
  return readFile(p, 'utf8').catch(() => '');
}

/** Go: w224Journal — one spawn journal (one line per entry) under the capsule's runtime-state dir. */
async function w224Journal(capDir: string, entries: SpawnJournalEntry[]): Promise<void> {
  const journal = join(capDir, DirRuntimeState, SpawnJournalFile);
  await mkdir(dirname(journal), { recursive: true });
  await writeFile(journal, entries.map((e) => JSON.stringify(e) + '\n').join(''));
}

/** Go: claudeLine — one claude dispatch's honest journal line: its own token-named capsule transcript and its uuid. */
function claudeLine(capDir: string, token: string, session: string, resume: boolean): SpawnJournalEntry {
  return {
    step_id: 'build', spawn_token: token, pid: process.pid,
    started_at: formatRFC3339NanoUTC(BigInt(Date.now()) * 1_000_000n), spawn_n: 1,
    resume, transcript: sessionPathFor(capDir, token),
    harness: 'claude', harness_session: session,
  };
}

/** Go: nativeSidecars — writes the native subagents dir of one claude session. */
async function nativeSidecars(configDir: string, capDir: string, session: string, files: Record<string, string>): Promise<string> {
  const dir = join(configDir, 'projects', claudeProjectDirName(capDir), session, 'subagents');
  await mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
  return dir;
}

// AC1: every subagent sidecar of the session is copied beside the conversation's first capsule transcript; a resumed
// dispatch of the same native session adds no second copy; a later sync carries a grown or new sidecar and never
// removes one whose native file is gone; another native session of the job keeps its own directory.
test('TestSyncSubagentTranscriptsClaude: sidecars land beside the first transcript, refresh, and are never dropped', { timeout: 20_000 }, async (t) => {
  const root = await tempDir(t);
  const capDir = join(root, 'cap');
  await mkdir(join(capDir, DirSession), { recursive: true });
  const configDir = join(root, '.claude');
  const native = await nativeSidecars(configDir, capDir, testSession, {
    'agent-a01.jsonl': '{"type":"user","isSidechain":true}\n',
    'agent-a01.meta.json': '{"description":"read note","toolUseId":"toolu_1","finished":false}',
  });
  await w224Journal(capDir, [
    claudeLine(capDir, 'fp', testSession, false),
    { step_id: 'spec', spawn_token: 'fp#1', spawn_n: 2, transcript: sessionPathFor(capDir, 'fp#1'), harness: 'pi' },
    claudeLine(capDir, 'fp#2', testSession, true),
  ]);
  await syncSubagentTranscripts(configDir, capDir);
  const first = join(capDir, DirSession, 'session-fp', DirSubagents);
  for (const name of ['agent-a01.jsonl', 'agent-a01.meta.json']) {
    const got = await readOrEmpty(join(first, name));
    const want = await readOrEmpty(join(native, name));
    assert.ok(got === want && got !== '', `${name}: capsule copy ${JSON.stringify(got)}, native ${JSON.stringify(want)}`);
  }
  for (const other of ['session-fp#2', 'session-fp#1']) {
    assert.equal(await exists(join(capDir, DirSession, other)), false, `a second copy landed beside ${other}`);
  }

  // a later sync: one sidecar grew, one is new, the meta finished
  await nativeSidecars(configDir, capDir, testSession, {
    'agent-a01.jsonl': '{"type":"user","isSidechain":true}\n{"type":"assistant","isSidechain":true}\n',
    'agent-a01.meta.json': '{"description":"read note","toolUseId":"toolu_1","finished":true}',
    'agent-b02.jsonl': '{"type":"user","isSidechain":true}\n',
  });
  await syncSubagentTranscripts(configDir, capDir);
  for (const name of ['agent-a01.jsonl', 'agent-a01.meta.json', 'agent-b02.jsonl']) {
    assert.equal(await readOrEmpty(join(first, name)), await readOrEmpty(join(native, name)), `${name} after the second sync`);
  }

  // the native sidecars are gone (~/.claude pruned): the capsule copies stay; a second native session gets its own dir
  await rm(native, { recursive: true, force: true });
  await nativeSidecars(configDir, capDir, testSession2, { 'agent-c03.jsonl': '{}\n' });
  await w224Journal(capDir, [
    claudeLine(capDir, 'fp', testSession, false),
    claudeLine(capDir, 'fp#2', testSession, true),
    claudeLine(capDir, 'fp#3', testSession2, false),
  ]);
  await syncSubagentTranscripts(configDir, capDir);
  assert.ok(await readOrEmpty(join(first, 'agent-b02.jsonl')) !== '' && await readOrEmpty(join(first, 'agent-a01.jsonl')) !== '',
    'a capsule copy was dropped when its native file went away');
  assert.equal(await readOrEmpty(join(capDir, DirSession, 'session-fp#3', DirSubagents, 'agent-c03.jsonl')), '{}\n',
    'the second session\'s sidecar is not beside its own transcript');
});

// The journal is agent-writable: a claude line whose transcript is not the token-derived capsule path, or whose token
// names a path, gets no copy.
test('TestSyncSubagentTranscriptsRefusesForgedLines: forged journal lines get no copy', { timeout: 20_000 }, async (t) => {
  const root = await tempDir(t);
  const capDir = join(root, 'cap');
  await mkdir(join(capDir, DirSession), { recursive: true });
  const configDir = join(root, '.claude');
  await nativeSidecars(configDir, capDir, testSession, { 'agent-a01.jsonl': '{}\n' });
  const outside = join(root, 'outside', 'session-x.jsonl');
  const forged = { ...claudeLine(capDir, 'fp', testSession, false), transcript: outside };
  const slashed = claudeLine(capDir, '../fp', testSession, false);
  await w224Journal(capDir, [forged, slashed]);
  await syncSubagentTranscripts(configDir, capDir);
  assert.equal(await exists(join(root, 'outside')), false, 'a forged transcript path received the sidecars');
  assert.deepEqual(await readdir(join(capDir, DirSession)), [], 'a forged line produced capsule files');
});

// The seal/pause/bounded-fail sync carries the subagent sidecars with the main session.
test('TestSyncLiveTranscriptCarriesClaudeSubagents: the seal sync carries the sidecars with the main session', { timeout: 20_000 }, async (t) => {
  const root = await tempDir(t);
  const capDir = join(root, 'cap');
  await mkdir(join(capDir, DirSession), { recursive: true });
  const configDir = await claudeHome(t); // the seal sync reads $HOME/.claude (polyforge#292)
  const mainNative = join(configDir, 'projects', claudeProjectDirName(capDir), testSession + '.jsonl');
  await mkdir(dirname(mainNative), { recursive: true });
  await writeFile(mainNative, '{"type":"assistant"}\n');
  await nativeSidecars(configDir, capDir, testSession, { 'agent-a01.jsonl': '{"type":"assistant"}\n' });
  await w224Journal(capDir, [claudeLine(capDir, 'fp', testSession, false)]);
  await syncLiveTranscript({ harnessRoot: root }, capDir);
  assert.notEqual(await readOrEmpty(sessionPathFor(capDir, 'fp')), '', 'the main session was not synced');
  assert.notEqual(await readOrEmpty(join(capDir, DirSession, 'session-fp', DirSubagents, 'agent-a01.jsonl')), '',
    'the subagent sidecar did not ride the seal sync');
});

// The copy never reads through a symlink at the source.
test('TestCopyIfChangedRefusesSymlinkSource: a symlinked source is refused and nothing is written', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  const target = join(dir, 'elsewhere.jsonl');
  await writeFile(target, 'secret\n');
  const src = join(dir, 'agent-a.jsonl');
  await symlink(target, src);
  const dst = join(dir, 'copy.jsonl');
  await assert.rejects(copyIfChanged(src, dst), { message: `${src} is not a regular file` }, 'a symlinked source was copied');
  assert.equal(await exists(dst), false, 'the destination was written');
});

// ---- additions (no Go test): copyIfChanged's destination side and its up-to-date skip

test('addition: copyIfChanged refuses a symlink destination and never writes through it', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  const src = join(dir, 'agent-a.jsonl');
  await writeFile(src, 'body\n');
  const victim = join(dir, 'victim.txt');
  await writeFile(victim, 'victim\n');
  const dst = join(dir, 'copy.jsonl');
  await symlink(victim, dst);
  await assert.rejects(copyIfChanged(src, dst), { message: `${dst} is a symlink` });
  assert.equal(await readFile(victim, 'utf8'), 'victim\n');
});

test('addition: copyIfChanged skips an up-to-date destination and refreshes a stale one', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  const src = join(dir, 'agent-a.jsonl');
  const dst = join(dir, 'copy.jsonl');
  await writeFile(src, 'v1\n');
  await copyIfChanged(src, dst);
  assert.equal(await readFile(dst, 'utf8'), 'v1\n');
  const whole = Math.floor(Date.now() / 1000) * 1000;
  // same size, dst written no earlier than src: kept (a planted same-size body proves no copy happened)
  await writeFile(dst, 'XX\n');
  await utimes(src, new Date(whole - 5_000), new Date(whole - 5_000));
  await utimes(dst, new Date(whole - 5_000), new Date(whole - 5_000));
  await copyIfChanged(src, dst);
  assert.equal(await readFile(dst, 'utf8'), 'XX\n', 'an up-to-date destination was rewritten');
  // same size, dst older than src: refreshed
  await utimes(dst, new Date(whole - 6_000), new Date(whole - 6_000));
  await copyIfChanged(src, dst);
  assert.equal(await readFile(dst, 'utf8'), 'v1\n');
  // a different size: refreshed
  await writeFile(src, 'v2 longer\n');
  await copyIfChanged(src, dst);
  assert.equal(await readFile(dst, 'utf8'), 'v2 longer\n');
  // a missing source rejects with Go's *PathError text
  await assert.rejects(copyIfChanged(join(dir, 'gone.jsonl'), dst), { message: `lstat ${join(dir, 'gone.jsonl')}: no such file or directory` });
});
