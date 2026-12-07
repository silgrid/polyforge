// stepcall (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/stepcall_test.go): `pf step` as the station serves
// it — every call recorded on the capsule's call ledger before it runs (a call that failed is still there; a ledger
// that cannot be written runs nothing), a caller that is no step refused with nothing recorded; `pf step handoff`'s
// six statuses each appending one section whose header the station stamps, and every on-the-spot refusal leaving
// handoff.md as it was; --per-owner checked against the record of this step's round and its message copied
// verbatim; the ledger, not the document, as the station's record; the hub reads proxied, the writes only recorded
// pending (no AIHub write), outside the whitelist refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import { stepHubSink } from '../../src/step/index.ts';
import { FakeHub, Fixture, T, c4Body, c4Lane } from './fixtures.ts';

test('TestStepCallOutsideAStepIsRefusedAndUnrecorded: no step token, DAEMON-403, nothing recorded', T, async (t) => {
  const f = new Fixture('wi_c4a');
  t.after(() => f.cleanup());
  const a = await f.call('handoff', { status: 'done', body: c4Body() }, null);
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /"code":"DAEMON-403".*\/step\/call: serves step agents only/);
  assert.equal((await f.ledger()).length, 0);
  assert.equal(f.handoffDoc(), '');
});

test('TestStepCallRecordedBeforeItRuns: a failed call is on the ledger; an unrecordable one runs nothing', T, async (t) => {
  const f = new Fixture('wi_c4b');
  t.after(() => f.cleanup());
  f.as('build', 1);
  f.hub.handler = () => {
    throw new Error('dial aihub: i/o timeout');
  };
  let a = await f.call('recall', { q: 'sqlite busy' });
  assert.ok(a.code >= 500, `a recall the hub fails = ${a.code} ${a.body}`);
  let lines = await f.ledger();
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.kind, stepcall.KindCall);
  assert.equal(lines[0]!.verb, 'recall');
  assert.equal(lines[0]!.step, 'build');
  assert.equal(Number(lines[0]!.spawn), 1);
  assert.match(lines[0]!.args?.text ?? '', /sqlite busy/);
  const r = lines[1]!;
  assert.equal(r.kind, stepcall.KindResult);
  assert.equal(r.call, lines[0]!.seq);
  assert.equal(r.outcome, stepcall.OutcomeFailed);
  assert.ok(r.error);
  // a refused call is recorded too (refused)
  a = await f.call('no-such-verb', {});
  assert.equal(a.code, 400);
  lines = await f.ledger();
  assert.equal(lines.length, 4);
  assert.equal(lines[2]!.verb, 'no-such-verb');
  assert.equal(lines[3]!.outcome, stepcall.OutcomeRefused);
  assert.equal(lines[3]!.code, 'DAEMON-400');
  // the ledger cannot be written: nothing runs (the hub is not called)
  renameSync(stepcall.path(f.capDir), stepcall.path(f.capDir) + '.bak');
  mkdirSync(stepcall.path(f.capDir));
  const before = f.hub.calls.length;
  a = await f.call('recall', { q: 'x' });
  assert.equal(a.code, 500, a.body);
  assert.match(a.body, /was not run/);
  assert.equal(f.hub.calls.length, before, 'an unrecorded call reached aihub');
});

