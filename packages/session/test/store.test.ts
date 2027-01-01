// carries: packages/session/src/store.ts packages/session/src/host*.ts packages/contract/src/message-marks.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { letterText, namedBy, turnTextLimit } from '@polyforge/contract';
import { allowAll, presets } from '../src/access/index.ts';
import { SessionHost } from '../src/host.ts';
import { SessionStore, validButlerKey } from '../src/store.ts';
import { workflowAccess } from '../src/workflow.ts';

async function stateDir(t: TestContext) {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'pf-store-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  return state;
}

function start(t: TestContext, state: string) {
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  try { return { store: new SessionStore(state), reports: stderr.mock.calls.map(call => String(call.arguments[0])) }; }
  finally { stderr.mock.restore(); }
}

test('a session whose meta.json does not read is skipped and reported, its files left as they are', async t => {
  const state = await stateDir(t);
  const kept = new SessionStore(state).create('pi', '/work');
  const sessions = join(state, 'sessions');
  const unparsable = '00000000-0000-4000-8000-000000000001';
  const absent = '00000000-0000-4000-8000-000000000002';
  await mkdir(join(sessions, unparsable));
  await writeFile(join(sessions, unparsable, 'meta.json'), '{"id":');
  await writeFile(join(sessions, unparsable, 'history.jsonl'), '{"id":"row"}\n');
  await mkdir(join(sessions, absent));

  const { store, reports } = start(t, state);
  assert.deepEqual([...store.sessions.keys()], [kept.id]);
  assert.equal(reports.length, 1);
  assert.match(reports[0], new RegExp(`${unparsable}.*${absent}|${absent}.*${unparsable}`));
  assert.equal(await readFile(join(sessions, unparsable, 'meta.json'), 'utf8'), '{"id":');
  assert.equal(await readFile(join(sessions, unparsable, 'history.jsonl'), 'utf8'), '{"id":"row"}\n');
  assert.deepEqual(await readdir(join(sessions, absent)), []);
});

test('a reply keeps its thinking summary in the history, up to 64 KB, and a reply of thinking alone is kept too', async t => {
  const store = new SessionStore(await stateDir(t));
  const { id } = store.create('claude', '/work');
  store.append(id, { role: 'assistant', content: [{ type: 'thinking', thinking: '先看清单。', durationMs: 2400, signature: 'c2ln' },
    { type: 'text', text: '先读清单。' }] });
  store.append(id, { role: 'assistant', content: [{ type: 'thinking', thinking: '要读 checklist.md。', thinkingSignature: 'x' }] });
  store.append(id, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'c2ln' }] });
  store.append(id, { role: 'user', content: [{ type: 'thinking', thinking: '不算' }, { type: 'text', text: '好' }] });
  const long = `${'想'.repeat(30_000)}`;
  store.append(id, { role: 'assistant', content: [{ type: 'thinking', thinking: long }, { type: 'text', text: '完' }] });
  const { messages } = store.history(id, 50);
  assert.deepEqual(messages.slice(0, 3).map(row => (row as { content: unknown }).content), [
    [{ type: 'thinking', thinking: '先看清单。', durationMs: 2400 }, { type: 'text', text: '先读清单。' }],
    [{ type: 'thinking', thinking: '要读 checklist.md。' }],
    [{ type: 'text', text: '好' }],
  ]);
  const cut = ((messages[3] as { content: { thinking?: string }[] }).content[0].thinking)!;
  assert.ok(Buffer.byteLength(cut) <= 64 * 1024 + 64);
  assert.ok(cut.startsWith('想'.repeat(21_845)));
  assert.ok(cut.endsWith('…（思考已截断）'));
  assert.ok(!cut.includes('\uFFFD'));
});

