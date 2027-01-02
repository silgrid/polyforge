import { stationCarrier as workCalls } from '@polyforge/execution';

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectsMembersSetRole } from '@polyforge/hub';
import { msgAck, msgContacts } from '@polyforge/messaging';
import { newProxyClient } from '../../src/transport/index.ts';
import type { OpContext } from '@polyforge/execution';
import { fakeStation, noIndex, runPf, scratch, takeRequests, type FakeStation } from '../helpers.ts';

const T = { timeout: 20_000 };

function opCtx(st: FakeStation): OpContext {
  return {
    hub: newProxyClient(st.socket, 'default'),
    engine: { request: () => Promise.reject(new Error('no engine')) },
    ...workCalls, profile: 'default',
    identity: { user: '', step: '', task: '' },
    env: {},
    cwd: '/',
    now: () => new Date(),
  };
}

test('msgContacts: at most 4 project reads in flight, one per project, merged in order, first name wins, a failed read adds nothing (Go TestMsgContactsBoundsInFlightReads)', T, async () => {
  let active = 0;
  let peak = 0;
  let release: () => void = () => {};
  const released = new Promise<void>((r) => (release = r));
  const st = await fakeStation(async (r) => {
    active++;
    peak = Math.max(peak, active);
    if (active === 4) release();
    await Promise.race([released, new Promise((r2) => setTimeout(r2, 5_000).unref())]);
    active--;
    if (r.path === '/aihub/api/v1/projects/p3/members') return { status: 500, body: '{"code":"CORE-500","detail":"boom"}' };
    const n = r.path.split('/')[5]!;
    return { body: `{"contacts":[{"id":"u_${n}","display_name":"${n}"},{"id":"u_shared","display_name":"from ${n}"},{"id":"","display_name":"blank"}]}` };
  });
  try {
    const got = await msgContacts(opCtx(st), { projects: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'] });
    assert.equal(peak, 4);
    assert.equal(st.seen.length, 7);
    assert.deepEqual(got.contacts!.map((c) => `${c.id}:${c.display_name}`), [
      'u_p1:p1', 'u_shared:from p1', 'u_p2:p2', 'u_p4:p4', 'u_p5:p5', 'u_p6:p6', 'u_p7:p7',
    ]);
    assert.deepEqual(await msgContacts(opCtx(st), { projects: [] }), { contacts: [] });
  } finally {
    await st.close();
  }
});

test('msgAck: without a seq it reads the newest (before=MaxInt64, limit=1) and acknowledges it; an empty conversation is refused', T, async () => {
  let last = 12;
  const st = await fakeStation((r) => {
    if (r.method === 'GET') return { body: `{"messages":[],"last_seq":${last}}` };
    return { body: '{"ok":true}' };
  });
  try {
    const a = await msgAck(opCtx(st), { conversation: 'conv_1' });
    assert.equal(String(a.seq), '12');
    assert.equal(String(a.payload), '{"ok":true}');
    assert.deepEqual(st.seen.map((r) => `${r.method} ${r.path} ${r.body}`), [
      'GET /aihub/api/v1/conversations/conv_1/messages?before=9223372036854775807&limit=1 ',
      'POST /aihub/api/v1/messages/ack {"conversation_id":"conv_1","seq":12}',
    ]);
    const e = await msgAck(opCtx(st), { conversation: 'conv_1', seq: -3 });
    assert.equal(String(e.seq), '-3');
    assert.equal(st.seen.at(-1)!.body, '{"conversation_id":"conv_1","seq":-3}');
    last = 0;
    await assert.rejects(msgAck(opCtx(st), { conversation: 'conv_1' }), { message: 'msg ack: conversation conv_1 has no messages to acknowledge' });
  } finally {
    await st.close();
  }
});

test('projectsMembersSetRole: a non-member is refused before any write (the op carries the check the station cannot skip)', T, async () => {
  const project = '{"id":"prj_1","name":"alpha","members":[{"user_id":"usr_b","role":"writer"}]}';
  const st = await fakeStation(() => ({ body: project }));
  try {
    await assert.rejects(projectsMembersSetRole(opCtx(st), { project: 'alpha', user: 'usr_x', role: 'viewer' }), {
      message: 'usr_x is not a member of alpha; add them in Settings → Projects before changing their role',
    });
    assert.deepEqual(st.seen.map((r) => r.method), ['GET']);
    await projectsMembersSetRole(opCtx(st), { project: 'alpha', user: 'usr_b', role: 'maintainer' });
    assert.deepEqual(st.seen.map((r) => `${r.method} ${r.body}`), ['GET ', 'GET ', 'PATCH {"members":[{"user_id":"usr_b","role":"maintainer"}]}']);
  } finally {
    await st.close();
  }
});

test('msg: the usage drops analyze/prompt; they answer the unknown-action refusal, no request', T, async () => {
  const st = await fakeStation(() => ({ body: '{}' }));
  const pf = (...argv: string[]) => runPf(argv, { PF_DAEMON_SOCKET: st.socket });
  try {
    const h = await pf('help', 'msg');
    assert.equal(h.code, 0);
    assert.equal(
      h.stdout,
      'usage: pf msg send --to <address> --title <text> [--option <label>]... [--about-wi <wi>] [--project NAME]\n' +
        '       pf msg inbox [--since <id>] [--unread] [--project NAME] | pf msg ack --id <id> [--reply <text>] [--project NAME]\n' +
        '       pf msg send [--to <agent address> | --member <name> [--wi <id>] [--project <name>] [--workspace <path>]]\n' +
        '                   --text <text|@file> [--about-wi <wi>]\n' +
        '       pf msg reply <id> --text <text|@file> | pf msg status <id>\n' +
        '       pf msg pass <id> --to <session address> [--text <text|@file>]\n' +
        '       pf msg done <id> [--undo]\n' +
        '       pf msg inbox --agent [--since <id>] [--unread]\n' +
        '       pf msg draft <draft id> --text <text|@file>\n' +
        '       pf msg send (--to <user> | --conversation <id>) --text <text|@file> [--about-wi <wi>] [--reply-to <msg>]\n' +
        '       pf msg list [--conversation <id>] [--after <seq>] [--before <seq>] [--limit N]\n' +
        '       pf msg members <conversation>\n' +
        '       pf msg group create --name <name> --member <user> [--member <user> ...]\n' +
        '       pf msg group add <conversation> --member <user> [--member <user> ...]\n' +
        '       pf msg group leave <conversation>\n' +
        '       pf msg group delete <conversation>\n' +
        '       pf msg ack <conversation> [--seq N]\n' +
        '       pf msg show <id>\n' +
        '       pf msg contacts\n\n' +
        'User-to-user messages: direct and group conversations with permanent, server-owned history\n' +
        '\nFull usage: pf help msg --full\n',
    );
    for (const sub of ['analyze', 'prompt']) {
      const r = await pf('msg', sub, 'msg_1');
      assert.deepEqual(r, { code: 1, stdout: '', stderr: 'pf: msg: unknown action (expected send|list|members|group|inbox|ack|show|contacts|reply|pass|status|done|draft)\n' });
    }
    assert.deepEqual(await pf('msg'), { code: 1, stdout: '', stderr: 'pf: msg: expected send|list|members|group|inbox|ack|show|contacts|reply|pass|status|done|draft\n' });
    assert.deepEqual(st.seen, []);
  } finally {
    await st.close();
  }
});

test('msg send: a letter to user:<id>@aihub is refused outside a session, before any request', T, async () => {
  const st = await fakeStation(() => ({ body: '{}' }));
  try {
    assert.deepEqual(await runPf(['msg', 'send', '--to', 'user:peer@aihub', '--text', 'hi'], { PF_DAEMON_SOCKET: st.socket }),
      { code: 1, stdout: '', stderr: 'pf: msg send: user:<uid>@aihub is only available to an active interactive session\n' });
    assert.deepEqual(st.seen, []);
  } finally {
    await st.close();
  }
});

test('msg list and msg ack send their numbers as typed up to 2^53-1; one past it is refused before any request', T, async () => {
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/conversations/c1/messages?after=9007199254740990&before=9007199254740991&limit=9007199254740991': { body: '{"messages":[],"last_seq":7}' },
    'POST /aihub/api/v1/messages/ack': { body: '{"ok":true}' },
  });
  const pf = (...argv: string[]) => runPf(argv, { PF_DAEMON_SOCKET: st.socket });
  try {
    const max = '9007199254740991';
    const list = await pf('msg', 'list', '--conversation', 'c1', '--before', max, '--after', '9007199254740990', '--limit', max);
    assert.equal(list.code, 0, list.stderr);
    assert.deepEqual(await pf('msg', 'ack', 'c1', '--seq', max), { code: 0, stdout: `acknowledged c1 through seq ${max}\n`, stderr: '' });
    assert.equal(st.seen.at(-1)!.body, `{"conversation_id":"c1","seq":${max}}`);
    const sent = st.seen.length;
    const past = await pf('msg', 'list', '--conversation', 'c1', '--before', '9007199254740992');
    assert.equal(past.code, 1);
    assert.ok(past.stderr.includes('invalid value "9007199254740992" for flag -before: value out of range\n'), past.stderr);
    assert.equal(st.seen.length, sent);
  } finally {
    await st.close();
  }
});

