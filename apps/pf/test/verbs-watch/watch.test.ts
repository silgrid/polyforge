import { contextWork } from '@polyforge/execution';
import { checkVersionTicket, milestoneAfterCutoff } from '@polyforge/host';
const workCalls = contextWork({ versionCheck: checkVersionTicket, cutoff: milestoneAfterCutoff });
// watch.test.ts — `pf watch`'s ops over a fake EngineTransport, its human
// faces the goldens do not reach (artifact, transcript paging), and what
// dev.29 changed against the Go pf (the decision stream and --demand gone),
// pinned exactly.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AihubClient } from '@polyforge/hub';
import type { protocol } from '../../../../packages/contract/index.ts';
import type { OpContext } from '@polyforge/execution';
import type { EngineRequest } from '@polyforge/contract/host';
import { watchArtifact, watchOnce, watchTranscript } from '@polyforge/execution';
import { renderTranscript } from '@polyforge/execution';
import { fakeStation, golden, runPf } from '../verbs-step/station.ts';

const T = { timeout: 15_000 };

/** An OpContext whose engine records the requests and answers body. */
function opCtx(body: string, status = 200): { ctx: OpContext; seen: EngineRequest[] } {
  const seen: EngineRequest[] = [];
  const ctx: OpContext = {
    hub: {} as AihubClient,
    engine: {
      async request(req) {
        seen.push(req);
        return { status, headers: {}, body: Buffer.from(body) };
      },
    },
    ...workCalls, profile: '', identity: { user: '', step: '', task: '' }, env: {}, cwd: '/', now: () => new Date(),
  };
  return { ctx, seen };
}

test('watchOnce: GET /jobs/<escaped wi>/watch?after=N, the snapshot decoded; a non-2xx answer is the typed error', T, async () => {
  const { ctx, seen } = opCtx('{"work_item":"wi_1","slug":"p#7","known":true,"events":[{"at":"t","kind":"k","seq":4}],"last_seq":4}');
  const snap = await watchOnce(ctx, { wi: 'p#7', after: 3 });
  assert.equal(seen[0]!.method, 'GET');
  assert.equal(seen[0]!.path, '/jobs/p%237/watch?after=3');
  assert.equal(seen[0]!.body, null);
  assert.equal(snap.slug, 'p#7');
  assert.equal(snap.events![0]!.seq, 4);
  const bad = opCtx('{"code":"CORE-404","detail":"work item x is unknown or unreadable at aihub"}', 404);
  await assert.rejects(watchOnce(bad.ctx, { wi: 'x', after: 0 }), { code: 'CORE-404' });
});

test('watchTranscript: zero values are not sent, the query is url.Values.Encode (sorted keys)', T, async () => {
  const { ctx, seen } = opCtx('{}');
  await watchTranscript(ctx, { wi: 'wi_1', step: 'a b', round: 2, spawn: 0, after: 0, limit: 200, maxChars: 4000 });
  assert.equal(seen[0]!.path, '/jobs/wi_1/transcript?limit=200&max_chars=4000&round=2&step=a+b');
  await watchTranscript(ctx, { wi: 'wi_1', spawn: 5n, after: 4611686018427387904n });
  assert.equal(seen[1]!.path, '/jobs/wi_1/transcript?after=4611686018427387904&spawn=5');
});

test('watchArtifact: GET /jobs/<wi>/artifact?path=<query-escaped>', T, async () => {
  const { ctx, seen } = opCtx('{}');
  await watchArtifact(ctx, { wi: 'wi_1', path: 'plan/a b&c.md' });
  assert.equal(seen[0]!.path, '/jobs/wi_1/artifact?path=plan%2Fa+b%26c.md');
});

test('pf watch --artifact: the human face of a pointer and of content (newline added when missing); --json is the answer as is', T, async () => {
  let answer = '';
  const st = await fakeStation((r) => (r.url === '/profiles' ? { body: '{"index":[]}' } : { body: answer }));
  try {
    const env = { PF_DAEMON_SOCKET: st.sock };
    answer = '{"work_item":"wi_1","slug":"p#1","status":"paused","pointer":true,"path":"plan.md"}';
    assert.deepEqual(await runPf(['watch', 'wi_1', '--once', '--artifact', 'plan.md'], env), { code: 0, stdout: 'artifact:   plan.md (p#1, paused) — pointer only; the work item is not running\n', stderr: '' });
    answer = `{"work_item":"wi_1","path":"plan.md","content":"${Buffer.from('a\nb').toString('base64')}"}`;
    assert.deepEqual(await runPf(['watch', 'wi_1', '--once', '--artifact', 'plan.md'], env), { code: 0, stdout: 'artifact:   plan.md (3 bytes)\na\nb\n', stderr: '' });
    assert.deepEqual(await runPf(['--json', 'watch', 'wi_1', '--artifact', 'plan.md'], env), { code: 0, stdout: answer + '\n', stderr: '' });
    assert.ok(st.seen.some((s) => s.url === '/jobs/wi_1/artifact?path=plan.md'));
  } finally {
    await st.close();
  }
});

