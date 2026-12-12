// The live-transcript face (polyforge#286 dev.29 D1c). Go: internal/polyforge/runtime/pitranscript_test.go, plus
// TestSyncLiveTranscriptClaude (claudespawn_test.go) and the locator half of TestSpawnPiSessionDirIsWhereTheLocatorLooks
// (spawn_test.go; its buildCmd half lives with spawn.ts). The per-dispatch rule (liveTranscript): a resumed pi
// dispatch's live transcript is the capsule file it appends to (the predecessor's declared destination, validated —
// never verbatim from the agent-writable journal); every other dispatch resolves through locateTranscript. The
// commit-boundary sync consumes the same function. Tests marked "addition" have no Go counterpart.
//
// Every directory is a fresh temp dir; HOME is pointed at a temp dir wherever the code under test asks for the claude
// config dir, so the operator's ~/.claude is never read.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { lutimes, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join } from 'node:path';
import {
  DirRuntimeState, DirSession, SpawnJournalFile, type SpawnJournalEntry,
} from '../../../execution/src/capsule/index.ts';
import { formatRFC3339NanoUTC } from '@polyforge/pf-core/gostd';
import { claudeProjectDirName } from '../../src/harness/index.ts';
import { sessionPathFor } from '../../../pf-engine/src/runtime/core/index.ts';
import { StepAgentSessionsDirName, stepAgentSessionsDir } from '../../src/runtime/spawn/stepagentdir.ts';
import {
  liveTranscript, locateLiveTranscript, locateSlackMs, locateTranscript, piSessionDir, piSessionDirName,
  syncLiveTranscript, trustedResumeTranscript, trustedTranscriptDest,
} from '../../src/runtime/spawn/pitranscript.ts';

const testSession = '0b9f6a52-3c1d-4e8f-9a7b-1c2d3e4f5a6b';

async function tempDir(t: TestContext): Promise<string> {
  const d = await mkdtemp(os.tmpdir() + '/D1c-tr-');
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}

function setEnv(t: TestContext, name: string, value: string): void {
  const had = Object.hasOwn(process.env, name);
  const old = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (had) process.env[name] = old;
    else delete process.env[name];
  });
}

/** Go: claudeHome — HOME pointed at a fresh dir; its .claude is the config dir every claude step runs on. */
async function claudeHome(t: TestContext): Promise<string> {
  const home = await tempDir(t);
  setEnv(t, 'HOME', home);
  return join(home, '.claude');
}

/** time.Time.UTC().Format(time.RFC3339Nano) of a Date. */
function rfc3339(d: Date): string {
  return formatRFC3339NanoUTC(BigInt(d.getTime()) * 1_000_000n);
}

/** Go: w224Journal — one spawn journal (one line per entry) under the capsule's runtime-state dir. */
async function w224Journal(capDir: string, entries: SpawnJournalEntry[]): Promise<void> {
  const journal = join(capDir, DirRuntimeState, SpawnJournalFile);
  await mkdir(dirname(journal), { recursive: true });
  await writeFile(journal, entries.map((e) => JSON.stringify(e) + '\n').join(''));
}

/** Go: w224FreshLine — one fresh pi dispatch's journal line whose own token names its capsule transcript. */
function w224FreshLine(capDir: string, token: string, startedAt: Date): SpawnJournalEntry {
  return {
    step_id: 'fix',
    spawn_token: token,
    pid: process.pid,
    started_at: rfc3339(startedAt),
    spawn_n: 2,
    transcript: sessionPathFor(capDir, token),
    harness: 'pi',
  };
}

