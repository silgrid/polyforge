import { stationCarrier as workCalls } from '@polyforge/execution';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AihubClient } from '@polyforge/hub';
import type { protocol } from '@polyforge/contract/host';
import type { OpContext } from '@polyforge/execution';
import type { EngineRequest } from '@polyforge/contract/host';
import { watchArtifact, watchOnce, watchTranscript } from '@polyforge/execution';
import { renderTranscript } from '@polyforge/execution';
import { fakeStation, runPf } from '../helpers.ts';

const T = { timeout: 15_000 };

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
  const st = await fakeStation((r) => (r.path === '/profiles' ? { body: '{"index":[]}' } : { body: answer }));
  try {
    const env = { PF_DAEMON_SOCKET: st.socket };
    answer = '{"work_item":"wi_1","slug":"p#1","status":"paused","pointer":true,"path":"plan.md"}';
    assert.deepEqual(await runPf(['watch', 'wi_1', '--once', '--artifact', 'plan.md'], env), { code: 0, stdout: 'artifact:   plan.md (p#1, paused) — pointer only; the work item is not running\n', stderr: '' });
    answer = `{"work_item":"wi_1","path":"plan.md","content":"${Buffer.from('a\nb').toString('base64')}"}`;
    assert.deepEqual(await runPf(['watch', 'wi_1', '--once', '--artifact', 'plan.md'], env), { code: 0, stdout: 'artifact:   plan.md (3 bytes)\na\nb\n', stderr: '' });
    assert.deepEqual(await runPf(['--json', 'watch', 'wi_1', '--artifact', 'plan.md'], env), { code: 0, stdout: answer + '\n', stderr: '' });
    assert.ok(st.seen.some((s) => s.path === '/jobs/wi_1/artifact?path=plan.md'));
  } finally {
    await st.close();
  }
});

