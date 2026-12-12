// The pi subagent recorder (polyforge#286 dev.29 D2b): ports of internal/polyforge/driver/subagentrec_test.go (9) and
// subagent_producer_test.go (2). The recorder's feed only queues; every check awaits rec.flush() first (Go's Feed
// wrote inline). The producer tests drive the REAL embedded subagent extension
// (packages/session/stepagentassets/extensions/subagent) through the delivered fake child base
// (dev.28's runtime/testdata/pi_child_harness.mjs, kept under conformance/corpus/dev28/go-testdata) under node, with
// the installed pi's packages — as Go does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { DirSession, DirSubagents, subagentDir } from '../../../execution/src/capsule/index.ts';
import { newPi } from '../../../session/src/parse/index.ts';
import { newPiSubagentRecorder, newStepSpawnAdapter, subagentFileStem, type PiSubagentRecorder } from '../../src/driver/prompt/index.ts';
import { Link } from '../../../session/src/supervise/index.ts';
import { CaptureSpawner, goDriverTestdata, laneWorkflow, repoRoot, sleep, tempDir, writeExtLane, type Cleanup } from './helpers.ts';

const replayCallID = 'call_bcb397f329d148e18d52f97f';

const hx1Ready = (() => {
  try {
    newPi(new Link('probe').tracker(1));
    return true;
  } catch (e) {
    return !(e instanceof Error && e.message.startsWith('unimplemented: '));
  }
})();

async function replayLines(name = 'pi-stdout.jsonl'): Promise<string[]> {
  const raw = await readFile(join(goDriverTestdata, 'subagents-424', name), 'utf8');
  return raw.replace(/\n$/, '').split('\n');
}

/** Go: recorderCapsule — a capsule with session/ and the conversation's transcript path. */
async function recorderCapsule(t: Cleanup): Promise<[string, string]> {
  const capDir = await tempDir(t);
  await mkdir(join(capDir, DirSession), { recursive: true });
  return [capDir, join(capDir, DirSession, 'session-tok.jsonl')];
}

async function feedAll(rec: PiSubagentRecorder, lines: readonly string[]): Promise<void> {
  for (const l of lines) rec.feed(l);
  await rec.flush();
}

async function readMeta(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
}