// A resumed pi dispatch's live transcript is the capsule file it appends to — the predecessor's declared
// destination, validated; a fresh pi dispatch's live transcript stays the session store's file (locateTranscript).
test('TestLiveTranscriptResumedPiIsTheCapsuleFile: a resumed pi dispatch reads the predecessor\'s capsule file, a fresh one the store', { timeout: 20_000 }, async (t) => {
  const root = await tempDir(t);
  const capDir = join(root, 'cap');
  const sessionsRoot = join(root, 'harness', StepAgentSessionsDirName);
  const store = await piSessionDir(sessionsRoot, capDir);
  await mkdir(store, { recursive: true });
  const live = join(store, '2026-10-20T12-00-00-000000Z-resumed-no.jsonl');
  await writeFile(live, '{"t":"turn"}\n');
  const started = new Date(Date.now() - 60_000);
  const fresh = w224FreshLine(capDir, 'tok#1', started);
  // the resumed dispatch: its own token is new, its transcript is the predecessor's capsule file
  const resumed: SpawnJournalEntry = {
    step_id: 'fix', spawn_token: 'tok#2', pid: process.pid,
    started_at: rfc3339(new Date()), spawn_n: 3,
    resume: true, transcript: fresh.transcript, harness: 'pi',
  };
  // the capsule session file exists (the predecessor wrote it)
  await mkdir(join(capDir, DirSession), { recursive: true });
  await writeFile(fresh.transcript!, '{"t":"turn","text":"step work"}\n');
  assert.equal(await liveTranscript(sessionsRoot, '', capDir, [fresh, resumed]), fresh.transcript,
    'LiveTranscript(resumed pi) must answer the predecessor\'s capsule transcript');
  // a fresh pi dispatch (the same journal minus the resumed line) still resolves the store's file
  assert.equal(await liveTranscript(sessionsRoot, '', capDir, [fresh]), live,
    'LiveTranscript(fresh pi) must answer the store file');
});

// A forged resumed line is no source: a path outside the capsule, a session-shaped path no earlier line derives, and
// a relative path all answer "".
test('TestLiveTranscriptForgedResumedLineIsNoSource: a forged resumed line is never taken verbatim', { timeout: 20_000 }, async (t) => {
  const root = await tempDir(t);
  const capDir = join(root, 'cap');
  await mkdir(join(capDir, DirSession), { recursive: true });
  const outside = join(root, 'victim.jsonl');
  await writeFile(outside, 'victim\n');
  const earlier = w224FreshLine(capDir, 'tok#1', new Date(Date.now() - 60_000));
  await writeFile(earlier.transcript!, '{"t":"turn"}\n');
  const shape = (transcript: string): SpawnJournalEntry => ({
    step_id: 'fix', spawn_token: 'tok#2', pid: process.pid,
    started_at: rfc3339(new Date()), spawn_n: 3,
    resume: true, transcript, harness: 'pi',
  });
  const cases: Record<string, SpawnJournalEntry> = {
    'outside the capsule': shape(outside),
    'no earlier line derives it': shape(sessionPathFor(capDir, 'never-declared')),
    'relative path': shape('session/session-tok.jsonl'),
  };
  for (const [name, tc] of Object.entries(cases)) {
    await t.test(name, { timeout: 20_000 }, async () => {
      assert.equal(await liveTranscript('', '', capDir, [earlier, tc]), '', 'LiveTranscript(forged resumed line) must be "" (never verbatim)');
    });
  }
  // the earlier line itself is not resumed: honest fresh lines still resolve through the store (none here)
  assert.equal(await liveTranscript('', '', capDir, [earlier]), '', 'LiveTranscript(fresh pi, empty store)');
});

// A claude dispatch's live transcript is its native session (outside the capsule, resumed or not).
test('TestLiveTranscriptClaudeResumedOrNotIsTheNativeSession: claude resolves its native session either way', { timeout: 20_000 }, async (t) => {
  const root = await tempDir(t);
  const capDir = join(root, 'cap');
  await mkdir(join(capDir, DirSession), { recursive: true });
  const native = join(root, '.claude', 'projects', claudeProjectDirName(capDir), testSession + '.jsonl');
  await mkdir(dirname(native), { recursive: true });
  await writeFile(native, '{"type":"assistant"}\n');
  for (const resume of [false, true]) {
    const e: SpawnJournalEntry = {
      step_id: 'fix', spawn_token: 'tok#2', pid: process.pid,
      started_at: rfc3339(new Date()), spawn_n: 3,
      resume, transcript: sessionPathFor(capDir, 'tok#2'),
      harness: 'claude', harness_session: testSession,
    };
    assert.equal(await liveTranscript('', join(root, '.claude'), capDir, [e]), native, `LiveTranscript(claude resumed=${resume})`);
  }
});

