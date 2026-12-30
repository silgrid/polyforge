// carries: packages/messaging/src/liaison-overviews.ts
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMailbox, type Message } from '@polyforge/messaging';
import { createOverviews } from '@polyforge/messaging/host';

const LIAISON = '1faf1898-ea66-41bb-8a09-6fa48381bdee';
type Answer = { opener: string; text: string; aside?: true };

function host(t: TestContext, given?: string) {
  const state = given ?? mkdtempSync(join(tmpdir(), 'overviews-'));
  if (!given) t.after(() => rmSync(state, { recursive: true, force: true }));
  const now = { bound: ['one', 'two', 'three'], blue: [] as string[], ahead: 0, unread: false, started: Boolean(given) };
  const session = { running: false, opener: undefined as string | undefined, said: [] as Answer[] };
  const got: Message[] = [];
  const mailbox = createMailbox({ state, projectOf: () => undefined, bus: { publish() {}, snapshotOf() {} }, agent: () => ({ name: '联络员' }),
    admitMail({ message }) {
      got.push(message);
      Object.assign(session, { running: true, opener: message.id });
      mailbox.sessionRow(LIAISON, { type: 'message_end', message: { role: 'user', requestId: message.id } });
      return { outcome: 'accepted' };
    } });
  const overviews = createOverviews({ state, mailbox, log() {}, now: () => Date.now() + now.ahead,
    bound: async () => {
      if (now.unread) throw new Error('设置读不出来');
      return ['red', 'blue'].flatMap(hub => now[hub === 'red' ? 'bound' : 'blue'].map(project => ({ hub, project, workspace: `/w/${project}` })));
    },
    session: () => now.started ? { id: LIAISON, running: session.running, opener: session.opener, answers: () => session.said } : undefined,
    async open() { now.started = true; return LIAISON; } });
  const dir = join(state, 'liaison');
  async function settle(event: object = {}) {
    session.running = false;
    await overviews.row(LIAISON, { type: 'agent_settled', ...event });
  }
  async function tend() {
    await overviews.tend('red');
    await mailbox.flush(`session:${LIAISON}`);
  }
  return { state, now, session, got, mailbox, overviews, settle, tend,
    async answer(text: string) { session.said.push({ opener: session.opener!, text }); await settle(); },
    asked: () => got.map(({ text }) => /项目 (\S+?)（/u.exec(text)![1]),
    files: () => existsSync(dir) ? readdirSync(dir).sort() : [],
    read: (project: string) => readFileSync(overviews.path('red', project)!, 'utf8') };
}

test('each bound project is asked about once, one after the other, and what is said of it is kept in its own file', async t => {
  const { state, overviews, tend, asked, answer, files, read, got } = host(t);
  for (const project of ['one', 'two', 'three']) {
    await tend();
    await tend();
    assert.equal(asked().at(-1), project);
    await answer(`${project} 的概览`);
  }
  await tend();
  assert.deepEqual([asked(), files(), read('two')], [['one', 'two', 'three'], ['red__one.md', 'red__three.md', 'red__two.md'], 'two 的概览\n']);
  assert.match(got[0]!.text, /AIHub red[\s\S]*\/w\/one/);
  assert.equal(overviews.path('red', 'four'), undefined);
  const again = host(t, state);
  await again.tend();
  assert.deepEqual(again.asked(), []);
});

test('only the answer the letter opened is kept: not that of a letter between, nor of the turn that follows, nor one another word came into', async t => {
  const { tend, session, settle, answer, files, read } = host(t);
  await tend();
  const learn = session.opener!;
  session.said.push({ opener: learn, text: '先看看 README' }, { opener: learn, text: 'one 的概览' });
  await settle();
  Object.assign(session, { running: true, opener: 'came:red:msg_1' });
  await answer('转给了「分享权限」');
  Object.assign(session, { running: true, opener: 'own' });
  await answer('后台任务也停了');
  assert.deepEqual([files(), read('one')], [['red__one.md'], 'one 的概览\n']);
  await tend();
  session.said.push({ opener: session.opener!, text: 'two 看到一半' }, { opener: session.opener!, text: '你问的是别的', aside: true });
  await settle();
  assert.deepEqual(files(), ['red__one.md']);
});

test('a turn that failed or was stopped is kept nowhere and is asked again an hour later under a new id, while the next one is asked about; a restart asks no sooner', async t => {
  const { state, overviews, tend, session, settle, asked, files, got, now } = host(t);
  now.bound = ['one', 'two'];
  await tend();
  session.said.push({ opener: session.opener!, text: '写到一半' });
  await overviews.row(LIAISON, { type: 'prompt_error', errorMessage: '额度用完' });
  await settle();
  await tend();
  assert.deepEqual([files(), asked()], [[], ['one', 'two']]);
  session.said.push({ opener: session.opener!, text: '也是一半' });
  await settle({ aborted: true });
  const again = host(t, state);
  again.now.bound = ['one'];
  await again.tend();
  assert.deepEqual([files(), again.asked()], [[], []]);
  again.now.ahead = 61 * 60_000;
  await again.tend();
  await again.answer('one 的概览');
  assert.deepEqual([again.asked(), again.got[0]!.id === got[0]!.id, files()], [['one'], false, ['red__one.md']]);
});

test('it waits while the liaison is at work', async t => {
  const { tend, session, now, asked } = host(t);
  now.started = true;
  session.running = true;
  await tend();
  assert.deepEqual(asked(), []);
  session.running = false;
  await tend();
  assert.deepEqual(asked(), ['one']);
});

test('a project that is unbound loses its file, also when its answer comes after; settings that do not read take nothing away', async t => {
  const { tend, now, answer, files } = host(t);
  await tend();
  await answer('one 的概览');
  await tend();
  now.unread = true;
  await assert.rejects(tend());
  assert.deepEqual(files(), ['red__one.md']);
  now.unread = false;
  now.bound = ['three'];
  await answer('two 的概览');
  assert.deepEqual(files(), ['red__one.md']);
  await tend();
  assert.deepEqual(files(), []);
});

test('two AIHubs looked at at once have one project asked about', async t => {
  const { overviews, mailbox, now, asked } = host(t);
  Object.assign(now, { bound: ['one'], blue: ['four'] });
  await Promise.all([overviews.tend('red'), overviews.tend('blue')]);
  await mailbox.flush(`session:${LIAISON}`);
  assert.deepEqual(asked(), ['one']);
});
