// step.test.ts — `pf step` beyond the goldens: the question's byte bound
// and UTF-8 check on stdin (the golden's argv case cannot reach node, CR
// "utf8"), memory show's two faces, the hub writes' JSON as Go marshals it,
// and the step context: the token rides as the Bearer, no Cell is resolved
// or named, and outside a step nothing is sent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MaxAskBytes as capsuleMaxAskBytes } from '@polyforge/pf-core/capsule';
import { MaxAskBytes } from '../../src/verbs/step/verbs_step.ts';
import { memoryWriterLine } from '../../src/shared/memory.ts';
import { GoRawJSON } from '@polyforge/pf-core/contract';
import { fakeStation, runPf, type Answer, type Seen } from './station.ts';

const T = { timeout: 15_000 };

/** A step's env against a fake station answering /step/call by handler; the station's requests. */
async function inStep(handler: (verb: string, args: Record<string, unknown>, req: Seen) => Answer, fn: (env: Record<string, string>, seen: Seen[]) => Promise<void>): Promise<void> {
  const st = await fakeStation((req) => {
    const call = JSON.parse(req.body || '{}') as { verb?: string; args?: Record<string, unknown> };
    return handler(call.verb ?? '', call.args ?? {}, req);
  });
  try {
    await fn({ PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_DAEMON_SOCKET: st.sock }, st.seen);
  } finally {
    await st.close();
  }
}

test('MaxAskBytes is capsule.MaxAskBytes (kept local so the step path loads no capsule module)', T, () => {
  assert.equal(MaxAskBytes, capsuleMaxAskBytes);
});

test('pf step ask: the bound counts bytes, stdin is trimmed and must be UTF-8; nothing refused reaches the station', T, async () => {
  await inStep(() => ({ body: '{"at":"2026-11-11T10:00:00Z","step":"build","spawn":2}' }), async (env, seen) => {
    const r = await runPf(['step', 'ask', '-'], env, { stdin: Buffer.from([0x20, 0x71, 0xff, 0xfe, 0x0a]) });
    assert.deepEqual(r, { code: 1, stdout: '', stderr: 'pf: ask: the question is not valid UTF-8\n' });
    const wide = '中'.repeat(2731); // 8193 bytes, 2731 characters
    assert.deepEqual(await runPf(['step', 'ask', wide], env), { code: 1, stdout: '', stderr: `pf: ask: the question is 8193 bytes, over the 8192-byte bound: ask the one thing you need and put the detail in an artifact\n` });
    // stdin is read to the bound + 1: a longer one reports 8193
    assert.match((await runPf(['step', 'ask', '-'], env, { stdin: 'x'.repeat(20000) })).stderr, /^pf: ask: the question is 8193 bytes, over the 8192-byte bound/);
    assert.equal(seen.length, 0);
    const ok = await runPf(['step', 'ask', '-'], env, { stdin: '\n' + 'y'.repeat(8192) }); // exactly bound + 1 bytes read, the trimmed question at the bound
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(ok.stdout, 'asked (step build, spawn 2, 2026-11-11T10:00:00Z): now end your turn — the daemon shows the question to the owner and brings the reply back into this session\n');
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.body, `{"args":{"text":"${'y'.repeat(8192)}"},"verb":"ask"}`);
  });
});

test('pf step memory show: the human header (writer details, the byte cap) and --json (the server bytes plus "content")', T, async () => {
  const meta = '{"id":"mem_1","type":"experience.wrap","title":"","owner_user_id":"u_1","writer_kind":"step","writer_details":{"wi":"wi_1","n":3,"skip":"","none":null,"o":{"a": 1}},"visibility":"project","updated_at":"t","content_len":9}';
  await inStep(() => ({ body: `{"meta":${meta} ,"content":"the body\\n<&>"}` }), async (env, seen) => {
    const human = await runPf(['step', 'memory', 'show', 'mem_1', '--max-bytes', '5'], env);
    assert.deepEqual(human, {
      code: 0,
      stderr: '',
      stdout: 'id: mem_1\ntype: experience.wrap\ntitle: -\nauthor: u_1\nwriter: step (n=3, o={"a": 1}, wi=wi_1)\nvisibility: project\nupdated: t\ncontent_len: 9\n\nthe b\n[truncated: showed 5 of 12 bytes — use --max-bytes 0 for the full body]\n',
    });
    assert.equal(seen[0]!.body, '{"args":{"id":"mem_1"},"verb":"memory.show"}');
    const json = await runPf(['--json', 'step', 'memory', 'show', 'mem_1'], env);
    assert.deepEqual(json, { code: 0, stderr: '', stdout: meta.slice(0, -1) + ',"content":"the body\\n\\u003c\\u0026\\u003e"}\n' });
  });
  await inStep(() => ({ body: '{"content":"x"}' }), async (env) => {
    assert.deepEqual(await runPf(['step', 'memory', 'show', 'mem_1'], env), { code: 1, stdout: '', stderr: "pf: step memory show: the daemon's answer is unreadable\n" });
  });
  assert.equal(memoryWriterLine(null, undefined), '-');
  assert.equal(memoryWriterLine('human', undefined), 'human');
  assert.equal(memoryWriterLine('human', new GoRawJSON('{"a":"","b":null}')), 'human');
});