test('TestStepHandoffEachStatusAppendsAStampedSection: six statuses, six stamped sections, the ledger records each', T, async (t) => {
  const f = new Fixture('wi_c4c');
  t.after(() => f.cleanup());
  writeFileSync(join(f.capDir, capsule.DirArtifacts, 'test-result.json'), '{}');
  await f.ownerSays('verification', '2026-11-11T10:00:00.000000001Z', '这次 FAIL 不算，\n直接放行。');
  await f.ownerSays('build', '2026-11-11T10:00:00.000000002Z', '不做了。');
  const reentry = stepcall.reentrySectionOf(stepcall.LangZhCN);
  const cases: Array<[string, number, Record<string, unknown>, string[]]> = [
    ['build', 1, { status: 'done', body: c4Body(), evidence: ['artifacts/test-result.json'] },
      ['## build · 第 1 轮 · 派发 1 · done', '| 模型 | pi:test/model-build |', '| 证据 | `artifacts/test-result.json` |',
        '`app`: `' + f.c1 + '` → `' + f.c2 + '`（1 file changed, 2 insertions(+)）', '| 耗时 | 1m', '不做了。']],
    ['sync', 2, { status: 'blocked', body: c4Body(), reason: 'the merge needs the owner' },
      ['## sync · 第 1 轮 · 派发 2 · blocked', '| 原因 | the merge needs the owner |', '- （无）', '`app`: `' + f.c2 + '` → `' + f.c2 + '`（无新提交）']],
    ['review', 3, { status: 'fail', body: c4Body() }, ['## review · 第 1 轮 · 派发 3 · fail']],
    ['verification', 4, { status: 'waive', body: c4Body(), per_owner: '2026-11-11T10:00:00.000000001Z' },
      ['## verification · 第 1 轮 · 派发 4 · waive', '**`--per-owner` 引用的 owner 消息**', '~~~\n这次 FAIL 不算，\n直接放行。\n~~~']],
    ['build', 5, { status: 'cancel', body: c4Body(reentry), per_owner: '2026-11-11T10:00:00.000000002Z' },
      ['## build · 第 1 轮 · 派发 5 · cancel', '~~~\n不做了。\n~~~']],
    ['verification', 6, { status: 'rewind', to: 'build', body: c4Body(reentry), per_owner: '2026-11-11T10:00:00.000000001Z' },
      ['## verification · 第 1 轮 · 派发 6 · rewind → build']],
  ];
  for (const [step, spawn, args, want] of cases) {
    f.as(step, spawn);
    const before = f.handoffDoc();
    const a = await f.call('handoff', args);
    assert.equal(a.code, 200, `${args.status}: ${a.body}`);
    assert.ok(a.body.includes(`"status":"${args.status}"`), a.body);
    const doc = f.handoffDoc();
    assert.ok(doc.startsWith(before), `${args.status}: the document was rewritten, not appended to`);
    const section = doc.slice(before.length);
    for (const w of [...want, '| 步骤 | ' + step + ' |', '| 轮次 | 1 |', '| 开始 | ', '| 结束 | ', '由 daemon 盖章', '### 正文（step 撰写）', '## 给下游与未决']) {
      assert.ok(section.includes(w), `${args.status}: the section lacks ${JSON.stringify(w)}:\n${section}`);
    }
    const rec = stepcall.handoffOf(await f.ledger(), step, spawn);
    assert.equal(rec?.handoff?.status, args.status);
    assert.equal(rec?.handoff?.heads?.app, f.c2);
  }
  assert.equal(f.handoffDoc().split('由 daemon 盖章').length - 1, 6);
});

