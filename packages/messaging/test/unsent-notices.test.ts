// carries: packages/messaging/src/mailbox/index.ts packages/messaging/src/post-office.ts packages/messaging/src/notices.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { stoppedLetterPrefix } from '@polyforge/contract';
import { createMailbox, type LocalAddress, type MailAdmitResult, type Message } from '@polyforge/messaging';
import { createHandBack, createNotices, createPostOffice, type SessionNow } from '@polyforge/messaging/host';
import { FakeAihub } from '../../../test/fixtures/fake-aihub.ts';

const [A, B, STEP, BUTLER, NEXT, FAR] = [1, 2, 3, 4, 5, 9].map(n => `${n}faf1898-ea66-41bb-8a09-6fa48381bdee`) as [string, string, string, string, string, string];
const names: Record<string, string> = { [A]: '登录页改版', [B]: '部署', [NEXT]: '登录页改版（新）' };
const from = (session: string) => ({ kind: 'agent' as const, address: `session:${session}` });

function host(t: TestContext, state = mkdtempSync(join(tmpdir(), 'unsent-')), crash?: (kind: string, id: string) => boolean) {
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const now = { asked: 0, admit: { outcome: 'accepted' } as MailAdmitResult, heir: {} as Record<string, string> };
  const mailbox = createMailbox({ state, projectOf: () => undefined, heir: id => { now.asked++; return now.heir[id] ?? id; }, agent: id => names[id] ? { name: names[id] } : undefined,
    bus: { publish(_topic, kind, data) { if (crash?.(kind, String((data as { id?: string }).id))) throw new Error('crash injected'); }, snapshotOf() {} },
    members: { resolve: (address): ReturnType<NonNullable<NonNullable<Parameters<typeof createMailbox>[0]['members']>['resolve']>> =>
      address === `session:${STEP}` ? { kind: 'step', wi: 'wi_1', session: address } : address === `session:${BUTLER}` ? { kind: 'butler', wi: 'wi_1', target: address } : undefined },
    admitMail: ({ message }) => message.source === 'system' ? { outcome: 'accepted' } : now.admit });
  const office = createPostOffice({ state, mailbox, log() {}, butler: () => `session:${BUTLER}` as LocalAddress,
    agents: () => [{ id: A, projects: ['demo'], name: names[A], harness: 'claude', last_active_at: '2026-12-29T00:00:00Z' }] });
  t.after(() => office.detach('red'));
  const notices = createNotices({ mailbox, session: id => names[id] ? { name: names[id] } : undefined });
  return { state, now, mailbox, office, notices, seen: () => notices.list(true).map(({ id, reason, place }) => [id, reason, place]) };
}
function online(t: TestContext) {
  const hub = new FakeAihub(), one = host(t);
  hub.machines.set('m-one', 'usr_1').set('m-two', 'usr_2');
  hub.projects.set('demo', ['usr_1', 'usr_2']);
  one.office.attach('red', hub.line('m-one'));
  return { hub, ...one };
}

function handBackHost(
  t: TestContext,
  opts: { state?: string; step?: boolean; crash?: (kind: string, id: string) => boolean } = {},
) {
  const state = opts.state ?? mkdtempSync(join(tmpdir(), 'hand-back-'));
  const parent = opts.step ? STEP : A;
  const child = B;
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const answers: { opener: string; text: string }[] = [];
  const childNow: SessionNow = {
    running: false, awaiting: false, background: [], away: false, closed: false, gone: false, stopped: false,
    answers: () => answers,
  };
  const refused = { reason: '这个会话的收件箱收不了。' };
  let parentTakes = false;
  let mailbox: ReturnType<typeof createMailbox>;
  mailbox = createMailbox({
    state,
    bus: {
      publish(_topic, kind, data) {
        if (opts.crash?.(kind, String((data as { id?: string }).id))) throw new Error('crash injected');
      },
      snapshotOf() {},
    },
    projectOf: () => undefined,
    members: opts.step
      ? { resolve: address => address === `session:${STEP}` ? { kind: 'step', wi: 'wi_1', session: address } : undefined }
      : undefined,
    agent: id => id === parent && !opts.step ? { name: '派活的' } : id === child ? { name: '跑腿的', startedBy: parent } : undefined,
    admitMail({ address, message }) {
      if (address === `session:${parent}` && !parentTakes) return { outcome: 'failed', reason: refused.reason };
      const session = address === `session:${parent}` ? parent : address === `session:${child}` ? child : undefined;
      if (session) mailbox.sessionRow(session, { type: 'message_end', message: { role: 'user', requestId: message.id } });
      return { outcome: 'accepted' };
    },
  });
  const handBack = createHandBack({
    log() {},
    mailbox: () => mailbox,
    session: id => id === child ? childNow : undefined,
    letters: () => ({ failed() {}, over() {} }),
    takesOver: () => false,
  });
  const sendTask = (text: string) => mailbox.local({
    kind: opts.step ? 'step' : 'agent',
    address: `session:${parent}`,
  }).send({ to: `agent:${child}@localhost`, text });
  return { state, mailbox, handBack, answers, sendTask, refused, parentTakes: (value: boolean) => { parentTakes = value; } };
}