test('pf watch --once ends with the work item\'s run notes from its AIHub: none prints nothing; an AIHub that cannot answer says so; --json is the snapshot alone', T, async () => {
  let notes: { status?: number; body: string } = { body: '{"notes":[],"tickets":[]}' };
  const snapshot = '{"work_item":"wi_1","slug":"p#1","known":true,"events":[],"last_seq":0}';
  const st = await fakeStation((r) => (r.path === '/profiles' ? { body: '{"index":[]}' } : r.path.startsWith('/jobs/') ? { body: snapshot }
    : r.path === '/aihub/api/v1/work-items/wi_1/notes' ? notes : { status: 404, body: '{"code":"CORE-404","detail":"no route"}' }));
  try {
    const env = { PF_DAEMON_SOCKET: st.socket };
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
    assert.equal(st.seen.filter((s) => s.path.endsWith('/notes')).length, 3);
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

test('host pause/resume, event bus cursors, watch argument conflicts, and retired watch faces', T, async t => {
  let routes: Record<string, { status?: number; body: string }> = {};
  const unexpected: string[] = [];
  const st = await fakeStation((req) => {
    const key = `${req.method} ${req.path}`;
    const hit = routes[key];
    if (!hit) {
      unexpected.push(key);
      return { status: 599, body: JSON.stringify({ code: 'TEST-UNEXPECTED', detail: key }) };
    }
    return hit;
  });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };

  routes = { 'POST /ops/pause': { body: '{"busyCells":[],"idle":true,"paused":true,"running":0}' } };
  assert.deepEqual(await runPf(['pause', '--host'], env), { code: 0, stdout: 'Host paused; no sync, publish or merge is running.\n', stderr: '' });
  const busyBody = '{"busyCells":["blue"],"idle":false,"paused":true,"running":1}';
  routes = { 'POST /ops/pause': { body: busyBody } };
  assert.deepEqual(await runPf(['pause', '--host'], env), { code: 0, stdout: 'Host paused; a sync, publish or merge is still running.\n', stderr: '' });
  assert.deepEqual(await runPf(['--json', 'pause', '--host'], env), { code: 0, stdout: busyBody + '\n', stderr: '' });
  routes = { 'POST /ops/resume': { body: '{"paused":false}' } };
  assert.deepEqual(await runPf(['resume', '--host'], env), { code: 0, stdout: 'Host resumed: accepting new work.\n', stderr: '' });
  assert.deepEqual(await runPf(['--json', 'resume', '--host'], env), { code: 0, stdout: '{"paused":false}\n', stderr: '' });
  assert.deepEqual(unexpected, []);

  st.seen.length = 0;
  routes = {};
  const localErrors: readonly [string[], number, string][] = [
    [['--profile', 'blue', 'pause', '--host'], 1, 'pf: Host pause and resume take no --profile\n'],
    [['--profile', 'blue', 'resume', '--host'], 1, 'pf: Host pause and resume take no --profile\n'],
    [['pause', '--host', 'w'], 1, 'pf: pause --host: takes no work item\n'],
    [['resume', '--host', 'w'], 1, 'pf: resume --host: takes no work item\n'],
    [['watch', '--host', 'w'], 1, 'pf: watch: host and event watch take no work item\n'],
    [['watch', '--host', '--artifact', 'file'], 1, 'pf: watch: host and event watch take no work item\n'],
    [['watch', '--host', '--transcript'], 1, 'pf: watch: host and event watch take no work item\n'],
    [['watch', '--once', '--bus', '--transcript'], 1, 'pf: watch: host and event watch take no work item\n'],
    [['watch', '--topics', 'host', '--once'], 1, 'pf: watch: --topics and --since require --bus\n'],
    [['watch', '--since', 'e:1', '--host'], 1, 'pf: watch: --topics and --since require --bus\n'],
    [['watch', 'w', '--events', '3', '--topics', 'host'], 1, 'pf: watch: --topics and --since require --bus\n'],
    [['watch'], 1, 'pf: watch: a work item id is required (pf watch <wi> --once)\n'],
    [['watch', 'adopt', 'wi_1'], 1, 'pf: watch: expected one work item id (with --once)\n'],
    [['watch', 'subscribe', 'wi_1'], 1, 'pf: watch: expected one work item id (with --once)\n'],
    [['watch', 'unsubscribe', 'wi_1'], 1, 'pf: watch: expected one work item id (with --once)\n'],
    [['chat', 'init', '--harness', 'claude', '--harness-session', 's'], 2, 'pf: unknown command "chat" (see `pf help`)\n'],
  ];
  for (const [argv, code, stderr] of localErrors) {
    assert.deepEqual(await runPf(argv, env), { code, stdout: '', stderr }, argv.join(' '));
  }
  for (const [argv, flag] of [
    [['watch', '--chat', 'chat_x'], '-chat'],
    [['watch', '--wait-decision'], '-wait-decision'],
    [['watch', '--statusline', '--harness-session', '-'], '-statusline'],
  ] as const) {
    const r = await runPf([...argv], env);
    assert.equal(r.code, 2, flag);
    assert.match(r.stderr, new RegExp(`^flag provided but not defined: ${flag}\\nUsage of pf watch:\\n`), flag);
  }
  assert.equal(st.seen.length, 0);

  routes = { 'GET /profiles': { status: 503, body: '{"code":"DAEMON-503","detail":"workspace index unavailable"}' } };
  for (const argv of [
    ['watch', 'list'],
    ['watch', 'ack'],
    ['watch', 'list', '--once'],
    ['watch', 'subscribe', '--once'],
    ['watch', 'unsubscribe', '--once'],
    ['watch', 'adopt', '--once'],
    ['watch', 'ack', '--once'],
  ]) {
    st.seen.length = 0;
    const r = await runPf(argv, env);
    assert.equal(r.code, 1, argv.join(' '));
    assert.equal(r.stdout, '', argv.join(' '));
    assert.match(r.stderr, /^pf: DAEMON-410: .*GET \/profiles: DAEMON-503: workspace index unavailable/, argv.join(' '));
    assert.deepEqual(st.seen.map(s => `${s.method} ${s.path}`), ['GET /profiles'], argv.join(' '));
  }

  const resetEvent = '{"epoch":"new","reset":true,"seq":4,"snapshot":{"host":null}}';
  const wiEvent = '{"at":"2026-03-01T09:00:00.000Z","data":{"hub":"blue","project":"demo","wi":"wi_demo"},"epoch":"e","kind":"wi.submitted","seq":4,"topic":"wi/blue/demo"}';
  const ackEvent = '{"at":"2026-03-01T09:00:00.000Z","data":{"id":"m1"},"epoch":"e","kind":"msg.ack","seq":5,"topic":"mailbox/owner"}';
  routes = {
    'GET /events?topics=host&wait=25s': { body: `[${resetEvent}]` },
    'GET /events?topics=host&since=old%3A12&wait=25s': { body: `[${resetEvent}]` },
    'GET /events?topics=host&since=e%3A0&wait=25s': { body: '[]' },
    'GET /events?topics=wi%2Fblue%2Fdemo%2Cmailbox%2Fowner&since=e%3A3&wait=25s': { body: `[${wiEvent},${ackEvent}]` },
  };
  assert.deepEqual(await runPf(['watch', '--bus', '--once'], env), { code: 0, stdout: resetEvent + '\n', stderr: '' });
  assert.deepEqual(await runPf(['watch', '--bus', '--once', '--since', 'old:12'], env), { code: 0, stdout: resetEvent + '\n', stderr: '' });
  assert.deepEqual(await runPf(['watch', '--bus', '--once', '--since', 'e:0'], env), { code: 0, stdout: '', stderr: '' });
  assert.deepEqual(await runPf(['watch', '--bus', '--once', '--topics', 'wi/blue/demo,mailbox/owner', '--since', 'e:3'], env), {
    code: 0, stdout: `${wiEvent}\n${ackEvent}\n`, stderr: '',
  });
  assert.deepEqual(unexpected, []);

  st.seen.length = 0;
  routes = {
    'GET /jobs/wi_def/watch?after=0': { body: '{"work_item":"x","known":true,"events":null,"last_seq":0}' },
    'GET /aihub/api/v1/work-items/wi_def/notes': { body: '{"notes":[],"tickets":[]}' },
    'POST /jobs/p%232/answer': { body: '{"question_id":"q-1"}' },
  };
  const routedEnv = { ...env, PF_PROFILE: 'beta', PF_USER_ID: 'u' };
  const wBeta = await runPf(['watch', 'wi_def', '--once'], routedEnv);
  assert.deepEqual(wBeta, {
    code: 0,
    stdout: 'work item:  x\nstatus:     queued/preparing\nnote:       submitted, not yet registered with a monitor (queued/preparing, not an error)\n',
    stderr: '',
  });
  const wGamma = await runPf(['--profile', 'gamma', 'watch', 'wi_def', '--once'], routedEnv);
  assert.equal(wGamma.code, 0, wGamma.stderr);
  const ans = await runPf(['answer', 'p#2', '--text', 'yes'], routedEnv);
  assert.deepEqual(ans, {
    code: 0,
    stdout: 'message recorded for step  (dispatch 0, at ): accepted by the step process; delivery confirmation pending for this dispatch\n',
    stderr: '',
  });
  assert.deepEqual(unexpected, []);
  assert.deepEqual(
    st.seen.map(r => [r.method, r.path, r.headers['x-pf-profile']]),
    [
      ['GET', '/jobs/wi_def/watch?after=0', 'beta'],
      ['GET', '/aihub/api/v1/work-items/wi_def/notes', 'beta'],
      ['GET', '/jobs/wi_def/watch?after=0', 'gamma'],
      ['GET', '/aihub/api/v1/work-items/wi_def/notes', 'gamma'],
      ['POST', '/jobs/p%232/answer', 'beta'],
    ],
  );
  assert.deepEqual(JSON.parse(st.seen.at(-1)!.body), { answer_text: 'yes', answered_by: 'u' });
});

test('pf watch --transcript forwards flags, renders text and empty transcripts, and rejects all nine usage errors', T, async t => {
  const sample = JSON.stringify({
    work_item: 'wi_1', slug: 'proj#7',
    dispatches: [{ spawn: 3, step: 'build', round: 2, harness: 'pi', running: true }],
    selection: { step: 'build', round: 2, spawns: [3] },
    entries: [
      { seq: 1, spawn: 3, at: '2026-11-30T10:00:01Z', role: 'user', kind: 'text', text: '# This dispatch\nmore lines', truncated: true, full_chars: 9000 },
      { seq: 2, spawn: 3, at: '2026-11-30T10:00:02Z', role: 'assistant', kind: 'tool_call', tool: 'bash', input: '{"command":"go test ./..."}' },
      { seq: 3, spawn: 3, at: '2026-11-30T10:00:03Z', role: 'tool', kind: 'tool_result', text: 'FAIL', tool: 'bash', is_error: true },
    ],
    total: 10, after: 0, next_after: 3, more: true,
  });
  const empty = '{"work_item":"wi_2","dispatches":[],"selection":{"spawns":null},"entries":[],"total":0,"after":0,"next_after":0,"more":false}';
  const unexpected: string[] = [];
  const routes: Record<string, { body: string }> = {
    'GET /profiles': { body: '{"profiles":[],"index":[]}' },
    'GET /jobs/proj%237/transcript?after=40&limit=50&max_chars=300&round=2&step=build': { body: sample },
    'GET /jobs/wi_1/transcript?limit=200&max_chars=4000&spawn=5': { body: sample },
    'GET /jobs/wi_1/transcript?limit=200&max_chars=4000': { body: sample },
    'GET /jobs/wi_2/transcript?limit=200&max_chars=4000': { body: empty },
  };
  const st = await fakeStation((req) => {
    const key = `${req.method} ${req.path}`;
    const hit = routes[key];
    if (!hit) {
      unexpected.push(key);
      return { status: 599, body: JSON.stringify({ code: 'TEST-UNEXPECTED', detail: key }) };
    }
    return hit;
  });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };
  const renderedSample =
    'transcript: proj#7 — step build, round 2, dispatch #3 (running); entries 10\n' +
    '    1 2026-11-30T10:00:01Z user/text: # This dispatch …\n' +
    '    2 2026-11-30T10:00:02Z assistant/tool_call bash: {"command":"go test ./..."}\n' +
    '    3 2026-11-30T10:00:03Z tool/tool_result bash (error): FAIL\n' +
    "more: pf watch 'wi_1' --transcript --step build --round 2 --after 3\n";

  const json = await runPf(['watch', 'proj#7', '--transcript', '--step', 'build', '--round', '2', '--after', '40', '--limit', '50', '--max-chars', '300', '--json'], env);
  assert.deepEqual(json, { code: 0, stdout: sample + '\n', stderr: '' });
  assert.equal(st.seen.at(-1)!.path, '/jobs/proj%237/transcript?after=40&limit=50&max_chars=300&round=2&step=build');

  const bySpawn = await runPf(['watch', 'wi_1', '--transcript', '--spawn', '5'], env);
  assert.equal(st.seen.at(-1)!.path, '/jobs/wi_1/transcript?limit=200&max_chars=4000&spawn=5');
  assert.deepEqual(bySpawn, { code: 0, stdout: renderedSample, stderr: '' });

  const selectorless = await runPf(['watch', 'wi_1', '--transcript'], env);
  assert.equal(st.seen.at(-1)!.path, '/jobs/wi_1/transcript?limit=200&max_chars=4000');
  assert.deepEqual(selectorless, { code: 0, stdout: renderedSample, stderr: '' });

  const noSteps = await runPf(['watch', 'wi_2', '--transcript'], env);
  assert.equal(st.seen.at(-1)!.path, '/jobs/wi_2/transcript?limit=200&max_chars=4000');
  assert.deepEqual(noSteps, { code: 0, stdout: 'transcript: wi_2 — no step has run in its capsule on this machine\n', stderr: '' });
  assert.deepEqual(unexpected, []);

  st.seen.length = 0;
  const usageErrors: readonly [string[], string][] = [
    [['watch', 'wi_1', '--once', '--step', 'build'], 'pf: DAEMON-400: watch: --step belongs to --transcript (pf watch <wi> --transcript --step ...)\n'],
    [['watch', 'wi_1', '--once', '--limit', '5'], 'pf: DAEMON-400: watch: --limit belongs to --transcript (pf watch <wi> --transcript --limit ...)\n'],
    [['watch', 'wi_1', '--transcript', '--artifact', 'plan.md'], 'pf: DAEMON-400: watch: --transcript reads a conversation; --artifact belongs to the snapshot read (--once)\n'],
    [['watch', 'wi_1', '--transcript', '--spawn', '2', '--round', '1'], "pf: DAEMON-400: watch: --spawn selects one dispatch; --step/--round select a step's round — not both\n"],
    [['watch', 'wi_1', '--transcript', '--limit', '0'], 'pf: DAEMON-400: watch: --limit 0 is out of range [1, 1000]\n'],
    [['watch', 'wi_1', '--transcript', '--max-chars', '70000'], 'pf: DAEMON-400: watch: --max-chars 70000 is out of range [1, 65536]\n'],
    [['watch', 'wi_1', '--transcript', '--round', '0'], 'pf: DAEMON-400: watch: --round 0 is out of range [1, 2147483648]\n'],
    [['--json', 'watch', 'wi_1', '--transcript', '--spawn', '1', '--step', 'a'], '{"code":"DAEMON-400","detail":"watch: --spawn selects one dispatch; --step/--round select a step\'s round — not both"}\n'],
    [['watch', 'wi_1', '--transcript', '--json', '--limit', '0'], '{"code":"DAEMON-400","detail":"watch: --limit 0 is out of range [1, 1000]"}\n'],
  ];
  for (const [argv, stderr] of usageErrors) {
    assert.deepEqual(await runPf(argv, env), { code: 1, stdout: '', stderr }, argv.join(' '));
  }
  assert.deepEqual(st.seen, []);
});