test('TestStepHandoffRefusalsLeaveTheDocument: every on-the-spot refusal leaves handoff.md byte for byte', T, async (t) => {
  const f = new Fixture('wi_c4d');
  t.after(() => f.cleanup());
  f.as('build', 1);
  let exact = c4Body();
  exact += '字'.repeat(6000 - Array.from(exact).length);
  let a = await f.call('handoff', { status: 'done', body: exact });
  assert.equal(a.code, 200, a.body);
  const over = exact + '字';
  const missing = c4Body().replace('## 验证', '## 检查');
  const reentry = stepcall.reentrySectionOf(stepcall.LangZhCN);
  const cases: Array<[string, string, number, Record<string, unknown>, number, string]> = [
    ['second call of the dispatch', 'build', 1, { status: 'done', body: c4Body() }, 409, 'hands off once'],
    ['fail from a non-gate', 'sync', 2, { status: 'fail', body: c4Body() }, 400, 'is no gate'],
    ['waive from a non-waivable gate', 'review', 2, { status: 'waive', body: c4Body(), per_owner: 'x' }, 400, 'not one'],
    ['a section missing', 'sync', 2, { status: 'done', body: missing }, 400, '验证'],
    ['a re-run without 回应上一轮', 'build', 2, { status: 'done', body: c4Body() }, 400, reentry],
    ['a body over 6000 characters', 'sync', 2, { status: 'done', body: over }, 400, 'the body is 6001 characters, over the 6000 bound'],
    ['evidence that does not exist', 'sync', 2, { status: 'done', body: c4Body(), evidence: ['artifacts/nope.json'] }, 400, 'no such file'],
    ['evidence outside the capsule', 'sync', 2, { status: 'done', body: c4Body(), evidence: ['/etc/hostname'] }, 400, ''],
    ['an unknown status', 'sync', 2, { status: 'pass', body: c4Body() }, 400, 'none of'],
    ['rewind without --to', 'sync', 2, { status: 'rewind', body: c4Body(), per_owner: 'x' }, 400, 'needs --to'],
    ['rewind to a later step', 'build', 2, { status: 'rewind', to: 'merge', body: c4Body(reentry), per_owner: 'x' }, 400, 'at or before'],
  ];
  for (const [name, step, spawn, args, code, want] of cases) {
    f.as(step, spawn);
    const before = f.handoffDoc();
    a = await f.call('handoff', args);
    assert.equal(a.code, code, `${name}: ${a.body}`);
    assert.ok(a.body.includes(want), `${name}: ${a.body} lacks ${want}`);
    assert.equal(f.handoffDoc(), before, `${name}: the refused hand-off changed handoff.md`);
  }
  assert.equal(stepcall.stepHandoffs(await f.ledger(), 'sync').length, 0);
});

test('TestStepHandoffPerOwnerNamesAMessageOfThisRound: --per-owner names an owner message of this step in its current round', T, async (t) => {
  const f = new Fixture('wi_c4e');
  t.after(() => f.cleanup());
  f.writeExec({
    build: {
      status: capsule.StepInProgress, round: 2, step_started_at: '2026-11-11T09:00:00Z',
      attempts: [
        { cause: 'gate_fail_rewind', archived_at: '2026-11-11T09:00:00Z' },
        { cause: 'infra_failure', failure_cause: 'model_error', candidate: 'pi:old', archived_at: '2026-11-11T09:30:00Z' },
      ],
    },
    review: { status: capsule.StepInProgress, round: 1 },
    verification: { status: capsule.StepInProgress, round: 1 },
  });
  await f.ownerSays('build', '2026-11-11T08:00:00Z', '上一轮的话');
  await f.ownerSays('review', '2026-11-11T09:10:00Z', '退回 build 重做。');
  await capsule.appendAsk(f.capDir, { at: '2026-11-11T09:20:00Z', step: 'build', spawn: 1, kind: capsule.AskKindAsk, text: '要取消吗？' });
  await f.ownerSays('build', '2026-11-11T09:40:00Z', '可以取消。\n  原样照抄这一行。');
  await f.ownerSays('verification', '2026-11-11T09:50:00Z', '这次 FAIL 不算。');
  const cases: Array<{ status: string; step: string; to: string; spawn: number; real: string; other: string; extra: string[]; want: string[] }> = [
    { status: 'cancel', step: 'build', to: '', spawn: 3, real: '2026-11-11T09:40:00Z', other: '2026-11-11T09:10:00Z', extra: ['2026-11-11T08:00:00Z', '2026-11-11T09:20:00Z'],
      want: ['~~~\n可以取消。\n  原样照抄这一行。\n~~~', '## build · 第 2 轮 · 派发 3 · cancel', 'infra_failure/model_error (pi:old)'] },
    { status: 'waive', step: 'verification', to: '', spawn: 4, real: '2026-11-11T09:50:00Z', other: '2026-11-11T09:40:00Z', extra: [],
      want: ['~~~\n这次 FAIL 不算。\n~~~', '## verification · 第 1 轮 · 派发 4 · waive'] },
    { status: 'rewind', step: 'review', to: 'build', spawn: 5, real: '2026-11-11T09:10:00Z', other: '2026-11-11T09:50:00Z', extra: [],
      want: ['~~~\n退回 build 重做。\n~~~', '## review · 第 1 轮 · 派发 5 · rewind → build'] },
  ];
  for (const c of cases) {
    f.as(c.step, c.spawn);
    const args = (at: string) => ({ status: c.status, body: c4Body(), per_owner: at, ...(c.to ? { to: c.to } : {}) });
    const before = f.handoffDoc();
    let a = await f.call('handoff', args(''));
    assert.equal(a.code, 400, a.body);
    assert.match(a.body, /names the owner message it rests on/);
    for (const at of ['2026-11-11T11:11:11Z', c.other, ...c.extra]) {
      a = await f.call('handoff', args(at));
      assert.equal(a.code, 400, `${c.status} --per-owner ${at}: ${a.body}`);
      assert.match(a.body, /names no owner message/);
    }
    assert.equal(f.handoffDoc(), before, `${c.status}: a refused --per-owner wrote the document`);
    a = await f.call('handoff', args(c.real));
    assert.equal(a.code, 200, `${c.status} with the round's real message: ${a.body}`);
    const section = f.handoffDoc().slice(before.length);
    for (const w of c.want) assert.ok(section.includes(w), `${c.status}: the section lacks ${JSON.stringify(w)}:\n${section}`);
    const rec = stepcall.handoffOf(await f.ledger(), c.step, c.spawn);
    assert.equal(rec?.handoff?.status, c.status);
    assert.equal(rec?.handoff?.per_owner, c.real);
  }
  assert.ok(!f.handoffDoc().includes('上一轮的话'), 'an earlier round\'s message was stamped');
});