async function recordCount(path: string): Promise<Record<string, unknown>[]> {
  const raw = await readFile(path, 'utf8');
  return raw
    .replace(/\n$/, '')
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const subDir = (capDir: string): string => join(capDir, DirSession, 'session-tok', DirSubagents);

test('TestPiSubagentRecorderReplay', { timeout: 20_000 }, async (t) => {
  const [capDir, transcript] = await recorderCapsule(t);
  const rec = newPiSubagentRecorder(capDir, transcript);
  const lines = await replayLines();
  const body = join(subDir(capDir), replayCallID + '-0.jsonl');
  const meta = join(subDir(capDir), replayCallID + '-0.meta.json');
  // through the third update (start, update×3, an unrelated record)
  await feedAll(rec, lines.slice(0, 5));
  assert.equal((await recordCount(body)).length, 3, 'mid-run: the 3 messages streamed so far');
  let m = await readMeta(meta);
  assert.deepEqual([m['finished'], m['toolUseId'], m['agentType']], [false, replayCallID, 'merge-conflict-reviewer']);
  await feedAll(rec, lines.slice(5));
  const got = await recordCount(body);
  assert.equal(got.length, 7, 'the whole 7-message child conversation');
  for (const r of got) assert.equal(r['type'], 'message');
  assert.equal(got.map((r) => (r['message'] as { role: string }).role).join(','), 'system,user,assistant,toolResult,assistant,toolResult,assistant');
  assert.equal(got[2]!['timestamp'], '2026-11-02T13:24:44.446Z', "the record time is the message's own");
  m = await readMeta(meta);
  assert.deepEqual([m['finished'], m['exitCode'], m['isError'], m['index']], [true, 0, false, 0]);
  assert.ok((m['description'] as string).startsWith('Review the merge resolution'));
});

test('TestPiSubagentRecorderMatchesThePiWebFixture', { timeout: 20_000 }, async (t) => {
  const [capDir, transcript] = await recorderCapsule(t);
  await feedAll(newPiSubagentRecorder(capDir, transcript), await replayLines());
  const fixture = join(repoRoot, 'test', 'fixtures', 'transcripts', 'subagents-424', 'pi', 'session', 'session-tok', DirSubagents);
  for (const name of [replayCallID + '-0.jsonl', replayCallID + '-0.meta.json']) {
    const want = await readFile(join(fixture, name));
    const got = await readFile(join(subDir(capDir), name));
    assert.ok(got.equals(want), `${name} differs from the Pi Web fixture:\n got ${got}\nwant ${want}`);
  }
});

test('TestPiSubagentRecorderNeverDoubles', { timeout: 20_000 }, async (t) => {
  const [capDir, transcript] = await recorderCapsule(t);
  const lines = await replayLines();
  const rec = newPiSubagentRecorder(capDir, transcript);
  for (const l of lines) {
    rec.feed(l);
    rec.feed(l);
  }
  await rec.flush();
  const body = join(subDir(capDir), replayCallID + '-0.jsonl');
  assert.equal((await recordCount(body)).length, 7, 're-sent updates');
  await feedAll(newPiSubagentRecorder(capDir, transcript), lines.slice(4));
  assert.equal((await recordCount(body)).length, 7, 'a recorder joining mid-call');
});

/** Go: subagentUpdate — one subagent tool record of the extension's real streaming shape. */
function subagentUpdate(id: string, typ: string, mode: string, isError: boolean, ...results: Record<string, unknown>[]): string {
  const key = typ === 'tool_execution_end' ? 'result' : 'partialResult';
  return JSON.stringify({ type: typ, toolCallId: id, toolName: 'subagent', isError, [key]: { details: { mode, results } } });
}

function childResult(agent: string, exitCode: number, stopReason: string, messages: number): Record<string, unknown> {
  const msgs = Array.from({ length: messages }, (_, i) => ({ role: 'user', timestamp: 1793625884435 + i }));
  const r: Record<string, unknown> = { agent, task: 'task ' + agent, exitCode, messages: msgs };
  if (stopReason !== '') r['stopReason'] = stopReason;
  return r;
}

test('TestPiSubagentRecorderParallelAndNames', { timeout: 20_000 }, async (t) => {
  const [capDir, transcript] = await recorderCapsule(t);
  const rec = newPiSubagentRecorder(capDir, transcript);
  const id = 'call_x|fc/../01';
  rec.feed('{"type":"tool_execution_update","toolCallId":"c1","toolName":"bash","partialResult":{"details":{"results":[{"messages":[{}]}]}}}');
  rec.feed('{"type":"tool_execution_update","toolName":"subagent" garbage');
  rec.feed(subagentUpdate(id, 'tool_execution_update', 'parallel', false, childResult('a', 0, '', 1), childResult('b', -1, '', 0)));
  await rec.flush();
  const stem = subagentFileStem(id, 0);
  assert.ok(!/[|/.]/.test(stem) && stem.startsWith('call_x_fc____01_'), stem);
  const dir = subDir(capDir);
  assert.equal((await readdir(dir)).length, 2, "only the started task's transcript and meta");
  // both running, both exitCode 0 — the extension's real mid-run shape
  rec.feed(subagentUpdate(id, 'tool_execution_update', 'parallel', false, childResult('a', 0, 'stop', 3), childResult('b', 0, '', 2)));
  await rec.flush();
  for (let i = 0; i < 2; i++) assert.equal((await readMeta(join(dir, subagentFileStem(id, i) + '.meta.json')))['finished'], false, `task ${i}`);
  rec.feed(subagentUpdate(id, 'tool_execution_end', 'parallel', false, childResult('a', 0, 'stop', 3), childResult('b', 2, '', 2)));
  await rec.flush();
  assert.equal((await readdir(dir)).length, 4, 'a transcript and a meta per task');
  const a = await readMeta(join(dir, subagentFileStem(id, 0) + '.meta.json'));
  assert.deepEqual([a['finished'], a['isError']], [true, false]);
  const b = await readMeta(join(dir, subagentFileStem(id, 1) + '.meta.json'));
  assert.deepEqual([b['finished'], b['isError'], b['exitCode']], [true, true, 2]);
});

test('TestPiSubagentRecorderRecordedParallel', { timeout: 20_000 }, async (t) => {
  const [capDir, transcript] = await recorderCapsule(t);
  const rec = newPiSubagentRecorder(capDir, transcript);
  const lines = await replayLines('pi-parallel-stdout.jsonl');
  let id = '';
  let end = -1;
  lines.forEach((l, i) => {
    let probe: { toolName?: string; toolCallId?: string; type?: string };
    try {
      probe = JSON.parse(l) as typeof probe;
    } catch {
      return;
    }
    if (probe.toolName === 'subagent') {
      id = probe.toolCallId ?? '';
      if (probe.type === 'tool_execution_end') end = i;
    }
  });
  assert.ok(id !== '' && end >= 0, 'the recording holds a subagent call');
  const dir = subDir(capDir);
  await feedAll(rec, lines.slice(0, end));
  for (let i = 0; i < 2; i++) assert.equal((await readMeta(join(dir, subagentFileStem(id, i) + '.meta.json')))['finished'], false);
  await feedAll(rec, lines.slice(end));
  for (const [i, want] of ['Read a.txt', 'Read b.txt'].entries()) {
    const m = await readMeta(join(dir, subagentFileStem(id, i) + '.meta.json'));
    assert.deepEqual([m['finished'], m['isError']], [true, false]);
    assert.ok((m['description'] as string).includes(want));
    assert.equal((await recordCount(join(dir, subagentFileStem(id, i) + '.jsonl'))).length, 5);
  }
});

test('TestPiSubagentRecorderChainErrorIsTheFailedStepOnly', { timeout: 20_000 }, async (t) => {
  const [capDir, transcript] = await recorderCapsule(t);
  const rec = newPiSubagentRecorder(capDir, transcript);
  const id = 'call_chain1';
  const dir = subDir(capDir);
  rec.feed(subagentUpdate(id, 'tool_execution_update', 'chain', false, childResult('a', 0, 'stop', 3), childResult('b', 0, '', 1)));
  await rec.flush();
  let a = await readMeta(join(dir, subagentFileStem(id, 0) + '.meta.json'));
  assert.deepEqual([a['finished'], a['isError']], [true, false], 'a completed earlier step');
  assert.equal((await readMeta(join(dir, subagentFileStem(id, 1) + '.meta.json')))['finished'], false, 'the running step');
  rec.feed(subagentUpdate(id, 'tool_execution_end', 'chain', true, childResult('a', 0, 'stop', 3), childResult('b', 0, 'error', 2)));
  await rec.flush();
  a = await readMeta(join(dir, subagentFileStem(id, 0) + '.meta.json'));
  assert.equal(a['isError'], false, 'the failed chain keeps its successful earlier step');
  const b = await readMeta(join(dir, subagentFileStem(id, 1) + '.meta.json'));
  assert.deepEqual([b['finished'], b['isError']], [true, true]);
});

test('TestPiSubagentRecorderUntrustedTranscript', { timeout: 20_000 }, async (t) => {
  const [capDir] = await recorderCapsule(t);
  const outside = join(await tempDir(t), 'session-evil.jsonl');
  const rec = newPiSubagentRecorder(capDir, outside);
  await feedAll(rec, await replayLines());
  await assert.rejects(stat(join(dirname(outside), 'session-evil')), /ENOENT/, 'nothing is written beside an untrusted transcript');
});

test('TestSpawnStepRecordsPiSubagentsFromStdout', { timeout: 20_000 }, async (t) => {
  const capDir = await tempDir(t);
  await writeExtLane(capDir, {});
  await mkdir(join(capDir, DirSession), { recursive: true });
  const sp = new CaptureSpawner();
  // the translator half (a link) waits for HX1's implementation; the recorder half runs either way
  const link = hx1Ready ? new Link('wi_sp') : null;
  const ad = await newStepSpawnAdapter({
    wi: { id: 'wi_sp', capsuleDir: capDir, bundleName: 'autopilot-x', sessionHandle: 'ab12cd34' },
    workflow: await laneWorkflow(join(capDir, 'workflows', 'autopilot-x')),
    spawner: sp,
    link,
    pollIntervalMs: 2,
  });
  await ad.spawnStep(new AbortController().signal, { stepID: 'grill', spawnN: 1 });
  const [p] = sp.last();
  for (const l of await replayLines()) p.onRecord!(l);
  // the dispatch's recorder is internal to the run: wait for its queued writes, bounded
  const body = join(subagentDir(p.transcriptPath!), replayCallID + '-0.jsonl');
  let n = 0;
  for (let i = 0; i < 200 && n !== 7; i++) {
    try {
      n = (await recordCount(body)).length;
    } catch {
      n = 0;
    }
    if (n !== 7) await sleep(10);
  }
  assert.equal(n, 7, "the dispatch's stdout recorded the 7 child messages");
  if (link !== null) assert.ok(link.tracker(1).snapshot(new Date()).workSignals > 0, 'the translator still sees the records');
});

test('TestSubagentTimedOutResultArchivesFailed', { timeout: 20_000 }, async (t) => {
  const [capDir, transcript] = await recorderCapsule(t);
  const rec = newPiSubagentRecorder(capDir, transcript);
  const id = 'call_to1';
  const timedOut = {
    agent: 'worker',
    task: 'task worker',
    exitCode: null,
    timedOut: true,
    timeoutSeconds: 1,
    messages: [{ role: 'user', timestamp: 1793625884435 }],
  };
  rec.feed(subagentUpdate(id, 'tool_execution_update', 'single', false, timedOut));
  rec.feed(subagentUpdate(id, 'tool_execution_end', 'single', true, timedOut));
  await rec.flush();
  const meta = await readMeta(join(subDir(capDir), subagentFileStem(id, 0) + '.meta.json'));
  assert.equal(meta['finished'], true);
  assert.equal(meta['isError'], true, 'a timed-out child archives as a failure');
  assert.ok(!('exitCode' in meta), 'a null exit code stays absent');
  assert.deepEqual([meta['timedOut'], meta['timeoutSeconds']], [true, 1]);
});

// ---------------------------------------------------------------------------
// The producer → recorder leg (subagent_producer_test.go, polyforge#228 AC1).

const execFileP = promisify(execFile);

/** Go: producerProject — a throwaway node project loading the embedded extension with the installed pi's packages. */
async function producerProject(t: Cleanup): Promise<{ root: string; node: string } | string> {
  let piBin: string;
  try {
    piBin = (await execFileP('sh', ['-c', 'command -v pi'])).stdout.trim();
  } catch {
    return 'pi is not installed';
  }
  if (piBin === '') return 'pi is not installed';
  const real = await realpath(piBin);
  let pkg = '';
  for (let d = dirname(real); ; d = dirname(d)) {
    try {
      if ((await readFile(join(d, 'package.json'), 'utf8')).includes('"@earendil-works/pi-coding-agent"')) {
        pkg = d;
        break;
      }
    } catch {
      // keep climbing
    }
    if (d === dirname(d)) return `could not locate the pi package above ${real}`;
  }
  const root = await tempDir(t);
  const nm = join(root, 'node_modules', '@earendil-works');
  await mkdir(nm, { recursive: true });
  for (const [name, target] of Object.entries({
    'pi-agent-core': join(pkg, 'node_modules', '@earendil-works', 'pi-agent-core'),
    'pi-ai': join(pkg, 'node_modules', '@earendil-works', 'pi-ai'),
    'pi-tui': join(pkg, 'node_modules', '@earendil-works', 'pi-tui'),
    'pi-coding-agent': pkg,
  })) {
    await symlink(target, join(nm, name));
  }
  await symlink(join(pkg, 'node_modules', 'typebox'), join(root, 'node_modules', 'typebox'));
  const ext = join(repoRoot, 'packages', 'session', 'stepagentassets', 'extensions', 'subagent');
  for (const rel of ['index.ts', 'agents.ts']) await writeFile(join(root, rel), await readFile(join(ext, rel)));
  await mkdir(join(root, 'agentdir', 'agents'), { recursive: true });
  await writeFile(join(root, 'agentdir', 'agents', 'worker.md'), '---\nname: worker\ndescription: test worker\n---\ntest worker body\n');
  await writeFile(join(root, 'harness.mjs'), await readFile(join(repoRoot, 'conformance', 'corpus', 'dev28', 'go-testdata', 'runtime', 'testdata', 'pi_child_harness.mjs')));
  await mkdir(join(root, 'bin'));
  await writeFile(join(root, 'bin', 'pi'), `#!/bin/sh\nexec "${process.execPath}" "${join(root, 'harness.mjs')}" "$@"\n`, { mode: 0o755 });
  return { root, node: process.execPath };
}

/** Go: runProducer — runs the harness parent once; its result and the pi-shaped tool_execution_* lines it produced. */
async function runProducer(
  t: Cleanup,
  root: string,
  node: string,
  scenario: Record<string, unknown>,
  env: Record<string, string> = {},
): Promise<{ result: Record<string, unknown>; lines: string[] }> {
  const scenarioPath = join(root, 'scenario.json');
  const producerPath = join(root, 'producer.jsonl');
  await writeFile(scenarioPath, JSON.stringify({ ...scenario, producerFile: producerPath }));
  const child = spawn(node, [join(root, 'harness.mjs'), scenarioPath], {
    cwd: root,
    env: {
      ...process.env,
      PATH: join(root, 'bin') + ':' + (process.env['PATH'] ?? ''),
      PI_CODING_AGENT_DIR: join(root, 'agentdir'),
      FAKEPI_ARGV_FILE: join(root, 'child-argv.json'),
      TMPDIR: await tempDir(t),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (b: Buffer) => (out += b.toString('utf8')));
  child.stderr.on('data', (b: Buffer) => (out += b.toString('utf8')));
  const done = new Promise<void>((resolve) => child.on('close', () => resolve()));
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  await done;
  clearTimeout(timer);
  let line = '';
  for (const l of out.split('\n')) if (l.startsWith('PFEXT-RESULT ')) line = l.slice('PFEXT-RESULT '.length);
  assert.ok(line !== '', `no PFEXT-RESULT line; harness output:\n${out}`);
  const res = JSON.parse(line) as { result: Record<string, unknown>; error?: string };
  assert.ok(!res.error, `the extension call failed: ${res.error}`);
  const raw = await readFile(producerPath, 'utf8');
  const lines = raw.replace(/\n$/, '').split('\n');
  assert.ok(lines.length > 0 && lines[0]!.trim() !== '', 'the producer file is empty');
  return { result: res.result, lines };
}

async function transcriptMessages(path: string): Promise<string[]> {
  const out: string[] = [];
  for (const l of (await readFile(path, 'utf8')).replace(/\n$/, '').split('\n')) {
    if (l.trim() === '') continue;
    const rec = JSON.parse(l) as { type: string; message?: { content?: { text?: string }[] } };
    assert.equal(rec.type, 'message');
    out.push((rec.message?.content ?? []).map((c) => c.text ?? '').join(''));
  }
  return out;
}

function producerUpdateLines(lines: string[]): { updates: string[]; end: string } {
  const updates: string[] = [];
  let end = '';
  for (const l of lines) {
    const rec = JSON.parse(l) as { type?: string };
    if (rec.type === 'tool_execution_update') updates.push(l);
    else if (rec.type === 'tool_execution_end') end = l;
  }
  assert.ok(updates.length > 0 && end !== '', `the producer emitted ${updates.length} update(s), end=${end !== ''}`);
  return { updates, end };
}

test('TestPiSubagentProducerToRecorder', { timeout: 90_000 }, async (t) => {
  const proj = await producerProject(t);
  if (typeof proj === 'string') return t.skip(proj);
  const callID = 'call_producer_1';
  const { lines } = await runProducer(t, proj.root, proj.node, { toolCallId: callID, params: { agent: 'worker', task: 'producer probe' } });
  const { updates, end } = producerUpdateLines(lines);
  assert.equal(updates.length, 2, 'one update per child message');
  const [capDir, transcript] = await recorderCapsule(t);
  const rec = newPiSubagentRecorder(capDir, transcript);
  const dir = subDir(capDir);
  const stem = subagentFileStem(callID, 0);
  await feedAll(rec, [updates[0]!]);
  assert.deepEqual(await transcriptMessages(join(dir, stem + '.jsonl')), ['M1']);
  assert.equal((await readMeta(join(dir, stem + '.meta.json')))['finished'], false);
  await feedAll(rec, [updates[1]!]);
  assert.deepEqual(await transcriptMessages(join(dir, stem + '.jsonl')), ['M1', 'M2']);
  assert.equal((await readMeta(join(dir, stem + '.meta.json')))['finished'], false);
  await feedAll(rec, [end]);
  assert.deepEqual(await transcriptMessages(join(dir, stem + '.jsonl')), ['M1', 'M2'], 'the end neither duplicates nor drops');
  const meta = await readMeta(join(dir, stem + '.meta.json'));
  assert.deepEqual([meta['agentType'], meta['toolUseId'], meta['index']], ['worker', callID, 0]);
  assert.deepEqual([meta['finished'], meta['isError'], meta['exitCode']], [true, false, 0]);
});

test('TestPiSubagentProducerNonZeroExit', { timeout: 90_000 }, async (t) => {
  const proj = await producerProject(t);
  if (typeof proj === 'string') return t.skip(proj);
  const callID = 'call_producer_fail';
  const { result, lines } = await runProducer(
    t,
    proj.root,
    proj.node,
    { toolCallId: callID, params: { agent: 'worker', task: 'producer probe' } },
    { FAKEPI_CHILD_EXIT: '3' },
  );
  assert.equal(result['isError'], true, 'a non-zero child makes the tool result an error');
  const { end } = producerUpdateLines(lines);
  const [capDir, transcript] = await recorderCapsule(t);
  await feedAll(newPiSubagentRecorder(capDir, transcript), [end]);
  const meta = await readMeta(join(subDir(capDir), subagentFileStem(callID, 0) + '.meta.json'));
  assert.deepEqual([meta['finished'], meta['isError'], meta['exitCode']], [true, true, 3]);
});
