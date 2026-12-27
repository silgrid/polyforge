// pending (no AIHub write), outside the whitelist refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import * as stepcall from '../../src/step/ops.ts';
import { stepHubSink } from '../../src/step/index.ts';
import { FakeHub, Fixture, T } from './fixtures.ts';

test('TestStepCallOutsideAStepIsRefusedAndUnrecorded: no step token, DAEMON-403, nothing recorded', T, async (t) => {
  const f = new Fixture('wi_c4a');
  t.after(() => f.cleanup());
  const a = await f.call('handoff', { status: 'done', body: 'complete' }, null);
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /"code":"DAEMON-403".*\/step\/call: serves step agents only/);
  assert.equal((await f.ledger()).length, 0);
  assert.equal(existsSync(join(f.capDir, 'handoff.md')), false);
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
  assert.equal(lines[0]!.kind, 'call');
  assert.equal(lines[0]!.verb, 'recall');
  assert.equal(lines[0]!.step, 'build');
  assert.equal(Number(lines[0]!.round), 1);
  assert.match(lines[0]!.args ?? '', /sqlite busy/);
  const r = lines[1]!;
  assert.equal(r.kind, 'result');
  assert.equal(r.call, lines[0]!.seq);
  assert.equal(r.outcome, 'failed');
  assert.ok(r.error);
  // a refused call is recorded too (refused)
  a = await f.call('no-such-verb', {});
  assert.equal(a.code, 400);
  lines = await f.ledger();
  assert.equal(lines.length, 4);
  assert.equal(lines[2]!.verb, 'no-such-verb');
  assert.equal(lines[3]!.outcome, 'refused');
  assert.equal(lines[3]!.code, 'DAEMON-400');
  // the ledger cannot be written: nothing runs (the hub is not called)
  renameSync(join(f.capDir, 'step-calls.jsonl'), join(f.capDir, 'step-calls.jsonl') + '.bak');
  mkdirSync(join(f.capDir, 'step-calls.jsonl'));
  const before = f.hub.calls.length;
  a = await f.call('recall', { q: 'x' });
  assert.equal(a.code, 500, a.body);
  assert.match(a.body, /was not run/);
  assert.equal(f.hub.calls.length, before, 'an unrecorded call reached aihub');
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
  const denied = new Fixture('denied');
  denied.verbs = [];
  t.after(() => denied.cleanup());
  let a = await denied.call('hub.get', { wi: 'wi_own' });
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /whitelist: none/);
  f.attrs = ['integration', 'note'];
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
  await f.ownerSays('build', '2099-11-11T10:00:00Z', 'owner cleared');
  const writes: Array<[string, unknown]> = [
    ['hub.file', { key: 'K1', lane: 'develop', goal: 'fix it', content, labels: ['fix'] }],
    ['hub.attrs', { target: 'wi_own', name: 'integration', value: { state: 'landed', fix_tickets: ['key:K1'] }, if: { 'integration.state': 'landed' } }],
    ['hub.attrs', { target: 'key:K1', name: 'note', value: 'owner cleared', per_owner: '2099-11-11T10:00:00Z' }],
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
  const ops = f.pending();
  assert.equal(ops.map((op) => op.verb + ':' + (op.key ?? '') + (op.target ?? '')).join(' '), 'file:K1 attrs:wi_own attrs:key:K1 file:K2 attrs:key:K2');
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
  const limited = new Fixture('limited');
  t.after(() => limited.cleanup());
  limited.verbs = ['get','batch','file'];
  assert.equal((await limited.call('hub.attrs', { target: 'wi_own', name: 'integration', value: { state: 'merged' } })).code, 403);
  a = await limited.call('hub.batch', { ops: [{ verb: 'attrs', target: 'wi_own', name: 'integration', value: { state: 'merged' } }] });
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /attrs refused/);
  assert.equal(f.pending().length, n);
  // after the dispatch handed off, nothing more is recorded
  a = await f.call('handoff', { status: 'fail', body: 'complete' });
  assert.equal(a.code, 200, a.body);
  assert.equal((await f.call('hub.file', { key: 'K4', lane: 'develop', goal: 'late', content })).code, 403);
});