test('a fork matches its history by what the replies say, whether the harness keeps thinking apart or with the text', async t => {
  const store = new SessionStore(await stateDir(t));
  const { id } = store.create('claude', '/work');
  const say = (role: 'user' | 'assistant', text: string) => ({ role, content: [{ type: 'text' as const, text }] });
  store.append(id, say('user', '第一问'));
  store.append(id, { role: 'assistant', content: [{ type: 'thinking', thinking: '想想' }, { type: 'text', text: '第一答' }] });
  store.append(id, { role: 'assistant', content: [{ type: 'thinking', thinking: '再读个文件' }] });
  store.append(id, say('user', '第二问'));
  const anchor = (message: { content: unknown[] }) => JSON.stringify(message.content).includes('第二问');
  const kept = (rows: object[]) => rows.map(row => JSON.stringify(row));
  const claudeLike = store.forkHistory(id, [say('user', '第一问'), say('assistant', '第一答')], anchor);
  const piLike = store.forkHistory(id, [say('user', '第一问'),
    { role: 'assistant', content: [{ type: 'thinking', thinking: '想想' }, { type: 'text', text: '第一答' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '再读个文件' }] }], anchor);
  for (const rows of [claudeLike, piLike]) {
    assert.equal(rows.length, 3);
    assert.match(kept(rows)[2], /再读个文件/);
  }
});

test('a session a newer version saved with a value this one does not know stays intact while the others are created and removed', async t => {
  const state = await stateDir(t);
  const first = new SessionStore(state);
  const other = first.create('claude', '/work');
  const removed = first.create('pi', '/work');
  const newer = first.create('claude', '/work', { access: presets.ask });
  const meta = join(state, 'sessions', newer.id, 'meta.json');
  const written = JSON.stringify({ ...newer, kind: 'future' });
  await writeFile(meta, written);
  await mkdir(join(state, 'sessions', '.removed-abc123'));

  const { store, reports } = start(t, state);
  assert.deepEqual([...store.sessions.keys()].sort(), [other.id, removed.id].sort());
  assert.equal(reports.length, 1);
  assert.match(reports[0], new RegExp(newer.id));
  const created = store.create('pi', '/work');
  store.remove(removed.id);
  assert.deepEqual((await readdir(join(state, 'sessions'))).sort(), [other.id, created.id, newer.id].sort());
  assert.equal(await readFile(meta, 'utf8'), written);

  assert.deepEqual([...start(t, state).store.sessions.keys()].sort(), [other.id, created.id].sort());
  assert.equal(await readFile(meta, 'utf8'), written);
});


const meta = async (state: string, id: string) => JSON.parse(await readFile(join(state, 'sessions', id, 'meta.json'), 'utf8'));

test('meta.json keeps the point alone; 全部放行 is no point', async t => {
  const state = await stateDir(t);
  const store = new SessionStore(state);
  for (const harness of ['pi', 'claude'] as const) {
    for (const access of [allowAll, presets.ask, presets.guard]) {
      const session = store.create(harness, '/work', { access });
      const written = await meta(state, session.id);
      const kept = access === allowAll ? undefined : access;
      assert.deepEqual([written.access, session.access], [kept, kept], `${harness} ${JSON.stringify(access)}`);
      assert.deepEqual(Object.keys(written).filter(key => !['id', 'harness', 'cwd', 'createdAt', 'inFlight'].includes(key)), ['public', ...(kept ? ['access'] : [])]);
    }
  }
  const session = store.create('claude', '/work', { access: presets.guard });
  store.update(session, { access: allowAll });
  assert.equal((await meta(state, session.id)).access, undefined);
  assert.equal(session.access, undefined);
});