// The commit-boundary sync on a resumed pi dispatch copies nothing: its live transcript IS the capsule file.
test('TestSyncLiveTranscriptResumedPiCopiesNothing: the resumed pi sync leaves the capsule transcript untouched', { timeout: 20_000 }, async (t) => {
  await claudeHome(t); // not in the Go test: keeps the claude config dir off the operator's ~/.claude
  const root = await tempDir(t);
  const capDir = join(root, 'cap');
  const fresh = w224FreshLine(capDir, 'tok#1', new Date(Date.now() - 60_000));
  await mkdir(join(capDir, DirSession), { recursive: true });
  await writeFile(fresh.transcript!, 'CAPSULE TAIL\n');
  const resumed: SpawnJournalEntry = {
    step_id: 'fix', spawn_token: 'tok#2', pid: process.pid,
    started_at: rfc3339(new Date()), spawn_n: 3,
    resume: true, transcript: fresh.transcript, harness: 'pi',
  };
  await w224Journal(capDir, [fresh, resumed]);
  await syncLiveTranscript({}, capDir);
  assert.equal(await readFile(fresh.transcript!, 'utf8'), 'CAPSULE TAIL\n', 'the resumed dispatch\'s sync overwrote the capsule transcript');
});

// claudespawn_test.go: the seal/pause sync copies a claude dispatch's NATIVE session (found by the journaled uuid under
// $HOME/.claude, never CLAUDE_CONFIG_DIR) onto that dispatch's own capsule file — on a resumed dispatch too.
test('TestSyncLiveTranscriptClaude: the seal sync copies the native claude session onto the capsule file', { timeout: 20_000 }, async (t) => {
  const root = await tempDir(t);
  const ccDir = await claudeHome(t);
  const capDir = await tempDir(t);
  await mkdir(join(capDir, 'session'), { recursive: true });
  setEnv(t, 'CLAUDE_CONFIG_DIR', join(await tempDir(t), 'elsewhere'));
  const native = join(ccDir, 'projects', claudeProjectDirName(capDir), testSession + '.jsonl');
  await mkdir(dirname(native), { recursive: true });
  await writeFile(native, '{"type":"user"}\n{"type":"assistant"}\n');
  const dst = sessionPathFor(capDir, 'fp#2');
  const line = `{"step_id":"fix","spawn_token":"fp#2","spawn_n":3,"resume":true,"started_at":"2026-10-15T00:00:00Z","transcript":"${dst}","harness":"claude","harness_session":"${testSession}"}\n`;
  await mkdir(join(capDir, 'runtime-state'), { recursive: true });
  await writeFile(join(capDir, 'runtime-state', 'spawn-journal.jsonl'), line);
  await syncLiveTranscript({ harnessRoot: root }, capDir);
  const got = await readFile(dst, 'utf8');
  assert.ok(got.includes('"assistant"'), `capsule copy ${JSON.stringify(got)}`);
});

// spawn_test.go, the locator half (polyforge#211): pi writes its sessions flat into PI_CODING_AGENT_SESSION_DIR, the
// value the spawn hands it — piSessionDir(stepAgentSessionsDir(cfg), capsule) (the buildCmd half pins that env value).
// Both locator entry points must find a session written there; another capsule gets its own dir.
test('TestSpawnPiSessionDirIsWhereTheLocatorLooks (locator half): both locators scan the dir the spawn hands pi', { timeout: 20_000 }, async (t) => {
  const tmp = await tempDir(t);
  const cfg = { harnessRoot: join(tmp, 'harness') };
  const capsuleDir = join(tmp, 'capsules', 'polyforge-211');
  await mkdir(capsuleDir, { recursive: true });
  const sessionDir = await piSessionDir(stepAgentSessionsDir(cfg), capsuleDir);
  assert.notEqual(sessionDir, '', 'the spawn must hand pi a session dir');
  const spawnAt = new Date();
  await mkdir(sessionDir, { recursive: true });
  const live = join(sessionDir, '2026-10-18T12-33-17-007Z_01a14f00-86ce-75c6-872f-5c6fe65c675d.jsonl');
  await writeFile(live, '{"type":"session"}\n');
  assert.equal(await locateLiveTranscript(stepAgentSessionsDir(cfg), capsuleDir, spawnAt), live, 'LocateLiveTranscript');
  const ccDir = join(tmp, 'claude-config'); // explicit temp config dir (Go passes ClaudeConfigDir(); pi never reads it)
  assert.equal(await locateTranscript(stepAgentSessionsDir(cfg), ccDir, capsuleDir, spawnAt, 'pi', ''), live, 'LocateTranscript(pi)');
  // another capsule's spawn gets its own dir: the store is shared by every workspace
  const other = await piSessionDir(stepAgentSessionsDir(cfg), join(await tempDir(t), 'polyforge-212'));
  assert.notEqual(other, sessionDir, 'two capsules must not share one pi session dir');
});

// ---- additions (no Go test): piSessionDirName / piSessionDir / locateLiveTranscript / liveTranscript / trustedTranscriptDest