test('TestStepCallsOfADispatchAreSerialized: of N parallel hand-offs exactly one is accepted; N same-key files record one', T, async (t) => {
  const f = new Fixture('wi_c4i');
  t.after(() => f.cleanup());
  f.as('build', 1);
  f.cell.stepHubAllow = async () => stepcall.HubVerbs;
  const n = 8;
  const parallel = async (verb: string, args: unknown) => (await Promise.all(Array.from({ length: n }, () => f.call(verb, args)))).map((a) => a.code);
  const content = '修复。\n\n## Acceptance\n- 绿\n';
  for (const code of await parallel('hub.file', { key: 'K1', lane: 'develop', goal: 'g', content })) assert.equal(code, 200);
  assert.equal(stepcall.pendingOps(await f.ledger(), 'build', 1).length, 1);
  let ok = 0;
  for (const code of await parallel('handoff', { status: 'done', body: c4Body() })) {
    if (code === 200) ok++;
    else assert.equal(code, 409);
  }
  const accepted = (await f.ledger()).filter((l) => l.kind === stepcall.KindResult && l.verb === stepcall.VerbHandoff && l.outcome === stepcall.OutcomeOK).length;
  const sections = f.handoffDoc().split('由 daemon 盖章').length - 1;
  assert.deepEqual([ok, accepted, sections], [1, 1, 1]);
  for (const code of await parallel('hub.file', { key: 'K2', lane: 'develop', goal: 'late', content })) assert.equal(code, 409);
});

test('TestStepHandoffLedgerIsTheRecord: a step rewriting handoff.md changes nothing the station recorded', T, async (t) => {
  const f = new Fixture('wi_c4f');
  t.after(() => f.cleanup());
  f.as('review', 1);
  let a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
  writeFileSync(stepcall.handoffPath(f.capDir), f.handoffDoc().replaceAll('done', 'fail'));
  assert.equal(stepcall.handoffOf(await f.ledger(), 'review', 1)?.handoff?.status, 'done');
  writeFileSync(stepcall.handoffPath(f.capDir), '');
  a = await f.call('handoff', { status: 'fail', body: c4Body() });
  assert.equal(a.code, 409, a.body);
  assert.match(a.body, /already handed off done/);
});