test('a stored point this version cannot read — a removed key or value, a newer one — reads as 按需确认 and keeps the session', async t => {
  const state = await stateDir(t);
  const store = new SessionStore(state);
  const stored: Record<string, unknown>[] = [
    { autonomy: 'full', files: 'workspace', network: 'off', confirm: [], deny: [], enforce: 'hard' },
    { autonomy: 'full', files: 'read-only', network: 'off', confirm: [], deny: [], enforce: 'hard' },
    { ...presets.guard, enforce: 'soft' },
    { ...presets.guard, autonomy: 'auto' },
  ];
  const files: [string, string][] = [];
  for (const access of stored) {
    const session = store.create('claude', '/work', { access: presets.guard });
    const file = join(state, 'sessions', session.id, 'meta.json');
    const written = JSON.stringify({ ...await meta(state, session.id), access });
    await writeFile(file, written);
    files.push([session.id, written]);
  }
  const { store: again, reports } = start(t, state);
  assert.deepEqual(reports, []);
  for (const [id, written] of files) {
    assert.deepEqual(again.sessions.get(id)?.access, presets.ask, written);
    assert.equal(await readFile(join(state, 'sessions', id, 'meta.json'), 'utf8'), written);
  }
  again.update(again.sessions.get(files[0][0])!, { title: 'x' });
  assert.deepEqual((await meta(state, files[0][0])).access, presets.ask);
});

test('a butler session keeps its ticket and generation; a butler key that does not read, or names no ticket, leaves the session out', { timeout: 5_000 }, async t => {
  const state = await stateDir(t);
  const made = new SessionStore(state).create('claude', '/work', undefined, { kind: 'butler', butler: { cell: 'default', project: 'alpha', wi: 'wi_a', generation: 2 } });
  const bad = new SessionStore(state).create('pi', '/work', undefined, { kind: 'butler', butler: { cell: 'default', project: 'beta', wi: 'wi_b', generation: 1 } });
  const metaFile = join(state, 'sessions', bad.id, 'meta.json');
  const meta = JSON.parse(await readFile(metaFile, 'utf8'));
  await writeFile(metaFile, JSON.stringify({ ...meta, butler: { ...meta.butler, generation: 0 } }));
  const projectWide = new SessionStore(state).create('pi', '/work', undefined, { kind: 'butler', butler: { cell: 'default', project: 'alpha', generation: 1 } as never });
  const { store, reports } = start(t, state);
  assert.equal(store.sessions.has(projectWide.id), false);
  assert.match(reports.join(''), new RegExp(projectWide.id));
  assert.deepEqual(store.sessions.get(made.id)?.butler, { cell: 'default', project: 'alpha', wi: 'wi_a', generation: 2 });
  assert.equal(store.sessions.get(made.id)?.kind, 'butler');
  assert.equal(store.sessions.has(bad.id), false);
  assert.match(reports.join(''), new RegExp(bad.id));
});

test('a workflow session keeps its binding and locks its file and network point across a reload', async t => {
  const state = await stateDir(t);
  const first = new SessionStore(state);
  const key = { id: 'wf_0123456789abcdef' };
  const created = first.create('claude', '/data/custom-workflows/_drafts/wf_0123456789abcdef', { access: presets.ask },
    { kind: 'workflow', workflow: key });
  assert.equal(created.kind, 'workflow');
  assert.deepEqual(created.workflow, key);
  assert.deepEqual(created.access, workflowAccess('ask'));
  const written = await meta(state, created.id);
  assert.deepEqual([written.kind, written.workflow, written.access], ['workflow', key, workflowAccess('ask')]);

  const { store, reports } = start(t, state);
  assert.deepEqual(reports, []);
  const loaded = store.sessions.get(created.id)!;
  assert.deepEqual([loaded.kind, loaded.workflow, loaded.access], ['workflow', key, workflowAccess('ask')]);
  store.update(loaded, { access: allowAll });
  assert.deepEqual(loaded.access, workflowAccess('full'));

  const metaFile = join(state, 'sessions', created.id, 'meta.json');
  await writeFile(metaFile, JSON.stringify({ ...written, access: allowAll }));
  const second = new SessionStore(state);
  assert.deepEqual(second.sessions.get(created.id)?.access, workflowAccess('full'));
});