test('addition: piSessionDirName dashifies the capsule dir as the header documents', { timeout: 20_000 }, async () => {
  // not on disk: the path is taken as given
  assert.equal(await piSessionDirName('/nonexistent-D1c/root/ws/capsules/polyforge-140'), '--nonexistent-D1c-root-ws-capsules-polyforge-140--');
  // "/ \ :" fold to "-", "#" survives; exactly one leading "/" (then one "\") is stripped
  assert.equal(await piSessionDirName('/nonexistent-D1c/a:b\\c#d'), '--nonexistent-D1c-a-b-c#d--');
  assert.equal(await piSessionDirName('/\\nonexistent-D1c'), '--nonexistent-D1c--');
  assert.equal(await piSessionDirName('//nonexistent-D1c'), '---nonexistent-D1c--');
  // Go's filepath.EvalSymlinks("") answers "."
  assert.equal(await piSessionDirName(''), '--.--');
});

test('addition: piSessionDirName resolves symlinks, so a capsule reached through a link gets the same dir', { timeout: 20_000 }, async (t) => {
  const root = await tempDir(t);
  const real = join(root, 'real', 'polyforge-7');
  await mkdir(real, { recursive: true });
  const link = join(root, 'link');
  await symlink(join(root, 'real'), link);
  const viaLink = await piSessionDirName(join(link, 'polyforge-7'));
  assert.equal(viaLink, await piSessionDirName(real));
  assert.ok(!viaLink.includes('-link-'), viaLink);
  assert.ok(viaLink.endsWith('-real-polyforge-7--'), viaLink);
});

test('addition: piSessionDir is "" without a store, else <root>/<name>', { timeout: 20_000 }, async () => {
  assert.equal(await piSessionDir('', '/nonexistent-D1c/cap'), '');
  assert.equal(await piSessionDir('/nonexistent-D1c/store/', '/nonexistent-D1c/cap'), '/nonexistent-D1c/store/--nonexistent-D1c-cap--');
});

test('addition: locateLiveTranscript answers the newest regular *.jsonl at/after notBefore − slack', { timeout: 20_000 }, async (t) => {
  assert.equal(locateSlackMs, 2_000);
  const root = await tempDir(t);
  const capDir = join(root, 'cap');
  const sessionsRoot = join(root, 'store');
  // no session dir yet: ""
  assert.equal(await locateLiveTranscript(sessionsRoot, capDir, new Date()), '');
  assert.equal(await locateLiveTranscript('', capDir, new Date()), '');
  const dir = await piSessionDir(sessionsRoot, capDir);
  await mkdir(dir, { recursive: true });
  // whole seconds: every mtime below is exactly representable, so the slack edge is exact
  const base = Math.floor(Date.now() / 1000) * 1000;
  const at = (ms: number): Date => new Date(base + ms);
  const file = async (name: string, ms: number): Promise<string> => {
    const p = join(dir, name);
    await writeFile(p, '{}\n');
    await utimes(p, at(ms), at(ms));
    return p;
  };
  await file('old.jsonl', -10_000); // before the floor: an earlier derivation's file
  const edge = await file('edge.jsonl', -locateSlackMs); // exactly at the floor: admitted
  assert.equal(await locateLiveTranscript(sessionsRoot, capDir, at(0)), edge);
  assert.equal(await locateLiveTranscript(sessionsRoot, capDir, at(1)), '', 'a file 1 ms before the floor is not admitted');
  const newest = await file('new.jsonl', 5_000);
  await file('newer.txt', 10_000); // not a .jsonl
  await mkdir(join(dir, 'dir.jsonl'));
  await utimes(join(dir, 'dir.jsonl'), at(40_000), at(40_000)); // a directory
  const target = await file('target.txt', 0);
  await symlink(target, join(dir, 'link.jsonl'));
  await lutimes(join(dir, 'link.jsonl'), at(30_000), at(30_000)); // a symlink (lstat: not regular)
  assert.equal(await locateLiveTranscript(sessionsRoot, capDir, at(0)), newest);
  // a tie keeps the first name in os.ReadDir's (sorted) order
  await file('b-tie.jsonl', 7_000);
  const aTie = await file('a-tie.jsonl', 7_000);
  assert.equal(await locateLiveTranscript(sessionsRoot, capDir, at(0)), aTie);
});