test('a letter to a session of this host that fails after its writer had the answer is told to the owner', async t => {
  const { now, mailbox, seen } = host(t);
  now.admit = { outcome: 'deferred', reason: 'busy', wait: false };
  const { id, state } = await mailbox.local(from(A)).send({ to: `agent:${B}@localhost`, text: '端口改了吗' });
  assert.equal(state, 'pending');
  now.admit = { outcome: 'failed', reason: '这个会话的 Harness 起不来。' };
  await mailbox.flush(`session:${B}`);
  assert.deepEqual(seen(), [[`unsent:${id}`, '写给「部署」：这个会话的 Harness 起不来。', { session: A, letter: id }]]);
});

test('a refusal the writer read at once, and one of a step\'s or a ticket butler\'s letters, is no notice; a restart adds none', async t => {
  const { state, now, mailbox, seen } = host(t);
  now.admit = { outcome: 'failed', reason: '起不来' };
  assert.equal((await mailbox.local(from(A)).send({ to: `agent:${B}@localhost`, text: '在吗' })).state, 'failed');
  now.admit = { outcome: 'deferred', reason: 'busy', wait: false };
  await mailbox.local({ kind: 'step', address: `session:${STEP}` }).send({ to: `agent:${B}@localhost`, text: '步骤的' });
  await mailbox.local({ kind: 'butler', address: `session:${BUTLER}` }).send({ to: `agent:${B}@localhost`, text: '管家的' });
  now.admit = { outcome: 'failed', reason: '起不来' };
  await mailbox.flush(`session:${B}`);
  assert.deepEqual(seen(), []);
  const again = host(t, state);
  await again.mailbox.recover();
  assert.deepEqual(again.seen(), []);
});

test('a stop after the first of the two notices, the owner\'s and the writer\'s, leaves both after the next start, each once', async t => {
  let crashing = true;
  const first = host(t, undefined, (_kind, id) => crashing && /^(?:unsent|failure):/.test(id));
  first.now.admit = { outcome: 'deferred', reason: 'busy', wait: false };
  const { id } = await first.mailbox.local(from(A)).send({ to: `agent:${B}@localhost`, text: '端口改了吗' });
  first.now.admit = { outcome: 'failed', reason: '起不来' };
  await assert.rejects(first.mailbox.flush(`session:${B}`), /crash injected/);
  crashing = false;
  const second = host(t, first.state);
  await second.mailbox.recover();
  await second.mailbox.recover();
  assert.deepEqual(second.seen().map(([id]) => id), [`unsent:${id}`]);
  assert.deepEqual((await second.mailbox.local(from(A)).inbox()).map((row: Message) => row.id), [`failure:${id}`]);
});

test('a step that writes to its ticket\'s butler through the ticket\'s own mailbox makes no notice for the owner either', async t => {
  const { now, mailbox, seen } = host(t), scope = { hub: 'red', project: 'demo' };
  now.admit = { outcome: 'deferred', reason: 'busy', wait: false };
  const { id } = await mailbox.for({ kind: 'step', session: STEP }, scope).send(`session:${STEP}`, 'butler:red/demo', { text: '步骤的', ref: { wi: 'wi_1' } });
  assert.equal(mailbox.letter(id)!.source, 'step');
  now.admit = { outcome: 'failed', reason: '起不来' };
  await mailbox.flush(mailbox.letter(id)!.to);
  assert.deepEqual([mailbox.letter(id)!.status, seen()], ['failed', []]);
});