test('a workflow row with a bad binding is skipped and its files stay untouched, as an unknown kind is', async t => {
  const state = await stateDir(t);
  const ids = ['00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000012',
    '00000000-0000-4000-8000-000000000013', '00000000-0000-4000-8000-000000000014'];
  const store = new SessionStore(state);
  const base = store.create('pi', '/data/custom-workflows/_drafts/wf_0123456789abcdef');
  const template = await meta(state, base.id);
  const workflow = { id: 'wf_0123456789abcdef' };
  const rows = [
    { ...template, id: ids[0], kind: 'workflow', workflow: { ...workflow, workspace: '/work/ws' } },
    { ...template, id: ids[1], kind: 'workflow', workflow: { id: 'wf_not_hex' } },
    { ...template, id: ids[2], kind: 'workflow', workflow: { ...workflow, extra: true } },
    { ...template, id: ids[3], kind: 'future', workflow },
  ];
  for (const row of rows) {
    await mkdir(join(state, 'sessions', row.id));
    await writeFile(join(state, 'sessions', row.id, 'meta.json'), JSON.stringify(row));
  }
  const { store: again, reports } = start(t, state);
  for (const row of rows) {
    assert.equal(again.sessions.has(row.id), false, row.id);
    assert.equal(await readFile(join(state, 'sessions', row.id, 'meta.json'), 'utf8'), JSON.stringify(row));
    assert.match(reports.join(''), new RegExp(row.id));
  }
});

test('a butler key needs its ticket id, takes an optional handbook hash and no other field', () => {
  const hash = 'a'.repeat(64);
  assert.equal(validButlerKey({ cell: 'default', project: 'alpha', generation: 1, wi: 'wi_abc' }), true);
  assert.equal(validButlerKey({ cell: 'default', project: 'alpha', generation: 2, wi: 'wi_abc123', book: hash }), true);
  assert.equal(validButlerKey({ cell: '@runs', project: 'runs', generation: 1, wi: 'run_3' }), true);
  for (const key of [
    { cell: 'default', project: 'alpha', generation: 1 },
    { cell: 'default', project: 'alpha', generation: 1, wi: 'bad' },
    { cell: 'default', project: 'alpha', generation: 1, wi: 'wi_abc', book: 'abc' },
    { cell: 'default', project: 'alpha', generation: 1, wi: 'wi_abc', book: 'A'.repeat(64) },
    { cell: 'default', project: 'alpha', generation: 1, wi: 'wi_abc', extra: true },
    { cell: 'default', project: 'alpha', generation: 1, wi: undefined },
    { cell: 'default', project: 'alpha', wi: 'wi_abc', generation: 0 },
    { cell: 'default', project: 'runs', generation: 1, wi: 'run_3' },
    { cell: '@runs', project: 'runs', generation: 1, wi: 'wi_abc' },
    { cell: '@other', project: 'runs', generation: 1, wi: 'run_3' },
  ]) assert.equal(validButlerKey(key), false, JSON.stringify(key));
});

async function naming(t: TestContext) {
  const state = await stateDir(t);
  const store = new SessionStore(state);
  return async (text: string) => {
    const started = store.create('pi', state);
    const host = new SessionHost(store, started, {
      available: async () => true,
      start: async ({ onEvent }) => ({
        async prompt(sent) {
          onEvent({ type: 'message_end', message: { role: 'user', content: sent } });
          onEvent({ type: 'agent_settled' });
        },
        async abort() {},
        close() {},
      }),
    }, state);
    t.after(() => host.close());
    host.prompt(text);
    while (!started.firstMessage) await setImmediate();
    const forked = store.stage('pi', state).publish([{ id: 'row', message: { role: 'user', content: [{ type: 'text', text }] } }]);
    assert.equal(forked.firstMessage, started.firstMessage);
    return started.firstMessage;
  };
}