test('addition: liveTranscript answers "" for an empty journal and for a pi line whose started_at does not parse', { timeout: 20_000 }, async (t) => {
  const root = await tempDir(t);
  const capDir = join(root, 'cap');
  const sessionsRoot = join(root, 'store');
  const dir = await piSessionDir(sessionsRoot, capDir);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'live.jsonl'), '{}\n');
  assert.equal(await liveTranscript(sessionsRoot, '', capDir, []), '');
  const line: SpawnJournalEntry = { spawn_token: 'tok', started_at: 'not-a-time', transcript: join(capDir, 'session', 'session-tok.jsonl') };
  assert.equal(await liveTranscript(sessionsRoot, '', capDir, [line]), '', 'an unparsable started_at is no pi source');
  // the harness field absent is pi; a parsable stamp finds the store file
  assert.equal(await liveTranscript(sessionsRoot, '', capDir, [{ ...line, started_at: '2000-01-01T00:00:00Z' }]), join(dir, 'live.jsonl'));
});

test('addition: trustedResumeTranscript takes only an earlier line\'s own token-derived, non-symlink destination', { timeout: 20_000 }, async (t) => {
  const root = await tempDir(t);
  const capDir = join(root, 'cap');
  await mkdir(join(capDir, DirSession), { recursive: true });
  const resumed = (transcript: string): SpawnJournalEntry => ({ spawn_token: 'tok#2', resume: true, transcript, harness: 'pi' });
  const honest: SpawnJournalEntry = { spawn_token: 'tok#1', transcript: sessionPathFor(capDir, 'tok#1'), harness: 'pi' };
  assert.equal(await trustedResumeTranscript(capDir, [honest, resumed(honest.transcript!)]), honest.transcript);
  // an earlier line claims a session-dir file its own token does not derive
  const other = join(capDir, DirSession, 'other.jsonl');
  await writeFile(other, '{}\n');
  assert.equal(await trustedResumeTranscript(capDir, [{ ...honest, transcript: other }, resumed(other)]), '');
  // an earlier line whose token names a path
  assert.equal(await trustedResumeTranscript(capDir, [{ ...honest, spawn_token: 'a/b' }, resumed(honest.transcript!)]), '');
  // no transcript on the resumed line
  assert.equal(await trustedResumeTranscript(capDir, [honest, resumed('')]), '');
  // a symlink at the destination
  await symlink(join(root, 'victim.jsonl'), honest.transcript!);
  assert.equal(await trustedResumeTranscript(capDir, [honest, resumed(honest.transcript!)]), '');
});

test('addition: trustedTranscriptDest accepts only the own token-derived, unclaimed, non-symlink destination', { timeout: 20_000 }, async (t) => {
  const root = await tempDir(t);
  const capDir = join(root, 'cap');
  await mkdir(join(capDir, DirSession), { recursive: true });
  const line = (token: string, transcript = sessionPathFor(capDir, token)): SpawnJournalEntry => ({ spawn_token: token, transcript, harness: 'pi' });
  assert.equal(await trustedTranscriptDest(capDir, [line('fp')]), sessionPathFor(capDir, 'fp'));
  // a token naming a path, or none
  assert.equal(await trustedTranscriptDest(capDir, [line('a/b', join(capDir, 'session', 'x.jsonl'))]), null);
  assert.equal(await trustedTranscriptDest(capDir, [line('', join(capDir, 'session', 'x.jsonl'))]), null);
  // not the path the runtime derives (an unclean spelling of it is fine)
  assert.equal(await trustedTranscriptDest(capDir, [line('fp', join(root, 'elsewhere.jsonl'))]), null);
  assert.equal(await trustedTranscriptDest(capDir, [line('fp', capDir + '/session//session-fp.jsonl')]), sessionPathFor(capDir, 'fp'));
  // an earlier line with the same token, or claiming the same destination
  assert.equal(await trustedTranscriptDest(capDir, [line('fp'), line('fp')]), null);
  assert.equal(await trustedTranscriptDest(capDir, [line('x', sessionPathFor(capDir, 'fp#2')), line('fp#2')]), null);
  // a symlink at the destination
  await symlink(join(root, 'victim.jsonl'), sessionPathFor(capDir, 'fp#3'));
  assert.equal(await trustedTranscriptDest(capDir, [line('fp#3')]), null);
  // no session dir: nothing resolves
  assert.equal(await trustedTranscriptDest(join(root, 'nocap'), [line('fp', sessionPathFor(join(root, 'nocap'), 'fp'))]), null);
});