test('msg status says how far the other side is, and the first line stays as it was', T, async () => {
  let standing: object = {};
  const st = await fakeStation(r => r.path.startsWith('/msg/local/status') ? { body: JSON.stringify({ id: 'msg_1', state: 'delivered', from: 'agent:a@localhost',
    to: 'agent:b@aihub', read: false, ...standing }) } : noIndex);
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000 - 5_000).toISOString();
  const first = 'msg_1  delivered  agent:a@localhost -> agent:b@aihub  unread\n';
  try {
    for (const [said, lines] of [
      [{}, ''],
      [{ progress: { state: 'working', since: ago(19), command: ago(6), tools: 31, said: '测试补好了。' } },
        '对方在做，已 19 分钟 · 正在运行命令，已 6 分钟 · 用了 31 次工具\n最新一句：「测试补好了。」\n'],
      [{ progress: { state: 'queued', since: ago(9) } }, '对方在忙别的，还没轮到，已 9 分钟\n'],
      [{ answer: 'answered' }, '对方已经回了\n'],
      [{ answer: 'stopped', progress: { state: 'busy', since: ago(5) } }, '停下了，没回信 · 它的会话现在在忙，已 5 分钟\n'],
      [{ answer: 'stopped' }, '停下了，没回信\n'],
      [{ answer: 'unreachable' }, '连不上 AIHub，暂时看不到对方的进展\n'],
    ] as const) {
      standing = said;
      assert.deepEqual(await runPf(['msg', 'status', 'msg_1'], { PF_DAEMON_SOCKET: st.socket }), { code: 0, stdout: first + lines, stderr: '' });
    }
  } finally {
    await st.close();
  }
});