test('a writer another session has taken over from is not told again, nor is the owner told what the writer read', async t => {
  const { state, now, mailbox } = host(t);
  now.admit = { outcome: 'failed', reason: '起不来' };
  await mailbox.local(from(A)).send({ to: `agent:${B}@localhost`, text: '在吗' });
  mailbox.tell(`session:${A}`, { id: 'undelivered:msg_1', from: 'user:usr_2@aihub', text: '7 天没有送到' });
  mailbox.sessionRow(A, { type: 'message_end', message: { role: 'user', requestId: 'undelivered:msg_1' } });
  const again = host(t, state);
  again.now.heir[A] = NEXT;
  await again.mailbox.recover();
  again.mailbox.tell(`session:${A}`, { id: 'undelivered:msg_1', from: 'user:usr_2@aihub', text: '7 天没有送到' });
  assert.deepEqual([again.seen(), again.mailbox.lettersIn(`session:${NEXT}`)], [[], []]);
});

test('a letter that failed while another session had taken over tells nobody again once that is undone, and its notice leads to the session that wrote it', async t => {
  const { state, now, mailbox } = host(t);
  now.admit = { outcome: 'deferred', reason: 'busy', wait: false };
  const { id } = await mailbox.local(from(A)).send({ to: `agent:${B}@localhost`, text: '在吗' });
  now.heir[A] = NEXT;
  now.admit = { outcome: 'failed', reason: '起不来' };
  await mailbox.flush(`session:${B}`);
  const again = host(t, state);
  await again.mailbox.recover();
  assert.deepEqual([again.seen(), again.mailbox.lettersIn(`session:${A}`)], [[[`unsent:${id}`, '写给「部署」：起不来', { session: A, letter: id }]], []]);
});

test('a start looks each failed letter up once, not through every letter there is', async t => {
  const { state, now, mailbox } = host(t), letters = 150;
  now.admit = { outcome: 'failed', reason: '起不来' };
  for (let n = 0; n < letters; n++) await mailbox.local(from(A)).send({ to: `agent:${B}@localhost`, text: `第 ${n} 封` });
  const again = host(t, state);
  await again.mailbox.recover();
  assert.ok(again.now.asked < letters * 10, `${again.now.asked} look-ups`);
});

test('a letter AIHub refuses later, and one it gives up after seven days, are told to the owner once', async t => {
  const { hub, office, seen, notices } = online(t);
  await office.sync('red');
  hub.offline = true;
  const refused = await office.send(from(A), { to: 'user:usr_9@aihub', text: '后来才知道' });
  hub.offline = false;
  await office.sync('red');
  assert.deepEqual(seen().map(([id, , place]) => [id, place]), [[`unsent:${refused.id}`, { session: A, letter: refused.id }]]);
  await assert.rejects(office.send(from(A), { to: `agent:${FAR}@aihub`, text: '没有这个人' }));
  assert.equal(seen().length, 1, 'the refusal was its own answer');
  const kept = await office.send(from(A), { to: 'user:usr_2@aihub', text: '一直没人收' });
  hub.letters.at(-1)!.undelivered = '2027-01-01T00:00:00Z';
  const back = hub.inbox('m-one'), written = hub.letters.at(-1)!.created_at;
  await office.receive('red', back);
  await office.receive('red', back);
  assert.deepEqual(seen().filter(([id]) => id === `unsent:${kept.id}`), [[`unsent:${kept.id}`, '「一直没人收」：7 天没有送到，不再送了。', { session: A, letter: kept.id }]]);
  const { letter } = notices.list(true).find(({ id }) => id === `unsent:${kept.id}`)!;
  assert.deepEqual([letter!.to, Math.abs(Date.parse(letter!.at) - Date.parse(written)) < 5_000], ['user:usr_2@aihub', true]);
});

test('a hand-back conclusion the starter cannot take leaves one owner notice with its letter and reason', async t => {
  const { mailbox, handBack, answers, sendTask, refused } = handBackHost(t);
  const task = await sendTask('改端口');
  answers.push({ opener: task.id, text: '端口改好了。' });
  await handBack.attempt(B);
  const rows = mailbox.notices(''), failed = mailbox.letter(`result:${task.id}`)!;
  assert.deepEqual(rows.map(({ id }) => id), [`unsent:result:${task.id}`]);
  const [notice] = rows;
  assert.deepEqual([notice!.from, notice!.to, notice!.text, notice!.toName, notice!.reason, notice!.sent],
    [`session:${B}`, 'user:owner@localhost', '端口改好了。', '派活的', refused.reason, { at: failed.at, to: `session:${A}` }]);
  await handBack.attempt(B);
  assert.equal(mailbox.notices('').length, 1);
});