test('ask is no pf step verb: refused, and nothing recorded', T, async (t) => {
  const f = new Fixture('wi_c4n');
  t.after(() => f.cleanup());
  f.as('review', 4);
  const a = await f.call('ask', { text: '哪个方案？' });
  assert.equal(a.code, 400, a.body);
  assert.match(a.body, /no pf step verb \\"ask\\" \(the verbs: handoff, recall,/);
  assert.equal(f.hub.calls.length, 0);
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

test('a woken member before its turn may run commands, notes and reads but cannot hand off or write', T, async (t) => {
  const f = new Fixture('wi_wake');
  t.after(() => f.cleanup());
  f.ready = f.start();
  await f.ready;
  await f.guard.setWoken(f.wi, 'wrap', { session: 'w0' });
  assert.deepEqual(f.guard.view('w0'), { wi: f.wi, step: 'wrap', round: 0, session: 'w0' });
  const handoff = await f.call('handoff', { status: 'done', body: 'not yet' }, 'w0');
  assert.match(handoff.body, /还没轮到 wrap/);
  for (const [verb, args] of [
    ['hub.file', { key: 'K1', lane: 'fixture', goal: 'g', content: 'x' }],
    ['hub.attrs', { target: 'x', name: 'result', value: true }],
    ['hub.batch', { ops: [{ verb: 'file', key: 'K2', lane: 'fixture', goal: 'g', content: 'x' }] }],
  ] as const) {
    const a = await f.call(verb, args, 'w0');
    assert.equal(a.code, 403, `${verb}: ${a.body}`);
    assert.match(a.body, /还没轮到 wrap/);
  }
  assert.equal(f.pending().length, 0);
  let deployed = 0;
  (f.cell as unknown as { envDeploy?: unknown }).envDeploy = async () => { deployed++; return {}; };
  const env = await f.call('env.deploy', { env: 'dev' }, 'w0');
  assert.equal(env.code, 403, env.body);
  assert.match(env.body, /还没轮到 wrap/);
  assert.equal(deployed, 0);
  const follow = await f.call('followup.add', { title: 'later' }, 'w0');
  assert.equal(follow.code, 403, follow.body);
  assert.match(follow.body, /还没轮到 wrap/);
  f.hub.client.setMachineIdentity('m1', generateKeyPairSync('ed25519').privateKey);
  f.hub.handler = c => c.path.endsWith('/notes') ? '{"id":"win_1"}' : '{"id":"wi_wake","project":"proj"}';
  assert.equal((await f.call('hub.get', { wi: f.wi }, 'w0')).code, 200);
  assert.equal((await f.call('note.add', { kind: 'decision', title: 't' }, 'w0')).code, 200);
  const woken = { kind: 'step' as const, session: 'w0', wi: f.wi };
  const lease = await f.tools.call(woken, '/step/run', { phase: 'begin', argv: ['true'], label: 'probe' });
  const row = await f.tools.call(woken, '/step/run', { phase: 'end', id: lease.id, exit: 0 }) as { round: number; step: string; session: string };
  assert.equal(row.round, 0);
  assert.equal(row.step, 'wrap');
  assert.equal(row.session, 'w0');
});

test('a woken member remember is refused like other writes and records no memory', T, async (t) => {
  const f = new Fixture('wi_wake_mem');
  t.after(() => f.cleanup());
  f.ready = f.start();
  await f.ready;
  await f.guard.setWoken(f.wi, 'wrap', { session: 'w0', model: 'claude:opus' });
  f.hub.client.setMachineIdentity('m1', generateKeyPairSync('ed25519').privateKey);
  f.hub.handler = c => c.path.endsWith('/notes') ? '{"id":"win_1"}' : '{"ok":true}';
  const before = f.hub.calls.length;
  const a = await f.call('remember', {
    Type: 'experience.wrap', Title: 'a title', Content: 'some content that is long enough to be stored here', Tags: ['x'],
  }, 'w0');
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /还没轮到 wrap，当前是 build；先用 pf msg send 说/);
  assert.equal(f.hub.calls.length, before);
  assert.equal(f.pending().length, 0);
  const n = await f.call('note.add', { kind: 'decision', title: 't' }, 'w0');
  assert.equal(n.code, 200, n.body);
  const line = (await f.ledger()).find(l => l.kind === 'call' && l.verb === 'note.add')!;
  assert.equal(line.round, 0);
  assert.equal(line.step, 'wrap');
  assert.equal(f.guard.members(f.wi).woken.wrap?.model, 'claude:opus');
});

test('the owner pauses while a deploy runs and the deploy still ends', { timeout: 20_000 }, async t => {
  const f = new Fixture('wi_deploy');
  t.after(() => f.cleanup());
  const began = Promise.withResolvers<void>(), deployed = Promise.withResolvers<void>();
  Object.assign(f.cell, { async envDeploy({ env }: { env: string }) {
    began.resolve();
    await deployed.promise;
    return { env, kind: 'personal', repo: 'r', commit: 'c', result: 'ok', exit: 0 };
  } });
  const deploy = f.call('env.deploy', { env: 'dev' });
  await began.promise;
  const paused = await Promise.race([f.tools.pause(f.wi).then(run => run.status), sleep(2000, 'blocked')]);
  deployed.resolve();
  assert.equal(paused, 'needs_owner');
  const answer = await deploy;
  assert.equal(answer.code, 200, answer.body);
  assert.deepEqual(JSON.parse(answer.body), { env: 'dev', kind: 'personal', repo: 'r', commit: 'c', result: 'ok', exit: 0 });
  const [call, result, ...more] = f.ledger();
  assert.deepEqual([call!.kind, call!.verb, call!.step, call!.round, more], ['call', 'env.deploy', 'build', 1, []]);
  assert.deepEqual([result!.kind, result!.call, result!.verb, result!.step, result!.round, result!.outcome], ['result', call!.seq, 'env.deploy', 'build', 1, 'ok']);
  // The step it ran for is over, so no further call of it is served.
  assert.equal((await f.call('env.deploy', { env: 'dev' })).code, 403);
  assert.equal(f.ledger().length, 2);
});