test('pf agent draft hands over the two files of a directory and says where the draft is; a refusal or a missing file is exit 1', T, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-draft-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const refused = { status: 400, body: '{"error":{"code":"CORE-400","detail":"没有这个权限档：root。"}}' };
  const answers = [{ body: '{"id":"d1","name":"代审"}' }, refused];
  const st = await fakeStation(() => answers.shift()!);
  t.after(() => st.close());
  const pf = (...args: string[]) => runPf(['agent', 'draft', ...args], { PF_DAEMON_SOCKET: st.socket }, { cwd: dir });
  mkdirSync(join(dir, 'daishen'));
  writeFileSync(join(dir, 'daishen', 'agent.json'), '{"name":"代审"}');
  const missing = await pf('./daishen');
  assert.deepEqual([missing.code, missing.stdout], [1, '']);
  assert.match(missing.stderr, /prompt\.md/);
  writeFileSync(join(dir, 'daishen', 'prompt.md'), '你负责审查。\n');
  assert.deepEqual(await pf('./daishen'), { code: 0, stderr: '',
    stdout: '草稿已放好：代审。请用户打开左侧栏的「智能体」，在「未保存」里点「继续编辑」，看过再点「保存」。\n' });
  assert.deepEqual(st.seen.map(({ method, path, body }) => [method, path, JSON.parse(body)]),
    [['POST', '/agent/draft', { prompt: '你负责审查。\n', agent: '{"name":"代审"}' }]]);
  const bad = await pf('./daishen');
  assert.deepEqual([bad.code, bad.stdout], [1, '']);
  assert.match(bad.stderr, /没有这个权限档：root。/);
  for (const args of [[], ['a', 'b']]) assert.equal((await pf(...args)).code, 1);
  assert.equal(st.seen.length, 2);
});