test('a hand-back conclusion with no model left leaves one owner notice with its letter and reason', async t => {
  const { mailbox, handBack, sendTask, refused } = handBackHost(t);
  const task = await sendTask('改端口');
  await handBack.noModelLeft(B, '没有可用的模型了。');
  const rows = mailbox.notices('');
  assert.deepEqual(rows.map(({ id, text, reason }) => [id, text, reason]),
    [[`unsent:result:${task.id}`, '没有可用的模型了。', refused.reason]]);
});

test('a hand-back conclusion the starter takes leaves no owner notice', async t => {
  const { mailbox, handBack, answers, sendTask, parentTakes } = handBackHost(t);
  parentTakes(true);
  const task = await sendTask('改端口');
  answers.push({ opener: task.id, text: '端口改好了。' });
  await handBack.attempt(B);
  assert.deepEqual([mailbox.notices(''), (await mailbox.local(from(A)).status(`result:${task.id}`)).state], [[], 'delivered']);
});

test('a hand-back conclusion that fails before a crash still leaves both notices after restart', async t => {
  let crashed = false;
  const first = handBackHost(t, {
    crash(kind, id) {
      if (kind === 'msg.received' && id.startsWith('failure:')) {
        crashed = true;
        return true;
      }
      return false;
    },
  });
  const task = await first.sendTask('改端口');
  first.answers.push({ opener: task.id, text: '端口改好了。' });
  await first.handBack.attempt(B);
  assert.equal(crashed, true);

  const again = handBackHost(t, { state: first.state });
  await again.mailbox.recover();
  await again.handBack.attempt(B);
  const rows = again.mailbox.notices('');
  const failed = again.mailbox.letter(`result:${task.id}`)!;
  assert.deepEqual(rows.map(({ id }) => id), [`unsent:result:${task.id}`]);
  const [notice] = rows;
  assert.deepEqual(
    [notice!.from, notice!.to, notice!.text, notice!.toName, notice!.reason, notice!.sent],
    [`session:${B}`, 'user:owner@localhost', '端口改好了。', '派活的', again.refused.reason, { at: failed.at, to: `session:${A}` }],
  );
  assert.deepEqual(
    (await again.mailbox.local(from(B)).inbox()).filter(row => row.notice).map(row => row.id),
    [`failure:result:${task.id}`],
  );
});

test('a hand-back undelivered notice whose step starter refuses delivery leaves one owner notice', async t => {
  const { mailbox, handBack, sendTask, refused } = handBackHost(t, { step: true });
  const task = await sendTask('跑检查');
  const letter = mailbox.letter(task.id)!;
  await handBack.undelivered(B, letter, '起不来');
  const rows = mailbox.notices('');
  assert.deepEqual(rows.map(({ id }) => id), [`unsent:result:${task.id}`]);
  const [notice] = rows;
  assert.equal(notice!.reason, refused.reason);
  assert.ok(notice!.text.includes('起不来'));
});

test('a hand-back settle conclusion on ends whose step starter refuses delivery leaves one owner notice', async t => {
  const { mailbox, handBack, answers, sendTask, refused } = handBackHost(t, { step: true });
  const task = await sendTask('跑检查');
  answers.push({ opener: task.id, text: '步骤做了一半。' });
  await handBack.ends(B, async () => {}, '换了模型');
  const rows = mailbox.notices('');
  assert.deepEqual(rows.map(({ id }) => id), [`unsent:result:${task.id}`]);
  const [notice] = rows;
  assert.equal(notice!.reason, refused.reason);
  assert.ok(notice!.text.includes('换了模型'));
  assert.ok(notice!.text.includes('步骤做了一半。'));
});

test('the host\'s own word that a session stopped without an answer is no letter anyone waits for', async t => {
  const { hub, mailbox, office, seen } = online(t);
  await office.sync('red');
  mailbox.accept({ id: 'msg_far', from: `agent:${FAR}@aihub`, to: `session:${A}`, text: '在吗', at: new Date().toISOString(), source: 'agent', aihub: 'red', conversation: 'conv_1' });
  office.stopped(mailbox.letter('msg_far')!, A, '它做完了这一轮，没有写回信。');
  await t.waitFor(() => assert.equal(hub.posts.at(-1)?.id, `${stoppedLetterPrefix}far`));
  await office.sync('red');
  assert.deepEqual(seen(), []);
});
