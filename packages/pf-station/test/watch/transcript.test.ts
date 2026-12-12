// transcript.test.ts — the transcript read face (polyforge#286 dev.29 E3). Go:
// internal/polyforge/daemon/transcript_test.go — the dispatch index and the step/round/spawn selection over a
// capsule whose steps ran under both harnesses, the split of a conversation that spans dispatches, paging, a capsule
// with no record, a running dispatch read from its live harness file, the journal's untrusted paths, and the route:
// a held job, a terminal work item's capsule, the step-token refusal and the bad query. Go drives the route over the
// daemon's socket; here through the station Router (fixtures' station). TS-only cases: a step token of the work item
// itself is refused with Go's exact text while a task token reads, and the route's 404/500 texts.

import assert from 'node:assert/strict';
import { appendFile, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { marshal, protocol } from '../../../contract/index.ts';
import { pathName } from '@polyforge/pf-engine/runtime/core';
import {
  TranscriptDefaultLimit,
  TranscriptDefaultMaxChars,
  readTranscript,
  type TranscriptQuery,
} from '../../src/watch/transcript.ts';
import { T, fakeCell, fakeHub, fakeRT, jobInfo, json, station, stepIdentity, taskIdentity, tempDir, workItem } from './fixtures.ts';

type TestCtx = { after(fn: () => unknown): void };

/** Go transcriptCapsuleFixture: one capsule's journal and session files. */
interface Fixture {
  dir: string;
  entries: capsule.SpawnJournalEntry[];
}

async function newTranscriptFixture(t: TestCtx): Promise<Fixture> {
  const dir = join(await tempDir(t), 'capsule');
  for (const d of [capsule.DirSession, capsule.DirRuntimeState]) await mkdir(join(dir, d), { recursive: true });
  return { dir, entries: [] };
}

/**
 * Go (f).dispatch: appends one journal line (and rewrites the journal from f.entries); transcriptToken names the
 * session file the line declares (its own token, or a predecessor's for a resumed pi dispatch).
 */
async function dispatch(f: Fixture, spawn: number, step: string, round: number, h: string, resume: boolean, started: string, transcriptToken = ''): Promise<void> {
  const token = `hdl#${spawn}`;
  if (transcriptToken === '') transcriptToken = token;
  f.entries.push({
    at: started,
    started_at: started,
    step_id: step,
    spawn_token: token,
    spawn_n: spawn,
    round,
    harness: h,
    resume,
    pid: 0,
    transcript: join(f.dir, capsule.DirSession, `session-${transcriptToken}.jsonl`),
  });
  const body = f.entries.map((e) => marshal(capsule.SpawnJournalEntry, e) + '\n').join('');
  await writeFile(join(f.dir, capsule.DirRuntimeState, capsule.SpawnJournalFile), body);
}

/** Go (f).appendSession: appends records to the capsule copy of token. */
async function appendSession(f: Fixture, token: string, ...lines: string[]): Promise<void> {
  await appendLines(join(f.dir, capsule.DirSession, `session-${token}.jsonl`), ...lines);
}

async function appendLines(path: string, ...lines: string[]): Promise<void> {
  await appendFile(path, lines.map((l) => l + '\n').join(''));
}

// Go's %q of the plain ASCII the cases use is JSON's string literal.
const q = (s: string) => JSON.stringify(s);
const piUser = (at: string, text: string) => `{"type":"message","timestamp":${q(at)},"message":{"role":"user","content":${q(text)}}}`;
const piSay = (at: string, text: string) =>
  `{"type":"message","timestamp":${q(at)},"message":{"role":"assistant","content":[{"type":"text","text":${q(text)}}]}}`;
const claudeUser = (at: string, text: string) => `{"type":"user","message":{"role":"user","content":${q(text)}},"timestamp":${q(at)}}`;
const claudeTool = (at: string, id: string, name: string, cmd: string) =>
  `{"type":"assistant","message":{"role":"assistant","model":"m","content":[{"type":"tool_use","id":${q(id)},"name":${q(name)},"input":{"command":${q(cmd)}}}]},"timestamp":${q(at)}}`;
const claudeResult = (at: string, id: string, out: string) =>
  `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":${q(id)},"content":${q(out)}}]},"timestamp":${q(at)}}`;

function entryTexts(es: protocol.TranscriptEntry[] | null): string {
  return (es ?? []).map((e) => `${e.seq}/s${e.spawn} ${e.kind === 'tool_call' ? `${e.tool ?? ''}:${e.input ?? ''}` : (e.text ?? '')}`).join(' | ');
}

/** A transcriptQuery with Go's zero values under over. */
function query(over: Partial<TranscriptQuery> = {}): TranscriptQuery {
  return { step: '', round: 0n, spawn: 0n, after: 0n, limit: 0, maxChars: 0, ...over };
}

/** Go readT: readTranscript with the protocol defaults for a zero limit/max_chars, no locator, no running probe. */
async function readT(f: Fixture, over: Partial<TranscriptQuery> = {}): Promise<protocol.TranscriptAnswer> {
  const qq = query(over);
  if (qq.limit === 0) qq.limit = TranscriptDefaultLimit;
  if (qq.maxChars === 0) qq.maxChars = TranscriptDefaultMaxChars;
  return readTranscript(f.dir, null, null, qq);
}

/**
 * Go twoHarnessCapsule: build (pi) round 1, review (claude) round 1, build round 2 resuming round 1's pi conversation
 * (the same capsule file), review round 2 in a new claude conversation.
 */
async function twoHarnessCapsule(t: TestCtx): Promise<Fixture> {
  const f = await newTranscriptFixture(t);
  await dispatch(f, 1, 'build', 1, 'pi', false, '2026-11-30T10:00:00Z');
  await appendSession(
    f,
    'hdl#1',
    `{"type":"session","timestamp":"2026-11-30T10:00:00.100Z","cwd":"/capsule"}`,
    piUser('2026-11-30T10:00:00.200Z', 'build round 1 prompt'),
    piSay('2026-11-30T10:05:00Z', 'built r1'),
  );
  await dispatch(f, 2, 'review', 1, 'claude', false, '2026-11-30T10:10:00Z');
  await appendSession(
    f,
    'hdl#2',
    claudeUser('2026-11-30T10:10:00.300Z', 'review round 1 prompt'),
    claudeTool('2026-11-30T10:10:01Z', 'toolu_1', 'Bash', 'go test'),
    claudeResult('2026-11-30T10:10:02Z', 'toolu_1', 'FAIL'),
  );
  await dispatch(f, 3, 'build', 2, 'pi', true, '2026-11-30T10:20:00Z', 'hdl#1');
  await appendSession(f, 'hdl#1', piUser('2026-11-30T10:20:00.400Z', 'build round 2: fix the FAIL'), piSay('2026-11-30T10:25:00Z', 'fixed r2'));
  await dispatch(f, 4, 'review', 2, 'claude', false, '2026-11-30T10:30:00Z');
  await appendSession(f, 'hdl#4', claudeUser('2026-11-30T10:30:00.300Z', 'review round 2 prompt'));
  return f;
}

test('TestTranscriptSelectsStepRoundAcrossHarnesses', T, async (t) => {
  const f = await twoHarnessCapsule(t);

  // default: the latest dispatch's step, its latest round
  let ans = await readT(f);
  const d = ans.dispatches ?? [];
  assert.ok(d.length === 4 && d[1]!.harness === 'claude' && d[2]!.round === 2 && d[2]!.resume === true, `dispatch index: ${JSON.stringify(d)}`);
  assert.equal(ans.selection.step, 'review');
  assert.equal(ans.selection.round, 2);
  assert.deepEqual(ans.selection.spawns, [4]);
  assert.equal(entryTexts(ans.entries), '1/s4 review round 2 prompt');

  // a step without a round: its latest; the resumed pi dispatch shows only its own part of the shared file
  ans = await readT(f, { step: 'build' });
  assert.equal(ans.selection.round, 2);
  assert.deepEqual(ans.selection.spawns, [3]);
  assert.equal(entryTexts(ans.entries), '1/s3 build round 2: fix the FAIL | 2/s3 fixed r2');
  // round 1 ends where the resume starts
  ans = await readT(f, { step: 'build', round: 1n });
  assert.equal(entryTexts(ans.entries), '1/s1 build round 1 prompt | 2/s1 built r1');
  // one dispatch by spawn: the claude review, its tool result named
  ans = await readT(f, { spawn: 2n });
  assert.equal(ans.selection.step, 'review');
  assert.equal(ans.selection.round, 1);
  assert.equal(entryTexts(ans.entries), '1/s2 review round 1 prompt | 2/s2 Bash:{"command":"go test"} | 3/s2 FAIL');
  const e = ans.entries![2]!;
  assert.ok(e.role === 'tool' && e.tool === 'Bash' && e.tool_call_id === 'toolu_1', `the tool result: ${JSON.stringify(e)}`);
  // a selection matching nothing is an empty page, not an error
  ans = await readT(f, { step: 'deploy' });
  assert.ok(ans.entries!.length === 0 && ans.selection.spawns!.length === 0 && ans.dispatches!.length === 4, `an unknown step: ${JSON.stringify(ans)}`);
});

// A claude resume's file holds the whole conversation: each dispatch of the round shows its own part, the round
// shows every record once.
test('TestTranscriptClaudeResumeSplitsByDispatch', T, async (t) => {
  const f = await newTranscriptFixture(t);
  const first = [claudeUser('2026-11-30T11:00:00.300Z', 'review prompt'), claudeTool('2026-11-30T11:00:05Z', 'toolu_a', 'Read', 'x')];
  await dispatch(f, 1, 'review', 1, 'claude', false, '2026-11-30T11:00:00Z');
  await appendSession(f, 'hdl#1', ...first);
  await dispatch(f, 2, 'review', 1, 'claude', true, '2026-11-30T11:10:00Z');
  await appendSession(f, 'hdl#2', ...first, claudeUser('2026-11-30T11:10:00.500Z', 'Owner reply: A'));

  assert.equal(entryTexts((await readT(f, { spawn: 2n })).entries), '1/s2 Owner reply: A');
  assert.equal(entryTexts((await readT(f, { step: 'review', round: 1n })).entries), '1/s1 review prompt | 2/s1 Read:{"command":"x"} | 3/s2 Owner reply: A');
});

test('TestTranscriptPaging', T, async (t) => {
  const f = await newTranscriptFixture(t);
  await dispatch(f, 1, 'build', 1, 'pi', false, '2026-11-30T10:00:00Z');
  const lines: string[] = [];
  for (let i = 1; i <= 5; i++) lines.push(piSay(`2026-11-30T10:00:0${i}Z`, `m${i}`));
  await appendSession(f, 'hdl#1', ...lines);

  let ans = await readT(f, { limit: 2 });
  assert.deepEqual([entryTexts(ans.entries), ans.total, ans.next_after, ans.more], ['1/s1 m1 | 2/s1 m2', 5, 2, true], 'page 1');
  ans = await readT(f, { limit: 2, after: BigInt(ans.next_after) });
  assert.deepEqual([entryTexts(ans.entries), ans.next_after, ans.more], ['3/s1 m3 | 4/s1 m4', 4, true], 'page 2');
  ans = await readT(f, { limit: 2, after: BigInt(ans.next_after) });
  assert.deepEqual([entryTexts(ans.entries), ans.next_after, ans.more], ['5/s1 m5', 5, false], 'page 3');
  ans = await readT(f, { limit: 2, after: 5n });
  assert.deepEqual([ans.entries!.length, ans.next_after, ans.more, ans.total], [0, 5, false, 5], 'past the end');
  // the per-field cut rides the page
  ans = await readT(f, { limit: 1, maxChars: 1 });
  const e = ans.entries![0]!;
  assert.ok(e.text === 'm' && e.truncated === true && e.full_chars === 2, `cut entry: ${JSON.stringify(e)}`);
});

test('TestTranscriptNoRecords', T, async (t) => {
  const f = await newTranscriptFixture(t);
  const ans = await readT(f);
  const raw = marshal(protocol.TranscriptAnswer, ans);
  assert.ok(
    ans.dispatches!.length === 0 && ans.entries!.length === 0 && ans.total === 0 && !ans.more && raw.includes('"dispatches":[]') && raw.includes('"entries":[]'),
    `a capsule with no journal: ${raw}`,
  );
  // a dispatch whose transcript never reached disk
  await dispatch(f, 1, 'build', 1, 'pi', false, '2026-11-30T10:00:00Z');
  const one = await readT(f);
  assert.ok(one.dispatches!.length === 1 && one.dispatches![0]!.missing === true && one.entries!.length === 0, `a dispatch without a transcript: ${JSON.stringify(one)}`);
  assert.deepEqual(one.selection.spawns, [1]);
});

// The running dispatch reads its live harness file (outside the capsule; the capsule copy lags until the next
// boundary sync), and a later read sees what the harness appended since — a torn last line not yet.
test('TestTranscriptRunningDispatchReadsLiveFile', T, async (t) => {
  const f = await newTranscriptFixture(t);
  await dispatch(f, 1, 'review', 1, 'claude', false, '2026-11-30T12:00:00Z');
  await appendSession(f, 'hdl#1', claudeUser('2026-11-30T12:00:00.300Z', 'review prompt'));
  const live = join(await tempDir(t), 'native.jsonl');
  await appendLines(live, claudeUser('2026-11-30T12:00:00.300Z', 'review prompt'), claudeTool('2026-11-30T12:00:02Z', 'toolu_1', 'Bash', 'make'));
  const seen: number[] = [];
  const locate = async (entries: capsule.SpawnJournalEntry[]) => {
    seen.push(entries.length);
    return live;
  };
  const running = async (last: capsule.SpawnJournalEntry) => Number(last.spawn_n) === 1;
  const qq = query({ limit: 50, maxChars: 100 });
  let ans = await readTranscript(f.dir, locate, running, qq);
  assert.ok(ans.dispatches![0]!.running === true && ans.total === 2 && ans.entries![1]!.tool === 'Bash', `the running dispatch: ${JSON.stringify(ans)}`);
  // the harness writes on: one complete record and a torn one
  await appendFile(live, claudeResult('2026-11-30T12:00:03Z', 'toolu_1', 'ok') + '\n' + '{"type":"assistant","mess');
  qq.after = BigInt(ans.next_after);
  ans = await readTranscript(f.dir, locate, running, qq);
  assert.deepEqual([entryTexts(ans.entries), ans.total, ans.more], ['3/s1 ok', 3, false], 'the next poll');
  assert.deepEqual(seen, [1, 1], 'the locator gets the whole journal');
  // no live file resolves: the capsule copy
  ans = await readTranscript(f.dir, async () => '', null, query({ limit: 50, maxChars: 100 }));
  assert.ok(ans.total === 1 && ans.dispatches![0]!.running !== true, `the capsule copy: ${JSON.stringify(ans)}`);
});

// The journal is agent-writable: a line naming a file outside the capsule's session directory, or a symlink inside
// it, reads as missing.
test('TestTranscriptJournalPathsAreNotTrusted', T, async (t) => {
  const f = await newTranscriptFixture(t);
  const secret = join(await tempDir(t), 'secret.jsonl');
  await appendLines(secret, piUser('2026-11-30T10:00:01Z', 'SECRET'));
  await dispatch(f, 1, 'build', 1, 'pi', false, '2026-11-30T10:00:00Z');
  f.entries[0]!.transcript = secret; // forged: outside the capsule
  await dispatch(f, 2, 'build', 1, 'pi', false, '2026-11-30T10:01:00Z');
  await symlink(secret, join(f.dir, capsule.DirSession, 'session-hdl#2.jsonl'));
  const ans = await readT(f, { step: 'build', round: 1n });
  assert.ok(ans.dispatches![0]!.missing === true && ans.dispatches![1]!.missing === true && ans.entries!.length === 0, `an untrusted transcript path was read: ${JSON.stringify(ans)}`);
});

/** A Cell holding the job wi_tr (capsule held) and mapping project proj to ws; the hub knows the records items. */
async function routeCell(t: TestCtx, items: ReturnType<typeof workItem>[]) {
  const root = await tempDir(t);
  const held: Fixture = { dir: join(root, 'held-capsule'), entries: [] };
  for (const d of [capsule.DirSession, capsule.DirRuntimeState]) await mkdir(join(held.dir, d), { recursive: true });
  const ws = join(root, 'ws');
  const cell = fakeCell({
    rt: fakeRT([jobInfo({ workItem: 'wi_tr', capsuleDir: held.dir })]),
    hub: fakeHub(items),
    plan: () => ({
      workspaceFor(p: string) {
        if (p !== 'proj') throw new Error(`project ${p} is not mapped`);
        return ws;
      },
    }),
  });
  return { held, ws, cell };
}

// The route: a held job's capsule, a terminal work item's capsule named by its hub record, the step-token refusal,
// the bad query and the work item with no capsule here.
test('TestTranscriptRoute', T, async (t) => {
  const wi = 'wi_trdone';
  const slug = 'proj#9';
  const { held, ws, cell } = await routeCell(t, [
    workItem({ id: wi, slug, status: 'done' }),
    workItem({ id: 'wi_elsewhere', slug: 'proj#10', status: 'running' }),
  ]);
  const s = station(cell);
  await dispatch(held, 1, 'build', 1, 'pi', false, '2026-11-30T10:00:00Z');
  await appendSession(held, 'hdl#1', piUser('2026-11-30T10:00:01Z', 'held prompt'));
  let res = await s.get('/jobs/wi_tr/transcript?step=build&limit=10');
  assert.equal(res.status, 200, `held job: ${JSON.stringify(json(res))}`);
  const ans = json(res) as protocol.TranscriptAnswer;
  assert.ok(ans.work_item === 'wi_tr' && entryTexts(ans.entries) === '1/s1 held prompt', `held job answer: ${JSON.stringify(ans)}`);

  // a wrapped work item this Cell holds no job of: its capsule under the mapped workspace
  const done: Fixture = { dir: join(ws, 'capsules', pathName(slug, wi)), entries: [] };
  for (const d of [capsule.DirSession, capsule.DirRuntimeState]) await mkdir(join(done.dir, d), { recursive: true });
  await writeFile(join(done.dir, capsule.CapsuleJSON), `{"work_item_id":"${wi}"}`);
  await dispatch(done, 1, 'merge', 1, 'claude', false, '2026-11-30T10:00:00Z');
  await appendSession(done, 'hdl#1', claudeUser('2026-11-30T10:00:01Z', 'merge prompt'));
  res = await s.get(`/jobs/${wi}/transcript`);
  const body = Buffer.from(res.body ?? new Uint8Array()).toString('utf8');
  assert.ok(res.status === 200 && body.includes('merge prompt') && body.includes('"slug":"proj#9"'), `terminal work item: ${res.status} ${body}`);

  // the bad query and the work item with no capsule here
  res = await s.get('/jobs/wi_tr/transcript?spawn=1&step=build');
  assert.equal(res.status, 400);
  assert.deepEqual(json(res), { code: 'DAEMON-400', detail: "transcript: spawn selects one dispatch; step and round select a step's round — not both" });
  res = await s.get('/jobs/wi_tr/transcript?limit=0');
  assert.equal(res.status, 400);
  assert.deepEqual(json(res), { code: 'DAEMON-400', detail: 'transcript: limit="0": want an integer in [1, 1000]' });
  res = await s.get('/jobs/wi_elsewhere/transcript');
  assert.equal(res.status, 404);
  assert.deepEqual(json(res), { code: 'CORE-404', detail: 'work item wi_elsewhere has no capsule on this machine (it did not run here, or its capsule was removed)' });

  // a step token is refused before anything is read
  res = await s.get('/jobs/wi_tr/transcript?step=build', stepIdentity('wi_st'));
  assert.equal(res.status, 403);
  assert.equal((json(res) as { code: string }).code, 'DAEMON-403');
});

test('TS: a step token of the work item itself is refused DAEMON-403 with Go’s text; a task token reads', T, async (t) => {
  const { held, cell } = await routeCell(t, []);
  const s = station(cell);
  await dispatch(held, 1, 'build', 1, 'pi', false, '2026-11-30T10:00:00Z');
  await appendSession(held, 'hdl#1', piUser('2026-11-30T10:00:01Z', 'held prompt'));

  let res = await s.get('/jobs/wi_tr/transcript?step=build', stepIdentity('wi_tr', 'build', 3));
  assert.equal(res.status, 403);
  assert.deepEqual(json(res), {
    code: 'DAEMON-403',
    detail:
      'GET /jobs/wi_tr/transcript refused: the caller (step build, spawn 3) belongs to the step process tree of work item wi_tr — a step agent must never drive the daemon; only a human session may',
  });

  res = await s.get('/jobs/wi_tr/transcript?step=build', taskIdentity('task_1', 'wi_tr'));
  assert.equal(res.status, 200);
  assert.equal(entryTexts((json(res) as protocol.TranscriptAnswer).entries), '1/s1 held prompt');
});

test('TS: the route’s 404 and 500 texts are Go’s', T, async (t) => {
  const { held, ws, cell } = await routeCell(t, [
    workItem({ id: 'wi_x', slug: 'other#1', project: 'other' }),
    workItem({ id: 'wi_y', slug: 'proj#2' }),
  ]);
  const s = station(cell);

  let res = await s.get('/jobs/wi_nowhere/transcript');
  assert.deepEqual([res.status, json(res)], [404, { code: 'CORE-404', detail: 'work item wi_nowhere is unknown or unreadable at aihub, and this machine holds no job of it' }]);
  res = await s.get('/jobs/wi_x/transcript');
  assert.deepEqual([res.status, json(res)], [404, { code: 'CORE-404', detail: 'work item wi_x: project "other" is not mapped on this machine' }]);

  const other = join(ws, 'capsules', 'proj-2');
  await mkdir(other, { recursive: true });
  await writeFile(join(other, capsule.CapsuleJSON), '{"work_item_id":"wi_z"}');
  res = await s.get('/jobs/wi_y/transcript');
  assert.deepEqual([res.status, json(res)], [404, { code: 'CORE-404', detail: `the capsule ${other} belongs to work item wi_z, not wi_y` }]);

  // the journal is a directory: os.ReadFile's read error, wrapped
  const journal = join(held.dir, capsule.DirRuntimeState, capsule.SpawnJournalFile);
  await mkdir(journal);
  res = await s.get('/jobs/wi_tr/transcript');
  assert.deepEqual([res.status, json(res)], [500, { code: 'DAEMON-500', detail: `transcript: the capsule spawn journal is unreadable: read ${journal}: is a directory` }]);
});