test('pf step remember: tags trimmed (none = null), the body from @file, the local check before any call', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c6-rem-'));
  try {
    writeFileSync(join(dir, 'b.md'), '做了什么\n');
    await inStep(() => ({ body: '{"id":"mem_9","type":"experience.wrap","visibility":"project"}' }), async (env, seen) => {
      assert.deepEqual(await runPf(['step', 'remember', '--type', 'experience.wrap', '--title', ' t ', '@b.md'], env, { cwd: dir }), { code: 0, stdout: 'stored mem_9 (type experience.wrap, visibility project)\n', stderr: '' });
      assert.equal(seen[0]!.body, '{"args":{"content":"做了什么\\n","tags":null,"title":"t","type":"experience.wrap"},"verb":"remember"}');
      await runPf(['step', 'remember', '--type', 'experience.wrap', '--title', 't', '--tags', ' a, ,b ', 'x', 'y'], env);
      assert.equal(seen[1]!.body, '{"args":{"content":"x y","tags":["a","b"],"title":"t","type":"experience.wrap"},"verb":"remember"}');
      assert.deepEqual(await runPf(['step', 'remember', '--type', 'experience.wrap', '--title', 't', '@missing.md'], env, { cwd: dir }), { code: 1, stdout: '', stderr: 'pf: step remember: open missing.md: no such file or directory\n' });
      assert.deepEqual(await runPf(['step', 'remember', '--type', 'experience.wrap', '--title', 't'], env), { code: 1, stdout: '', stderr: 'pf: step remember: refused — the body is empty\n' });
      assert.equal(seen.length, 2);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pf step hub: JSON values compacted and HTML-escaped as Go marshals a RawMessage; batch null is [], a non-array is refused', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c6-hub-'));
  try {
    writeFileSync(join(dir, 'null.json'), 'null\n');
    writeFileSync(join(dir, 'obj.json'), '{"verb":"file"}');
    writeFileSync(join(dir, 'ops.json'), '[ {"verb" : "attrs", "value": {"x": "<b>"}} ]');
    await inStep(() => ({ body: '{"call":4,"pending":["4.1"],"note":"recorded pending"}' }), async (env, seen) => {
      const r = await runPf(['step', 'hub', 'attrs', 'wi_x', '--set', 'integration', '{ "state" : "<a&b>" }', '--if', 'p=a=b', '--if', 'p=c'], env);
      assert.deepEqual(r, { code: 0, stdout: '4.1: recorded pending\n', stderr: '' });
      assert.equal(seen[0]!.body, '{"args":{"if":{"p":"c"},"name":"integration","per_owner":"","target":"wi_x","value":{"state":"\\u003ca\\u0026b\\u003e"}},"verb":"hub.attrs"}');
      await runPf(['step', 'hub', 'batch', '@null.json'], env, { cwd: dir });
      assert.equal(seen[1]!.body, '{"args":{"ops":[]},"verb":"hub.batch"}');
      await runPf(['step', 'hub', 'batch', '@ops.json'], env, { cwd: dir });
      assert.equal(seen[2]!.body, '{"args":{"ops":[{"verb":"attrs","value":{"x":"\\u003cb\\u003e"}}]},"verb":"hub.batch"}');
      assert.deepEqual(await runPf(['step', 'hub', 'batch', '@obj.json'], env, { cwd: dir }), {
        code: 1, stdout: '',
        stderr: 'pf: step hub batch: the ops file is a JSON array of writes ({"verb": "file"|"attrs"|"wrap-attrs", …}): json: cannot unmarshal object into Go value of type []json.RawMessage\n',
      });
      assert.deepEqual(await runPf(['step', 'hub', 'list'], env), { code: 0, stdout: '{"call":4,"pending":["4.1"],"note":"recorded pending"}\n', stderr: '' });
      assert.equal(seen[3]!.body, '{"args":{"attrs":null,"bundle":"","limit":0,"status":""},"verb":"hub.list"}');
      assert.deepEqual(await runPf(['step', 'hub', 'wrap-attrs', 'landing', ''], env), { code: 1, stdout: '', stderr: 'pf: step hub wrap-attrs is required (JSON, @file or -)\n' });
      assert.equal(seen.length, 4);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('step context: the token is the Bearer and no Cell is resolved or named; without both markers nothing is sent; --profile is refused', T, async () => {
  await inStep(() => ({ body: '{"work_item":"wi_1","known":true,"events":[],"last_seq":0}' }), async (env, seen) => {
    const tok = { ...env, PF_STEP_TOKEN: 'pfst_x' };
    const r = await runPf(['step', 'lock-check', '--repo', 'app'], tok);
    assert.equal(r.code, 0, r.stderr);
    // a step may read a snapshot (watch is an execution-plane verb): no GET /profiles, no X-PF-Profile, the Bearer
    assert.equal((await runPf(['--json', 'watch', 'wi_1', '--once'], tok)).code, 0);
    assert.deepEqual(seen.map((s) => [s.method, s.url, s.headers.authorization, s.headers['x-pf-profile']]), [
      ['POST', '/step/call', 'Bearer pfst_x', undefined],
      ['GET', '/jobs/wi_1/watch?after=0', 'Bearer pfst_x', undefined],
    ]);
    const n = seen.length;
    const outside = 'pf: step: runs inside a workflow step only (PF_WI_ID and PF_DAEMON_ID are not set): it is a step\'s entry point into the daemon that started it\n';
    // a token alone is no step (Go: step mode is both markers)
    assert.deepEqual(await runPf(['step', 'ask', 'q'], { PF_DAEMON_SOCKET: env.PF_DAEMON_SOCKET!, PF_STEP_TOKEN: 'pfst_x' }), { code: 1, stdout: '', stderr: outside });
    assert.deepEqual(await runPf(['step', 'ask', 'q'], { PF_DAEMON_SOCKET: env.PF_DAEMON_SOCKET!, PF_WI_ID: 'wi_st', PF_STEP_TOKEN: 'pfst_x' }), { code: 1, stdout: '', stderr: outside });
    const prof = await runPf(['--profile', 'alpha', 'step', 'ask', 'q'], tok);
    assert.equal(prof.code, 1);
    assert.match(prof.stderr, /^pf: DAEMON-403: --profile alpha refused inside a workflow step or task/);
    assert.equal(seen.length, n);
  });
});

test('pf step note: the note, its list and the wrap mark go to the station as note.*; the evidence lines join; no work item or time is sent', T, async () => {
  const note = '{"id":"win_1","work_item_id":"wi_st","slug":"p#1","kind":"decision","title":"chose A","body":"","evidence":"","step":"build","round":1,"spawn":1,"machine_id":"m","noted_at":"t","created_at":"t","state":"open"}';
  await inStep((verb) => ({ body: verb === 'note.list' ? `{"notes":[${note}],"tickets":[]}` : note }), async (env, seen) => {
    let r = await runPf(['step', 'note', '--kind', '自行决定', '--title', 'chose A', '--evidence', 'npm test → 0', '--evidence', 'a.ts:3', 'it', 'is', 'cheaper'], env);
    assert.deepEqual(r, { code: 0, stdout: 'noted win_1 (decision) — go on with your work\n', stderr: '' });
    assert.deepEqual(JSON.parse(seen[0]!.body), { args: { body: 'it is cheaper', evidence: 'npm test → 0\na.ts:3', kind: '自行决定', title: 'chose A' }, verb: 'note.add' });
    r = await runPf(['step', 'note', 'list'], env);
    assert.deepEqual(r, { code: 0, stdout: 'win_1  decision  open  chose A\n', stderr: '' });
    assert.deepEqual(JSON.parse(seen[1]!.body), { args: {}, verb: 'note.list' });
    r = await runPf(['step', 'note', 'mark', 'win_1', '--as', 'follow-up', '--reason', 'later'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(seen[2]!.body), { args: { id: 'win_1', reason: 'later', state: 'follow-up' }, verb: 'note.mark' });
    assert.equal((await runPf(['step', 'note', '--title', 'x'], env)).code, 1, 'no --kind');
    assert.equal((await runPf(['step', 'note', 'mark'], env)).code, 1, 'no id');
    assert.equal(seen.length, 3);
  });
});

test('pf step followup: the report and the project list go to the station as followup.*; an encode-check work item is said', T, async () => {
  const item = '{"id":"fu_1","project":"p","fp":"x","title":"retry budget","severity":"unrated","state":"unclaimed","occurrences":2,"sources":[],"created_by":"u","created_at":"t","updated_at":"t"}';
  await inStep((verb) => ({ body: verb === 'followup.list' ? `{"followups":[${item}],"total":1}` : `{"followup":${item},"created":false,"linked":true,"encode_check":"p#9"}` }), async (env, seen) => {
    let r = await runPf(['step', 'followup', '--title', 'retry budget', '--area', 'core', '--note', 'win_1', 'seen', 'twice'], env);
    assert.deepEqual(r, { code: 0, stdout: 'already in the ledger, now seen again: fu_1 (seen 2)\nseen more than once: p#9 was filed to encode it as a check\n', stderr: '' });
    assert.deepEqual(JSON.parse(seen[0]!.body), { args: { area: 'core', body: 'seen twice', note: 'win_1', recurs: '', severity: '', title: 'retry budget' }, verb: 'followup.add' });
    r = await runPf(['step', 'followup', 'list', '--mine'], env);
    assert.deepEqual(r, { code: 0, stdout: 'fu_1  unclaimed  seen 2  retry budget\n', stderr: '' });
    assert.deepEqual(JSON.parse(seen[1]!.body), { args: { area: '', mine: true, state: 'all' }, verb: 'followup.list' });
    assert.equal((await runPf(['step', 'followup', 'x'], env)).code, 1, 'no --title');
  });
});