test('pf watch --once ends with the work item\'s run notes from its AIHub: none prints nothing; an AIHub that cannot answer says so; --json is the snapshot alone', T, async () => {
  let notes: { status?: number; body: string } = { body: '{"notes":[],"tickets":[]}' };
  const snapshot = '{"work_item":"wi_1","slug":"p#1","known":true,"events":[],"last_seq":0}';
  const st = await fakeStation((r) => (r.url === '/profiles' ? { body: '{"index":[]}' } : r.url.startsWith('/jobs/') ? { body: snapshot }
    : r.url === '/aihub/api/v1/work-items/wi_1/notes' ? notes : { status: 404, body: '{"code":"CORE-404","detail":"no route"}' }));
  try {
    const env = { PF_DAEMON_SOCKET: st.sock };
    const head = 'work item:  p#1 (wi_1)\nstatus:     queued/preparing\nnote:       submitted, not yet registered with a monitor (queued/preparing, not an error)\n';
    assert.deepEqual(await runPf(['watch', 'wi_1', '--once'], env), { code: 0, stdout: head, stderr: '' });
    const note = (id: string, kind: string, state: string, title: string) =>
      ({ id, work_item_id: 'wi_1', slug: 'p#1', kind, title, body: '', evidence: '', step: 'build', round: 1, spawn: 1, machine_id: 'm', noted_at: 't', created_at: 't', state });
    notes = { body: JSON.stringify({ notes: [note('win_a', 'decision', 'handled', '选了保守做法'), note('win_b', 'risk', 'follow_up', 'a\u0007b')], tickets: [] }) };
    assert.deepEqual(await runPf(['watch', 'wi_1', '--once'], env), {
      code: 0, stdout: `${head}notes:      2\n  win_a decision handled: 选了保守做法\n  win_b risk follow_up: ab\n`, stderr: '' });
    notes = { status: 404, body: '{"code":"HTTP-404","detail":"404 page not found"}' };
    const failed = await runPf(['watch', 'wi_1', '--once'], env);
    assert.equal(failed.code, 0);
    assert.match(failed.stdout, /\nnotes:      unavailable \(.*404.*\)\n$/);
    assert.deepEqual(await runPf(['watch', 'wi_1', '--once', '--json'], env), { code: 0, stdout: snapshot + '\n', stderr: '' });
    assert.equal(st.seen.filter((s) => s.url.endsWith('/notes')).length, 3);
  } finally {
    await st.close();
  }
});

test('renderTranscript: no dispatch; the missing/running labels; the next page by --spawn or by --step/--round', T, () => {
  const base: protocol.TranscriptAnswer = { work_item: 'wi_1', dispatches: [], selection: { spawns: null }, entries: null, total: 0, after: 0, next_after: 0, more: false };
  assert.equal(renderTranscript('wi_1', base), 'transcript: wi_1 — no step has run in its capsule on this machine\n');
  const a: protocol.TranscriptAnswer = {
    ...base,
    slug: 'p#1',
    dispatches: [{ spawn: 1, step: 'plan', harness: 'pi', missing: true }, { spawn: 2, step: 'plan', harness: 'pi', running: true }],
    selection: { step: 'plan', round: 0, spawns: [1, 2] },
    entries: [
      { seq: 7, spawn: 2, at: 't', role: 'assistant', kind: 'tool_call', tool: 'bash', input: '  ls\n-la ', is_error: true },
      { seq: 12345, spawn: 2, at: 't', role: 'assistant', kind: 'text', text: 'x'.repeat(170) },
      { seq: 8, spawn: 2, at: 't', role: 'user', kind: 'text', text: 'cut', truncated: true },
    ],
    total: 3, next_after: 8, more: true,
  };
  assert.equal(renderTranscript('p#1', a),
    'transcript: p#1 — step plan, round -, dispatch #1 (no transcript), #2 (running); entries 3\n' +
    '    7 t assistant/tool_call bash (error): ls …\n' +
    `12345 t assistant/text: ${'x'.repeat(160)}…\n` +
    '    8 t user/text: cut…\n' +
    "more: pf watch 'p#1' --transcript --step plan --after 8\n");
  a.selection = { step: 'plan', round: 3, spawns: [] };
  assert.ok(renderTranscript('p#1', a).endsWith("more: pf watch 'p#1' --transcript --step plan --round 3 --after 8\n"));
  a.selection = { step: 'plan', round: 3, spawn: 2, spawns: [2] };
  assert.ok(renderTranscript('p#1', a).endsWith("more: pf watch 'p#1' --transcript --spawn 2 --after 8\n"));
});