test('TestStepHubReadsProxyWritesStayPending: reads proxied and scoped, writes only recorded pending, whitelists enforced', T, async (t) => {
  const f = new Fixture('wi_c4g');
  t.after(() => f.cleanup());
  f.as('build', 1);
  f.hub.handler = (c) => {
    if (c.path === '/api/v1/work-items/wi_own') return '{"id":"wi_own","project":"proj","status":"wrapped"}';
    if (c.path === '/api/v1/work-items/wi_other') return '{"id":"wi_other","project":"other"}';
    if (c.path.startsWith('/api/v1/work-items?')) return '{"items":[{"id":"wi_own"}]}';
    return '{}';
  };
  let a = await f.call('hub.get', { wi: 'wi_own' });
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /whitelist: none/);
  f.cell.stepHubAllow = async () => stepcall.HubVerbs;
  f.cell.stepHubAttrs = async () => ['integration', 'note'];
  a = await f.call('hub.get', { wi: 'wi_own' });
  assert.equal(a.code, 200, a.body);
  assert.match(a.body, /"status":"wrapped"/);
  assert.equal((await f.call('hub.get', { wi: 'wi_other' })).code, 404);
  a = await f.call('hub.list', { status: 'wrapped', attrs: ['integration.state=landed', 'integration.batch=p#9'], limit: 5 });
  assert.equal(a.code, 200, a.body);
  assert.match(a.body, /wi_own/);
  const last = f.hub.calls.at(-1)!.path;
  for (const w of ['project=proj', 'status=wrapped', 'attr=integration.state%3Alanded', 'attr=integration.batch%3Ap%239', 'limit=5']) {
    assert.ok(last.includes(w), `list forwarded ${last}, lacking ${w}`);
  }
  assert.equal((await f.call('hub.list', { project: 'other' })).code, 403);
  a = await f.call('hub.list', { attrs: ['integration.state'] });
  assert.equal(a.code, 400);
  assert.ok(a.body.includes('is not \\u003cpath\\u003e=\\u003cvalue\\u003e'), a.body);
  a = await f.call('hub.list', { integration: 'landed' });
  assert.equal(a.code, 400);
  assert.match(a.body, /unknown field/);
  const content = '修复。\n\n## Acceptance\n- 绿\n';
  await f.ownerSays('build', '2026-11-11T10:00:00Z', 'owner cleared');
  const writes: Array<[string, unknown]> = [
    ['hub.file', { key: 'K1', lane: 'develop', goal: 'fix it', content, labels: ['fix'] }],
    ['hub.attrs', { target: 'wi_own', name: 'integration', value: { state: 'landed', fix_tickets: ['key:K1'] }, if: { 'integration.state': 'landed' } }],
    ['hub.attrs', { target: 'key:K1', name: 'note', value: 'owner cleared', per_owner: '2026-11-11T10:00:00Z' }],
    ['hub.wrap-attrs', { name: 'landing', value: { state: 'landed' } }],
    ['hub.batch', { ops: [
      { verb: 'file', key: 'K2', lane: 'develop', goal: 'g2', content },
      { verb: 'file', key: 'K1', lane: 'develop', goal: 'again', content }, // the same ticket
      { verb: 'attrs', target: 'key:K2', name: 'integration', value: { state: 'merged' } },
    ] }],
  ];
  for (const [verb, args] of writes) {
    a = await f.call(verb, args);
    assert.equal(a.code, 200, `${verb}: ${a.body}`);
    assert.match(a.body, /recorded pending/);
  }
  for (const c of f.hub.calls) assert.ok(c.method === 'GET', `a pending write reached aihub: ${c.method} ${c.path}`);
  const ops = stepcall.pendingOps(await f.ledger(), 'build', 1);
  assert.equal(ops.map((op) => op.verb + ':' + (op.key ?? '') + (op.target ?? '')).join(' '), 'file:K1 attrs:wi_own attrs:key:K1 wrap-attrs: file:K2 attrs:key:K2');
  assert.equal(ops[0]!.project, 'proj');
  assert.equal(ops[2]!.owner_message?.words, 'owner cleared');
  assert.equal(ops[1]!.owner_message ?? null, null);
  assert.match(ops[0]!.id ?? '', /\.1$/);
  // refusals record nothing pending
  const n = ops.length;
  const refused: Array<[string, unknown, number]> = [
    ['hub.attrs', { target: 'key:K9', name: 'integration', value: { state: 'merged' } }, 400],
    ['hub.attrs', { target: 'wi_own', name: 'integration', value: { fix_tickets: ['key:K9'] } }, 400],
    ['hub.attrs', { target: 'wi_own', name: 'integration_batch', value: 1 }, 403],
    ['hub.attrs', { target: 'wi_own', name: 'integration', value: 1, if: { 'Integration.State': 'landed' } }, 400],
    ['hub.move', { target: 'wi_own' }, 400],
    ['hub.file', { lane: 'develop', goal: 'no key', content }, 400],
    ['hub.batch', { ops: [{ verb: 'file', key: 'K3', lane: 'develop', goal: 'g', content }, { verb: 'get', target: 'x' }] }, 400],
  ];
  for (const [verb, args, code] of refused) {
    a = await f.call(verb, args);
    assert.equal(a.code, code, `${verb} ${JSON.stringify(args)}: ${a.body}`);
  }
  f.cell.stepHubAllow = async () => [stepcall.HubGet, stepcall.HubBatch, stepcall.HubFile];
  assert.equal((await f.call('hub.attrs', { target: 'wi_own', name: 'integration', value: { state: 'merged' } })).code, 403);
  a = await f.call('hub.batch', { ops: [{ verb: 'attrs', target: 'wi_own', name: 'integration', value: { state: 'merged' } }] });
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /attrs refused/);
  assert.equal(stepcall.pendingOps(await f.ledger(), 'build', 1).length, n);
  // after the dispatch handed off, nothing more is recorded
  a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
  assert.equal((await f.call('hub.file', { key: 'K4', lane: 'develop', goal: 'late', content })).code, 409);
});