test('a letter takes its text from a file', T, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-letter-')), text = '结论：可以合。\n- 重试没问题\n';
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'letter.md'), text);
  const st = await fakeStation(({ path }) => path === '/profiles' ? noIndex : { body: '{}' });
  t.after(() => st.close());
  const pf = (args: string[], session?: string) => runPf(['msg', ...args], { PF_DAEMON_SOCKET: st.socket, ...(session && { PF_STATION_SESSION: session }) });
  const posts = () => st.seen.filter(({ method }) => method === 'POST');
  const ways: [string, string[], string?][] = [
    ['/msg/local/send', ['send', '--to', 'agent:x@localhost']], ['/msg/send', ['send', '--to', 'usr_b'], 's1'], ['/msg/send', ['send', '--to', 'owner']],
    ['/aihub/api/v1/messages', ['send', '--conversation', 'c1']], ['/msg/local/reply', ['reply', 'm1']], ['/msg/local/draft', ['draft', 'd1']],
  ];
  for (const [path, args, session] of ways) {
    const { code, stderr } = await pf([...args, '--text', `@${join(dir, 'letter.md')}`], session);
    assert.equal(code, 0, stderr);
    assert.deepEqual([posts().at(-1)!.path, JSON.parse(posts().at(-1)!.body).text], [path, text]);
  }
  for (const [, args, session] of ways) {
    const { code, stderr } = await pf([...args, '--text', `@${join(dir, 'gone.md')}`], session);
    assert.equal(code, 1);
    assert.match(stderr, /gone\.md/);
  }
  assert.equal(posts().length, ways.length);
  for (const [, args, session] of ways) {
    const { code, stderr } = await pf([...args, '--text', '@deploy 接口改了吗？'], session);
    assert.equal(code, 0, stderr);
    assert.equal(JSON.parse(posts().at(-1)!.body).text, '@deploy 接口改了吗？', 'a mention is not a file');
  }
});

test('pf agent start carries --about-wi and documents it in help', T, async t => {
  const st = await fakeStation(() => ({ body: '{"address":"agent:c1@localhost","session":"c1","name":"代码审查","harness":"pi"}' }));
  t.after(() => st.close());
  const pf = (...argv: string[]) => runPf(argv, { PF_DAEMON_SOCKET: st.socket });

  const shortHelp = await pf('help', 'agent');
  assert.equal(shortHelp.code, 0, shortHelp.stderr);
  assert.match(shortHelp.stdout, /--about-wi <wi>/);

  const fullHelp = await pf('help', 'agent', '--full');
  assert.equal(fullHelp.code, 0, fullHelp.stderr);
  assert.match(fullHelp.stdout, /--about-wi/);

  const withTicket = await pf('agent', 'start', '--agent', 'review', '--about-wi', 'note#1', '--text', '看改动');
  assert.equal(withTicket.code, 0, withTicket.stderr);
  assert.deepEqual(JSON.parse(st.seen.at(-1)!.body), { agent: 'review', aboutWi: 'note#1', text: '看改动' });

  const plain = await pf('agent', 'start', '--harness', 'codex', '--about-wi', 'wi_1', '--text', '跑测试');
  assert.equal(plain.code, 0, plain.stderr);
  assert.deepEqual(JSON.parse(st.seen.at(-1)!.body), { harness: 'codex', aboutWi: 'wi_1', text: '跑测试' });

  const withoutTicket = await pf('agent', 'start', '--agent', 'review', '--text', '看文档');
  assert.equal(withoutTicket.code, 0, withoutTicket.stderr);
  assert.deepEqual(JSON.parse(st.seen.at(-1)!.body), { agent: 'review', text: '看文档' });
});