test('a session is named by the owner\'s words, not by what the page appended', async t => {
  const named = await naming(t);
  const mention = '［要联系的会话］\n- 部署（张三 · pf-dev），地址 agent:1@aihub：用 `pf msg send --to agent:1@aihub --text "要说的话"` 联系，回信会送到本会话。';
  const memory = '［引用记忆］验收清单\n第一步\n第二步';
  assert.equal(await named(`看下这个 @部署\n\n${mention}\n\n${memory}`), '看下这个 @部署');
  assert.equal(await named(`看下这个\n\n@docs/a.md\n\n${memory}`), '看下这个\n\n@docs/a.md');
  assert.equal(await named(memory), memory);
  assert.equal(await named('正文里提到［引用记忆］不算'), '正文里提到［引用记忆］不算');
  assert.equal(await named('长'.repeat(200)), '长'.repeat(160));
  const letter = letterText({ id: 'm-1', from: 'owner' }, `请看\n${memory}`);
  assert.equal(await named(letter), '请看');
});

test('a message of labels alone is named by them, one of a memory alone as before', async t => {
  const named = await naming(t);
  const session = '［要联系的会话］\n- 部署（本机），地址 agent:1@localhost：用 `pf msg send --to agent:1@localhost --text "要说的话"` 联系，回信会送到本会话。';
  const agent = '［提到的智能体］\n- 代码审查，智能体编号 review：派它用 `pf agent start --agent review --text "任务"`；写进提示词或工作流时也写这个编号。';
  const memory = '［引用记忆］验收清单\n第一步';
  assert.equal(await named(`让 @代码审查 看一遍\n\n${agent}\n\n${memory}`), '让 @代码审查 看一遍');
  assert.equal(await named(agent), '提到的智能体');
  assert.equal(await named(`${agent}\n\n${memory}`), '提到的智能体');
  assert.equal(await named(`${session}\n\n${agent}`), '要联系的会话');
  assert.equal(await named(memory), memory);
  const cut = `${agent}\n${agent.split('\n')[1]!.repeat(10)}`.slice(0, turnTextLimit);
  assert.equal(namedBy(cut), '提到的智能体');
});

test('words of the owner\'s that begin like a list of labels are the title as written', async t => {
  const named = await naming(t);
  for (const said of ['［提到的智能体］为什么不是我选的那个？', '［要联系的会话］\n- 部署', '看下\n［提到的智能体］\n这一段是哪来的']) {
    assert.equal(await named(said), said);
  }
});

test('a session opened by a letter, its name stored as the letter came, is named by the letter\'s words when read again', async t => {
  const state = await stateDir(t);
  const store = new SessionStore(state);
  const memory = '［引用记忆］验收清单\n第一步';
  const opened = async (letter: string, first = letter.slice(0, 160)) => {
    const session = store.stage('pi', state).publish([{ id: 'row', message: { role: 'user', content: [{ type: 'text', text: letter }] } }]);
    const meta = join(state, 'sessions', session.id, 'meta.json');
    await writeFile(meta, JSON.stringify({ ...JSON.parse(await readFile(meta, 'utf8')), firstMessage: first }));
    return { id: session.id, meta, stored: await readFile(meta, 'utf8') };
  };
  const sender = { own: false, owner: '张三', name: '把登录页的联调脚本换成新的测试密钥'.repeat(10), host: 'lib2' };
  const letters = [
    await opened(letterText({ id: 'msg_1', from: 'agent:ab1fdba4-4d32-4eb5-9222-a929fb24601c@aihub', source: 'agent', sender }, `看下 #507\n\n${memory}`)),
    await opened(letterText({ id: 'm-2', from: 'session:s-2', source: 'step' }, '补一条测试。')),
  ];
  const typed = await opened('自己写的第一句', '自己写的第一句');

  const { store: again } = start(t, state);
  assert.deepEqual(letters.map(({ id }) => again.sessions.get(id)!.firstMessage), ['看下 #507', '补一条测试。']);
  assert.equal(again.sessions.get(typed.id)!.firstMessage, '自己写的第一句');
  for (const { meta, stored } of letters) assert.equal(await readFile(meta, 'utf8'), stored);
});