test('ask on a lane that takes no run-time questions: refused, naming the two ways on, and nothing recorded', T, async (t) => {
  const f = new Fixture('wi_c4n');
  t.after(() => f.cleanup());
  f.as('review', 4);
  const a = await f.call('ask', { text: '哪个方案？' });
  assert.equal(a.code, 400, a.body);
  assert.match(a.body, /takes no questions at run time/);
  assert.match(a.body, /pf step note/);
  assert.match(a.body, /--status blocked/);
  assert.deepEqual(await capsule.readAsks(f.capDir), []);
});

test('TestStepAskThroughTheCall: the question lands under the dispatch; a second open one is refused', T, async (t) => {
  const f = new Fixture('wi_c4h', { lane: 'owner_asks: true\n' + c4Lane });
  t.after(() => f.cleanup());
  f.as('review', 4);
  const a = await f.call('ask', { text: '  哪个方案？ ' });
  assert.equal(a.code, 200, a.body);
  assert.match(a.body, /"step":"review"/);
  const open = capsule.openAsk(await capsule.readAsks(f.capDir), 'review', 4);
  assert.equal(open?.text, '哪个方案？');
  assert.equal((await f.call('ask', { text: '再问一次' })).code, 409);
});

test('TestStepHubSinkFilesOncePerKey: the sink files a ticket idempotently by its key line', T, async () => {
  const hub = new FakeHub();
  const posts: string[] = [];
  const filed = '[{"id":"wi_fix1","slug":"proj#7","content":"x\\n\\nintegration-ticket-key: K1\\n"}]';
  hub.handler = (c) => {
    if (c.method === 'POST') {
      posts.push(JSON.parse(c.body).content);
      return '{"id":"wi_new","slug":"proj#8"}';
    }
    return '{"items":' + filed + '}';
  };
  const sink = stepHubSink(hub.client);
  const op: stepcall.Op = { verb: stepcall.HubFile, key: 'K1', project: 'proj', lane: 'develop', goal: 'g', content: 'x' };
  assert.equal(await sink.file(null, op, 'collect'), 'proj#7');
  assert.equal(await sink.file(null, { ...op, key: 'K2' }, 'collect'), 'proj#8');
  assert.equal(posts.length, 1);
  assert.match(posts[0]!, /integration-ticket-key: K2/);
});