test('msg direct send, list, show, ack, and contacts render human and JSON forms, reload projects, and refuse step agents', T, async t => {
  const sc = await scratch();
  const hub = { hub: 'default' };
  const ws = { workspace: sc.ws };
  await sc.file.update(ws, { name: 'ws', project: { pz: hub, pbroken: hub, pa: hub } }, sc.file.read(ws));
  const conv = { id: 'conv_1', kind: 'direct', last_seq: 7, unread: 1, members: ['u_1', 'u_2'], member_names: { u_1: 'Alice', u_2: 'Bob' } };
  const msg = { id: 'msg_9', seq: 9, conversation_id: 'conv_1', sender_id: 'u_1', text: 'hi', about_wi: 'wi_1', reply_to: 'msg_1' };
  const routes: Record<string, { status?: number; body: string }> = {
    'GET /profiles': noIndex,
    'POST /aihub/api/v1/messages': { body: JSON.stringify(msg) },
    'GET /aihub/api/v1/conversations': { body: JSON.stringify({ conversations: [conv] }) },
    'GET /aihub/api/v1/conversations/conv_1/messages?after=3&limit=2': { body: JSON.stringify({ messages: [{ ...msg, about_wi: '' }], last_seq: 9 }) },
    'GET /aihub/api/v1/conversations/conv_1/messages?before=71&limit=50': { body: JSON.stringify({ messages: [{ ...msg, about_wi: '' }], last_seq: 9 }) },
    'GET /aihub/api/v1/conversations/conv_1/messages?before=9223372036854775807&limit=1': { body: JSON.stringify({ messages: [msg], last_seq: 12 }) },
    'GET /aihub/api/v1/conversations/conv_missing/messages?before=9223372036854775807&limit=1': { status: 404, body: '{"code":"CORE-404","detail":"conversation conv_missing does not exist"}' },
    'POST /aihub/api/v1/messages/ack': { body: '{"ok":true}' },
    'GET /aihub/api/v1/messages/msg_9': { body: JSON.stringify(msg) },
    'GET /aihub/api/v1/projects/pz/members': { body: '{"contacts":[{"id":"u_z","display_name":"Zoe"},{"id":"u_shared","display_name":"First"}]}' },
    'GET /aihub/api/v1/projects/pbroken/members': { status: 403, body: '{"code":"AUTH-403","detail":"api key is scoped to another project"}' },
    'GET /aihub/api/v1/projects/pa/members': { body: '{"contacts":[{"id":"u_shared","display_name":"Second"},{"id":"u_a","display_name":"Abe"}]}' },
    'GET /aihub/api/v1/projects/pm/members': { body: '{"contacts":[{"id":"u_shared","display_name":"Dup"},{"id":"u_m","display_name":"Mia"}]}' },
  };
  const st = await fakeStation(r => {
    const ans = routes[`${r.method} ${r.path}`];
    if (!ans) return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected ${r.method} ${r.path}` }) };
    return ans;
  });
  t.after(async () => { await st.close(); sc.cleanup(); });
  const pf = (...argv: string[]) => runPf(argv, { ...sc.env, PF_DAEMON_SOCKET: st.socket }, { cwd: sc.ws });
  const prof = { method: 'GET', path: '/profiles' };

  const table: { argv: string[]; reqs: { method: string; path: string; body?: unknown }[]; code: number; stdout: string; stderr: string }[] = [
    {
      argv: ['msg', 'send', '--to', 'u_2', '--text', 'hi', '--about-wi', 'wi_1', '--reply-to', 'msg_1'],
      reqs: [prof, { method: 'POST', path: '/aihub/api/v1/messages', body: { to: 'u_2', text: 'hi', about_wi: 'wi_1', reply_to: 'msg_1' } }],
      code: 0, stdout: 'sent msg_9 to u_2 (conversation conv_1)\n', stderr: '',
    },
    {
      argv: ['--json', 'msg', 'send', '--to', 'u_2', '--text', 'hi'],
      reqs: [prof, { method: 'POST', path: '/aihub/api/v1/messages', body: { to: 'u_2', text: 'hi' } }],
      code: 0, stdout: JSON.stringify(msg) + '\n', stderr: '',
    },
    {
      argv: ['msg', 'list'], reqs: [prof, { method: 'GET', path: '/aihub/api/v1/conversations' }],
      code: 0, stdout: '1 conversation(s)\n  conv_1               direct last=7 unread=1 members=[u_1 u_2]\n', stderr: '',
    },
    {
      argv: ['--json', 'msg', 'list'], reqs: [prof, { method: 'GET', path: '/aihub/api/v1/conversations' }],
      code: 0, stdout: JSON.stringify({ conversations: [conv] }) + '\n', stderr: '',
    },
    {
      argv: ['msg', 'list', '--conversation', 'conv_1', '--after', '3', '--limit', '2'],
      reqs: [prof, { method: 'GET', path: '/aihub/api/v1/conversations/conv_1/messages?after=3&limit=2' }],
      code: 0, stdout: '#9 msg_9 u_1->conv_1: hi\n', stderr: '',
    },
    {
      argv: ['msg', 'list', '--conversation', 'conv_1', '--before', '71', '--limit', '50'],
      reqs: [prof, { method: 'GET', path: '/aihub/api/v1/conversations/conv_1/messages?before=71&limit=50' }],
      code: 0, stdout: '#9 msg_9 u_1->conv_1: hi\n', stderr: '',
    },
    {
      argv: ['msg', 'show', 'msg_9'], reqs: [prof, { method: 'GET', path: '/aihub/api/v1/messages/msg_9' }],
      code: 0, stdout: '#9 msg_9 u_1->conv_1 about=wi_1: hi\n', stderr: '',
    },
    {
      argv: ['--json', 'msg', 'show', 'msg_9'], reqs: [prof, { method: 'GET', path: '/aihub/api/v1/messages/msg_9' }],
      code: 0, stdout: JSON.stringify(msg) + '\n', stderr: '',
    },
    {
      argv: ['msg', 'ack', 'conv_1'],
      reqs: [
        prof,
        { method: 'GET', path: '/aihub/api/v1/conversations/conv_1/messages?before=9223372036854775807&limit=1' },
        { method: 'POST', path: '/aihub/api/v1/messages/ack', body: { conversation_id: 'conv_1', seq: 12 } },
      ],
      code: 0, stdout: 'acknowledged conv_1 through seq 12\n', stderr: '',
    },
    {
      argv: ['msg', 'ack', 'conv_1', '--seq', '0'],
      reqs: [prof, { method: 'POST', path: '/aihub/api/v1/messages/ack', body: { conversation_id: 'conv_1', seq: 0 } }],
      code: 0, stdout: 'acknowledged conv_1 through seq 0\n', stderr: '',
    },
    {
      argv: ['msg', 'ack', 'conv_missing'],
      reqs: [prof, { method: 'GET', path: '/aihub/api/v1/conversations/conv_missing/messages?before=9223372036854775807&limit=1' }],
      code: 1, stdout: '', stderr: 'pf: CORE-404: conversation conv_missing does not exist\n',
    },
  ];
  for (const row of table) {
    assert.deepEqual(await pf(...row.argv), { code: row.code, stdout: row.stdout, stderr: row.stderr }, row.argv.join(' '));
    assert.deepEqual(takeRequests(st), row.reqs, row.argv.join(' '));
  }

  const byPath = (reqs: { method: string; path: string; body?: unknown }[]) => [...reqs].sort((a, b) => a.path.localeCompare(b.path));
  const initialReads = [
    { method: 'GET', path: '/aihub/api/v1/projects/pa/members' },
    { method: 'GET', path: '/aihub/api/v1/projects/pbroken/members' },
    { method: 'GET', path: '/aihub/api/v1/projects/pz/members' },
    prof,
  ];
  assert.deepEqual(await pf('msg', 'contacts'), { code: 0, stdout: 'u_z  Zoe\nu_shared  First\nu_a  Abe\n', stderr: '' });
  assert.deepEqual(byPath(takeRequests(st)), initialReads);
  assert.deepEqual(await pf('--json', 'msg', 'contacts'), {
    code: 0, stdout: '{"contacts":[{"id":"u_z","display_name":"Zoe"},{"id":"u_shared","display_name":"First"},{"id":"u_a","display_name":"Abe"}]}\n', stderr: '',
  });
  assert.deepEqual(byPath(takeRequests(st)), initialReads);

  await sc.file.update(ws, { name: 'ws', project: { pz: hub, pbroken: hub, pa: hub, pm: hub } }, sc.file.read(ws));
  assert.deepEqual(await pf('--json', 'msg', 'contacts'), {
    code: 0, stdout: '{"contacts":[{"id":"u_z","display_name":"Zoe"},{"id":"u_shared","display_name":"First"},{"id":"u_a","display_name":"Abe"},{"id":"u_m","display_name":"Mia"}]}\n', stderr: '',
  });
  assert.deepEqual(byPath(takeRequests(st)), [
    { method: 'GET', path: '/aihub/api/v1/projects/pa/members' },
    { method: 'GET', path: '/aihub/api/v1/projects/pbroken/members' },
    { method: 'GET', path: '/aihub/api/v1/projects/pm/members' },
    { method: 'GET', path: '/aihub/api/v1/projects/pz/members' },
    prof,
  ]);
  assert.deepEqual(await runPf(['--json', 'msg', 'contacts'], { PF_DAEMON_SOCKET: st.socket }), { code: 0, stdout: '{"contacts":[]}\n', stderr: '' });
  assert.deepEqual(takeRequests(st), [prof]);

  assert.deepEqual(await pf('msg', 'contacts', 'extra'), { code: 1, stdout: '', stderr: 'pf: msg contacts: no arguments\n' });
  const stepEnv = { PF_DAEMON_SOCKET: st.socket, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test' };
  for (const argv of [['msg', 'send', '--to', 'u_2', '--text', 'hi'], ['msg', 'list'], ['msg', 'ack', 'conv_1'], ['msg', 'show', 'msg_9'], ['msg', 'contacts']]) {
    const r = await runPf(argv, stepEnv);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^pf: DAEMON-403: pf msg refused inside a workflow step/);
  }
  assert.deepEqual(takeRequests(st), []);
});

test('msg group commands, members, and conversation send validate inputs, render human and JSON output, and refuse step agents', T, async t => {
  const group = {
    id: 'conv_g', kind: 'group', name: 'core team', created_by: 'u_1',
    members: ['u_1', 'u_2', 'u_3'], member_names: { u_1: 'Alice', u_2: 'Bob', u_3: '' }, last_seq: 9, unread: 2,
  };
  const groupRaw = JSON.stringify(group);
  const msg = { id: 'msg_9', seq: 9, conversation_id: 'conv_g', sender_id: 'u_1', text: 'hi' };
  const routes: Record<string, { body: string }> = {
    'GET /profiles': noIndex,
    'POST /aihub/api/v1/conversations': { body: groupRaw },
    'POST /aihub/api/v1/conversations/conv_g/members': { body: groupRaw },
    'POST /aihub/api/v1/conversations/conv_g/leave': { body: '{"ok":true}' },
    'DELETE /aihub/api/v1/conversations/conv_g': { body: '{"ok":true}' },
    'GET /aihub/api/v1/conversations/conv_g': { body: groupRaw },
    'GET /aihub/api/v1/conversations': { body: JSON.stringify({ conversations: [group] }) },
    'POST /aihub/api/v1/messages': { body: JSON.stringify(msg) },
  };
  const st = await fakeStation(r => {
    const ans = routes[`${r.method} ${r.path}`];
    if (!ans) return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected ${r.method} ${r.path}` }) };
    return ans;
  });
  t.after(() => st.close());
  const pf = (...argv: string[]) => runPf(argv, { PF_DAEMON_SOCKET: st.socket });

  for (const [argv, stderr] of [
    [['msg', 'group'], 'pf: msg group: expected create|add|leave|delete\n'],
    [['msg', 'group', 'rename', 'conv_g'], 'pf: msg group: unknown action (expected create|add|leave|delete)\n'],
    [['msg', 'group', 'create', '--name', 'x'], 'pf: msg group create: --name and at least one --member are required\n'],
    [['msg', 'group', 'create', '--member', 'u_2'], 'pf: msg group create: --name and at least one --member are required\n'],
    [['msg', 'group', 'add', 'conv_g'], 'pf: msg group add: expected one conversation id and at least one --member\n'],
    [['msg', 'group', 'add', '--member', 'u_2'], 'pf: msg group add: expected one conversation id and at least one --member\n'],
    [['msg', 'group', 'add', 'conv_g', 'conv_h', '--member', 'u_2'], 'pf: msg group add: expected one conversation id and at least one --member\n'],
    [['msg', 'group', 'leave'], 'pf: msg group leave: expected exactly one conversation id\n'],
    [['msg', 'group', 'leave', 'conv_g', 'conv_h'], 'pf: msg group leave: expected exactly one conversation id\n'],
    [['msg', 'group', 'delete'], 'pf: msg group delete: expected exactly one conversation id\n'],
    [['msg', 'group', 'delete', 'conv_g', 'conv_h'], 'pf: msg group delete: expected exactly one conversation id\n'],
    [['msg', 'members'], 'pf: msg members: expected exactly one conversation id\n'],
    [['msg', 'members', 'conv_g', 'conv_h'], 'pf: msg members: expected exactly one conversation id\n'],
    [['msg', 'send', '--text', 'hi'], 'pf: msg send: --to (or --conversation) and --text are required\n'],
    [['msg', 'send', '--conversation', 'conv_g'], 'pf: msg send: --to (or --conversation) and --text are required\n'],
  ] as const) {
    assert.deepEqual(await pf(...argv), { code: 1, stdout: '', stderr });
  }
  const stepEnv = { PF_DAEMON_SOCKET: st.socket, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test' };
  for (const argv of [
    ['msg', 'send', '--conversation', 'conv_g', '--text', 'hi'],
    ['msg', 'members', 'conv_g'],
    ['msg', 'group', 'create', '--name', 'x', '--member', 'u_2'],
    ['msg', 'group', 'add', 'conv_g', '--member', 'u_2'],
    ['msg', 'group', 'leave', 'conv_g'],
    ['msg', 'group', 'delete', 'conv_g'],
  ]) {
    const r = await runPf(argv, stepEnv);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^pf: DAEMON-403: pf msg refused inside a workflow step/);
  }
  assert.deepEqual(takeRequests(st), []);

  const ops: { argv: string[]; method: string; path: string; body?: unknown; stdout: string }[] = [
    { argv: ['msg', 'group', 'create', '--name', 'core team', '--member', 'u_2', '--member', 'u_3'], method: 'POST', path: '/aihub/api/v1/conversations', body: { name: 'core team', members: ['u_2', 'u_3'] }, stdout: 'created group conv_g "core team" with 3 member(s)\n' },
    { argv: ['--json', 'msg', 'group', 'create', '--name', 'core team', '--member', 'u_2'], method: 'POST', path: '/aihub/api/v1/conversations', body: { name: 'core team', members: ['u_2'] }, stdout: groupRaw + '\n' },
    { argv: ['msg', 'group', 'add', 'conv_g', '--member', 'u_4', '--member', 'u_5'], method: 'POST', path: '/aihub/api/v1/conversations/conv_g/members', body: { members: ['u_4', 'u_5'] }, stdout: 'group conv_g now has 3 member(s)\n' },
    { argv: ['--json', 'msg', 'group', 'add', 'conv_g', '--member', 'u_4'], method: 'POST', path: '/aihub/api/v1/conversations/conv_g/members', body: { members: ['u_4'] }, stdout: groupRaw + '\n' },
    { argv: ['msg', 'group', 'leave', 'conv_g'], method: 'POST', path: '/aihub/api/v1/conversations/conv_g/leave', stdout: 'left group conv_g\n' },
    { argv: ['--json', 'msg', 'group', 'leave', 'conv_g'], method: 'POST', path: '/aihub/api/v1/conversations/conv_g/leave', stdout: '{"ok":true}\n' },
    { argv: ['msg', 'group', 'delete', 'conv_g'], method: 'DELETE', path: '/aihub/api/v1/conversations/conv_g', stdout: 'deleted group conv_g\n' },
    { argv: ['--json', 'msg', 'group', 'delete', 'conv_g'], method: 'DELETE', path: '/aihub/api/v1/conversations/conv_g', stdout: '{"ok":true}\n' },
    { argv: ['msg', 'members', 'conv_g'], method: 'GET', path: '/aihub/api/v1/conversations/conv_g', stdout: 'conv_g group "core team": 3 member(s)\n  u_1  Alice  (creator)\n  u_2  Bob\n  u_3  \n' },
    { argv: ['--json', 'msg', 'members', 'conv_g'], method: 'GET', path: '/aihub/api/v1/conversations/conv_g', stdout: groupRaw + '\n' },
    { argv: ['msg', 'list'], method: 'GET', path: '/aihub/api/v1/conversations', stdout: '1 conversation(s)\n  conv_g               group  last=9 unread=2 members=[u_1 u_2 u_3] name="core team"\n' },
    { argv: ['msg', 'send', '--conversation', 'conv_g', '--text', 'hi'], method: 'POST', path: '/aihub/api/v1/messages', body: { conversation_id: 'conv_g', text: 'hi' }, stdout: 'sent msg_9 to conversation conv_g\n' },
    { argv: ['--json', 'msg', 'send', '--conversation', 'conv_g', '--text', 'hi'], method: 'POST', path: '/aihub/api/v1/messages', body: { conversation_id: 'conv_g', text: 'hi' }, stdout: JSON.stringify(msg) + '\n' },
  ];
  for (const op of ops) {
    assert.deepEqual(await pf(...op.argv), { code: 0, stdout: op.stdout, stderr: '' }, op.argv.join(' '));
    assert.deepEqual(takeRequests(st), [
      { method: 'GET', path: '/profiles' },
      { method: op.method, path: op.path, ...(op.body !== undefined && { body: op.body }) },
    ], op.argv.join(' '));
  }
});