// ---- what dev.29 changed against the Go pf, pinned ----------------------------

/** A recorded run's argv, stderr and exit (the cli-unit recording, re-recorded from the TS pf). */
function recorded(test: string, run: number): { argv: string[]; stderr: string; exit: number } {
  const r = golden(test).find((x) => x.kind === 'run' && x.run === run)!;
  return { argv: r.argv!, stderr: r.stderr!, exit: r.exit! };
}

test('a flag error lists the usage without -all and -demand, -json without decisions/dismiss (exit 2)', T, async () => {
  for (const [test, run] of [['TestRetiredWatchFacesAreGone', 1], ['TestRetiredWatchFacesAreGone', 3], ['TestDaemonFaceVerbExitCodeGoldens', 16]] as const) {
    const want = recorded(test, run);
    assert.match(want.stderr, /\n {4}\tmachine-readable output for --once \/ --transcript\n/);
    assert.doesNotMatch(want.stderr, /^ {2}-(all|demand)$|decisions|dismiss/m);
    assert.deepEqual(await runPf(want.argv, { PF_DAEMON_SOCKET: '/nonexistent/polyforge.sock' }), { code: want.exit, stdout: '', stderr: want.stderr });
  }
  // and the deleted flags themselves are unknown
  for (const flag of ['--all', '--demand']) {
    const r = await runPf(['watch', 'wi_1', '--once', flag], { PF_DAEMON_SOCKET: '/nonexistent/polyforge.sock' });
    assert.equal(r.code, 2);
    assert.ok(r.stderr.startsWith(`flag provided but not defined: -${flag.slice(2)}\n`), r.stderr);
  }
});

test('the work-item-required refusals no longer point at `pf watch decisions`', T, async () => {
  for (const argv of [['watch'], ['watch', '--once']]) {
    assert.deepEqual(await runPf(argv, {}), { code: 1, stdout: '', stderr: 'pf: watch: a work item id is required (pf watch <wi> --once)\n' });
  }
  assert.deepEqual(await runPf(['watch', 'a', 'b'], {}), { code: 1, stdout: '', stderr: 'pf: watch: expected one work item id (with --once)\n' });
});

test('C-2: a retired chat-watcher word (and decisions/dismiss) is a work item id — the station answers it', T, async () => {
  const st = await fakeStation((r) => (r.url === '/profiles'
    ? { body: '{"index":[]}' }
    : { status: 404, body: `{"code":"CORE-404","detail":"work item ${r.url.split('/')[2]} is unknown or unreadable at aihub"}` }));
  try {
    for (const word of ['list', 'ack', 'subscribe', 'unsubscribe', 'adopt', 'decisions', 'dismiss']) {
      const before = st.seen.length;
      assert.deepEqual(await runPf(['watch', word, '--once'], { PF_DAEMON_SOCKET: st.sock }), { code: 1, stdout: '', stderr: `pf: CORE-404: work item ${word} is unknown or unreadable at aihub\n` });
      assert.deepEqual(st.seen.slice(before).map((s) => `${s.method} ${s.url}`), ['GET /profiles', `GET /jobs/${word}/watch?after=0`]);
    }
    const before = st.seen.length;
    assert.deepEqual(await runPf(['watch', 'adopt', 'wi_1'], { PF_DAEMON_SOCKET: st.sock }), { code: 1, stdout: '', stderr: 'pf: watch: expected one work item id (with --once)\n' });
    assert.equal(st.seen.length, before, 'a two-id refusal sends nothing');
  } finally {
    await st.close();
  }
});
