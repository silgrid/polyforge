import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeStation, noIndex, runPf, takeRequests, type Answer } from '../helpers.ts';

const T = { timeout: 20_000 };

test('msg mailbox refuses bad arguments and mismatched flags before sending any request', T, async t => {
  const st = await fakeStation(r => {
    return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected ${r.method} ${r.path}` }) };
  });
  t.after(() => st.close());
  const pf = (...argv: string[]) => runPf(argv, { PF_DAEMON_SOCKET: st.socket });

  for (const [argv, stderr] of [
    [['msg', 'send', '--conversation', 'c', '--to', 'owner', '--text', 'x'], 'pf: msg send: --to and --conversation are exclusive\n'],
    [['msg', 'send', '--to', 'butler'], 'pf: msg send: expected a message or question\n'],
    [['msg', 'send', '--to', 'owner', '--text', 'why', 'other'], 'pf: msg send: expected a message or question\n'],
    [['msg', 'send', '--to', 'owner', '--text', 'why', '--reply-to', 'm1'], 'pf: msg send: expected a message or question\n'],
    [['msg', 'send', '--to', 'u', '--title', 'Question'], 'pf: msg send: mailbox options need an address\n'],
    [['msg', 'send', '--conversation', 'c', '--text', 'body', '--option', 'yes'], 'pf: msg send: mailbox options need an address\n'],
    [['msg', 'send', '--project', 'p', '--text', 'x'], 'pf: msg send: mailbox options need an address\n'],
    [['msg', 'inbox', 'owner'], 'pf: msg inbox: no positional arguments\n'],
    [['msg', 'ack', '--id='], 'pf: msg ack: expected --id for mailbox\n'],
    [['msg', 'ack', 'c', '--id', 'm1'], 'pf: msg ack: expected --id for mailbox\n'],
    [
      ['msg', 'inbox', '--after', 'm1'],
      'flag provided but not defined: -after\nUsage of pf msg inbox:\n  -agent\n    \tread the local mailbox\n  -project string\n    \tmailbox project\n  -since string\n    \tmessage cursor\n  -unread\n    \tonly unread messages\npf: flag provided but not defined: -after\n',
    ],
    [
      ['msg', 'ack', '--id', 'm1', '--seq', '1'],
      'flag provided but not defined: -seq\nUsage of pf msg ack:\n  -id string\n    \tmailbox message id\n  -project string\n    \tmailbox project\n  -reply string\n    \tanswer\npf: flag provided but not defined: -seq\n',
    ],
    [
      ['msg', 'ack', '--reply', 'yes'],
      'flag provided but not defined: -reply\nUsage of pf msg ack:\n  -seq int\n    \tsequence to acknowledge (without it: the newest message)\npf: flag provided but not defined: -reply\n',
    ],
  ] as const) {
    assert.deepEqual(await pf(...argv), { code: 1, stdout: '', stderr }, argv.join(' '));
  }
  assert.deepEqual(takeRequests(st), []);
});

test('msg mailbox relays send, inbox, and ack shapes and surfaces daemon errors', T, async t => {
  type Case = {
    argv: string[];
    method: 'GET' | 'POST';
    path: string;
    body?: Record<string, unknown>;
    reply: Answer;
    code: number;
    stdout: string;
    stderr: string;
  };
  const cases: Case[] = [
    {
      argv: ['msg', 'send', '--to', 'butler', '--text', 'check', '--about-wi', 'wi_demo'],
      method: 'POST', path: '/msg/send', body: { to: 'butler', text: 'check', ref: { wi: 'wi_demo' } },
      reply: { body: '{"id":"m1"}' }, code: 0, stdout: 'sent m1 to butler\n', stderr: '',
    },
    {
      argv: ['--json', 'msg', 'send', '--to', 'butler:blue/demo', '--text', 'review', '--project', 'demo'],
      method: 'POST', path: '/msg/send', body: { to: 'butler:blue/demo', text: 'review', project: 'demo' },
      reply: { body: '{"id":"m1"}' }, code: 0, stdout: '{"id":"m1"}\n', stderr: '',
    },
    {
      argv: ['msg', 'send', '--to', 'owner@west', '--text', 'check'],
      method: 'POST', path: '/msg/send', body: { to: 'owner@west', text: 'check' },
      reply: { body: '{"id":"m1"}' }, code: 0, stdout: 'sent m1 to owner@west\n', stderr: '',
    },
    {
      argv: ['msg', 'send', '--to', 'session:s', '--text', 'hello'],
      method: 'POST', path: '/msg/send', body: { to: 'session:s', text: 'hello' },
      reply: { body: '{"id":"m1"}' }, code: 0, stdout: 'sent m1 to session:s\n', stderr: '',
    },
    {
      argv: ['msg', 'send', '--to', 'owner', '--title', 'Choose', '--text', 'Details', '--about-wi', 'wi_demo', '--option', 'Yes', '--option', 'No'],
      method: 'POST', path: '/msg/send',
      body: { to: 'owner', text: 'Choose\nDetails', ref: { wi: 'wi_demo' }, options: [{ id: '1', label: 'Yes' }, { id: '2', label: 'No' }] },
      reply: { body: '{"id":"m1"}' }, code: 0, stdout: 'sent m1 to owner\n', stderr: '',
    },
    {
      argv: ['msg', 'send', '--to', 'session:', '--text', 'hello'],
      method: 'POST', path: '/msg/send', body: { to: 'session:', text: 'hello' },
      reply: { status: 400, body: '{"code":"CORE-400","detail":"Invalid mailbox address."}' },
      code: 1, stdout: '', stderr: 'pf: CORE-400: Invalid mailbox address.\n',
    },
    {
      argv: ['msg', 'send', '--to', 'butler', '--text', '  '],
      method: 'POST', path: '/msg/send', body: { to: 'butler', text: '  ' },
      reply: { status: 400, body: '{"code":"CORE-400","detail":"Invalid message text."}' },
      code: 1, stdout: '', stderr: 'pf: CORE-400: Invalid message text.\n',
    },
    {
      argv: ['msg', 'send', '--to', 'session:other', '--text', 'hello'],
      method: 'POST', path: '/msg/send', body: { to: 'session:other', text: 'hello' },
      reply: { status: 403, body: '{"code":"AUTH-403","detail":"Mailbox out of scope."}' },
      code: 1, stdout: '', stderr: 'pf: AUTH-403: Mailbox out of scope.\n',
    },
    {
      argv: ['msg', 'inbox', '--unread', '--project', 'demo', '--since', 'm1'],
      method: 'GET', path: '/msg/inbox?project=demo&since=m1&unread=true',
      reply: { body: JSON.stringify([{ id: 'm2', from: 'butler:blue/demo', to: 'owner', text: 'Update' }]) },
      code: 0, stdout: 'm2  butler:blue/demo -> owner  [pending]  Update\n', stderr: '',
    },
    {
      argv: ['msg', 'inbox', '--since', 'm1'],
      method: 'GET', path: '/msg/inbox?since=m1',
      reply: { body: '[]' }, code: 0, stdout: '', stderr: '',
    },
    {
      argv: ['msg', 'inbox', '--project', 'other'],
      method: 'GET', path: '/msg/inbox?project=other',
      reply: { status: 400, body: '{"code":"DAEMON-400","detail":"Expected a mapped project"}' },
      code: 1, stdout: '', stderr: 'pf: DAEMON-400: Expected a mapped project\n',
    },
    {
      argv: ['msg', 'ack', '--id', 'm1'],
      method: 'POST', path: '/msg/ack', body: { id: 'm1' },
      reply: { body: '{}' }, code: 0, stdout: 'acknowledged m1\n', stderr: '',
    },
    {
      argv: ['--json', 'msg', 'ack', '--id', 'm1', '--reply', 'Yes', '--project', 'demo'],
      method: 'POST', path: '/msg/ack', body: { id: 'm1', reply: 'Yes', project: 'demo' },
      reply: { body: '{}' }, code: 0, stdout: '{}\n', stderr: '',
    },
    {
      argv: ['msg', 'ack', '--id', 'missing'],
      method: 'POST', path: '/msg/ack', body: { id: 'missing' },
      reply: { status: 404, body: '{"code":"CORE-404","detail":"Message not found."}' },
      code: 1, stdout: '', stderr: 'pf: CORE-404: Message not found.\n',
    },
    {
      argv: ['msg', 'ack', '--id', 'm1', '--project', 'other'],
      method: 'POST', path: '/msg/ack', body: { id: 'm1', project: 'other' },
      reply: { status: 400, body: '{"code":"DAEMON-400","detail":"Expected a mapped project"}' },
      code: 1, stdout: '', stderr: 'pf: DAEMON-400: Expected a mapped project\n',
    },
  ];

  let current: Case | undefined;
  const st = await fakeStation(r => {
    if (r.method === 'GET' && r.path === '/profiles') return noIndex;
    if (current && r.method === current.method && r.path === current.path) return current.reply;
    return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected ${r.method} ${r.path}` }) };
  });
  t.after(() => st.close());

  for (const c of cases) {
    current = c;
    assert.deepEqual(await runPf(c.argv, { PF_DAEMON_SOCKET: st.socket }), { code: c.code, stdout: c.stdout, stderr: c.stderr }, c.argv.join(' '));
    assert.deepEqual(takeRequests(st), [
      { method: 'GET', path: '/profiles' },
      { method: c.method, path: c.path, ...(c.body !== undefined && { body: c.body }) },
    ], c.argv.join(' '));
  }
});
