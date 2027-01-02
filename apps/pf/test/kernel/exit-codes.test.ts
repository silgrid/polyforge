import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeStation, inSession, runPf, type Answer, type Seen } from '../helpers.ts';
import { deadSocketPath } from '../isolation.ts';

type RouteMap = Record<string, Answer | ((req: Seen) => Answer)>;

async function strictStation(routes: () => RouteMap) {
  const unexpected: string[] = [];
  const st = await fakeStation((req) => {
    const key = `${req.method} ${req.path}`;
    const hit = routes()[key];
    if (!hit) {
      unexpected.push(key);
      return { status: 599, body: JSON.stringify({ code: 'TEST-UNEXPECTED', detail: key }) };
    }
    return typeof hit === 'function' ? hit(req) : hit;
  });
  return { st, unexpected };
}

const PROFILES_OK: Answer = { body: '{"profiles":[],"index":[]}' };
const WORKFLOW_STATUS_OK: Answer = { body: '{"runs":[]}' };
const QUEUED_WI: Answer = {
  body: '{"id":"wi_abc","slug":"pf-42","seq":42,"project":"polyforge","goal":"the goal","status":"queued","priority":"normal"}',
};

interface VerbCase {
  name: string;
  argv: string[];
  target: string;
  expectBody?: Record<string, unknown>;
  extra?: RouteMap;
  okReply: Answer;
  okOut: string;
  barePrefix: string;
  typed4Code: string;
  typed5Code: string;
  hub503?: boolean;
  onTyped4Extra?: RouteMap;
  onTyped4Calls?: string[];
  badArgs: string[];
  badArgsErr: string;
  badFlag: string[];
  badFlagUsage: string;
}

const VERBS: readonly VerbCase[] = [
  {
    name: 'file show',
    argv: ['file', 'show', 'wi_x'],
    target: 'GET /aihub/api/v1/work-items/wi_x',
    extra: { 'GET /aihub/api/v1/work-items/wi_x/dependencies': { body: '{}' } },
    okReply: { body: '{}' },
    okOut: '\n ()\n  status:    (priority )\n  project:  \n  goal:     \n  bundle:   -\n  created:  \n  dependencies:\n    after:  -\n    before: -\n',
    barePrefix: 'HTTP ',
    typed4Code: 'CORE-404',
    typed5Code: 'CORE-500',
    hub503: true,
    badArgs: ['file'],
    badArgsErr: 'pf: file: expected create|edit|comment|show|jira|dep|review|analysis|followup|note (see `pf help file`)\n',
    badFlag: ['file', '--no-such-flag'],
    badFlagUsage: 'Usage of pf file:\n',
  },
  {
    name: 'queue',
    argv: ['queue', '--project', 'polyforge'],
    target: 'GET /aihub/api/v1/work-items?project=polyforge',
    extra: { 'GET /status': { status: 404, body: '404 page not found\n' } },
    okReply: { body: '{}' },
    okOut: '0 work item(s)\nSLUG  PROJECT  STATUS  SESSION  PRIORITY  BUNDLE  GOAL\n----  -------  ------  -------  --------  ------  ----\n',
    barePrefix: 'HTTP ',
    typed4Code: 'CORE-404',
    typed5Code: 'CORE-500',
    hub503: true,
    badArgs: ['queue', '--limit', '0'],
    badArgsErr: 'pf: queue: --limit must be 1..200\n',
    badFlag: ['queue', '--no-such-flag'],
    badFlagUsage: 'Usage of pf queue:\n',
  },
  {
    name: 'cancel',
    argv: ['cancel', 'wi_x'],
    target: 'POST /jobs/wi_x/cancel',
    okReply: { body: '{}' },
    okOut: 'cancelled  (status )\n',
    barePrefix: '',
    typed4Code: 'CORE-404',
    typed5Code: 'CORE-500',
    hub503: true,
    badArgs: ['cancel'],
    badArgsErr: 'pf: cancel: expected exactly one work item id\n',
    badFlag: ['cancel', '--no-such-flag'],
    badFlagUsage: 'Usage of pf cancel:\n',
  },
  {
    name: 'recall',
    argv: ['recall', '--project', 'polyforge', 'query words'],
    target: 'GET /aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge&q=query+words',
    okReply: { body: '{}' },
    okOut: '0 hit(s)\nID  TYPE  AUTHOR  WRITER  SUMMARY  UPDATED  TAGS\n--  ----  ------  ------  -------  -------  ----\n',
    barePrefix: 'HTTP ',
    typed4Code: 'CORE-404',
    typed5Code: 'CORE-500',
    hub503: true,
    badArgs: ['recall'],
    badArgsErr: 'pf: recall: --project is required — this Cell is unbound (no [workspace] mapping is configured in config.toml), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace on the host page\n',
    badFlag: ['recall', '--no-such-flag'],
    badFlagUsage: 'Usage of pf recall:\n',
  },
  {
    name: 'remember',
    argv: ['remember', '--type', 'experience.debug', '--project', 'polyforge', 'the lesson'],
    target: 'POST /aihub/api/v1/memories',
    expectBody: { content: 'the lesson', project: 'polyforge', type: 'experience.debug', visibility: 'project' },
    okReply: { body: '{}' },
    okOut: '',
    barePrefix: 'HTTP ',
    typed4Code: 'CORE-404',
    typed5Code: 'CORE-500',
    hub503: true,
    badArgs: ['remember', 'content without --type'],
    badArgsErr: 'pf: remember: --type is required (e.g. experience.debug)\n',
    badFlag: ['remember', '--no-such-flag'],
    badFlagUsage: 'Usage of pf remember:\n',
  },
  {
    name: 'submit',
    argv: ['submit', 'wi_x'],
    target: 'POST /jobs/wi_x/claim',
    expectBody: { priority: 'normal' },
    extra: {
      'GET /workflow/status': WORKFLOW_STATUS_OK,
      'GET /aihub/api/v1/work-items/wi_x': QUEUED_WI,
    },
    okReply: { body: '{"accepted":true,"work_item_id":"wi_x"}' },
    okOut: 'submitted pf-42 (accepted by the local daemon)\n',
    barePrefix: '',
    typed4Code: 'DAEMON-404',
    typed5Code: 'DAEMON-500',
    badArgs: ['submit'],
    badArgsErr: 'pf: submit: expected exactly one work item id\n',
    badFlag: ['submit', '--no-such-flag'],
    badFlagUsage: 'Usage of pf submit:\n',
  },
  {
    name: 'watch',
    argv: ['watch', 'wi_x', '--once'],
    target: 'GET /jobs/wi_x/watch?after=0',
    extra: { 'GET /aihub/api/v1/work-items/wi_x/notes': { status: 503, body: '{"code":"DAEMON-503","detail":"AIHub unavailable"}' } },
    okReply: { body: '{"work_item":"wi_x","project":"p","status":"running"}' },
    okOut: 'work item:  wi_x\nstatus:     queued/preparing\nnote:       this daemon holds nothing for the work item yet (queued/preparing, or not submitted here)\nnotes:      unavailable (DAEMON-503: AIHub unavailable)\n',
    barePrefix: '',
    typed4Code: 'DAEMON-404',
    typed5Code: 'DAEMON-500',
    badArgs: ['watch', '--once'],
    badArgsErr: 'pf: watch: a work item id is required (pf watch <wi> --once)\n',
    badFlag: ['watch', '--no-such-flag'],
    badFlagUsage: 'Usage of pf watch:\n',
  },
  {
    name: 'answer',
    argv: ['answer', 'wi_x', '--text', 'yes', '--by', 'usr_1'],
    target: 'POST /jobs/wi_x/answer',
    expectBody: { answer_text: 'yes', answered_by: 'usr_1' },
    okReply: { body: '{"applied":true,"delivered":true}' },
    okOut: 'message recorded for step  (dispatch 0, at ): delivered to the step\'s agent\n',
    barePrefix: '',
    typed4Code: 'DAEMON-404',
    typed5Code: 'DAEMON-500',
    badArgs: ['answer', 'wi_x'],
    badArgsErr: 'pf: answer: --text is required\n',
    badFlag: ['answer', '--no-such-flag'],
    badFlagUsage: 'Usage of pf answer:\n',
  },
  {
    name: 'pause',
    argv: ['pause', 'wi_x'],
    target: 'POST /jobs/wi_x/pause',
    okReply: { body: '{"outcome":"sealed","status":"paused","work_item_id":"wi_x"}' },
    okOut: 'pause requested for wi_x (parked until resumed)\n',
    barePrefix: '',
    typed4Code: 'DAEMON-404',
    typed5Code: 'DAEMON-500',
    badArgs: ['pause'],
    badArgsErr: 'pf: pause: expected exactly one work item id or --host\n',
    badFlag: ['pause', '--no-such-flag'],
    badFlagUsage: 'Usage of pf pause:\n',
  },
  {
    name: 'wrap',
    argv: ['wrap', 'wi_x'],
    target: 'POST /jobs/wi_x/wrap',
    expectBody: { reason: 'wrap' },
    okReply: { body: '{}' },
    okOut: 'wrap requested for wi_x\n',
    barePrefix: '',
    typed4Code: 'DAEMON-404',
    typed5Code: 'DAEMON-500',
    onTyped4Extra: { 'GET /aihub/api/v1/work-items/wi_x': { status: 404, body: '{"code":"DAEMON-404","detail":"no such route"}' } },
    onTyped4Calls: ['GET /profiles', 'POST /jobs/wi_x/wrap', 'GET /aihub/api/v1/work-items/wi_x'],
    badArgs: ['wrap'],
    badArgsErr: 'pf: wrap: expected exactly one work item id\n',
    badFlag: ['wrap', '--no-such-flag'],
    badFlagUsage: 'Usage of pf wrap:\n',
  },
];

test('AIHub and daemon verbs hit exact routes, enforce 0/1/2 exit codes, and format outputs and errors', { timeout: 30_000 }, async t => {
  let routes: RouteMap = {};
  const { st, unexpected } = await strictStation(() => routes);
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket, ...inSession };

  for (const v of VERBS) {
    const base: RouteMap = { 'GET /profiles': PROFILES_OK, ...v.extra };
    const modes: readonly { label: string; answer: Answer; extra?: RouteMap; code: number; stdout: string; stderr: string; calls?: string[] }[] = [
      { label: 'ok', answer: v.okReply, code: 0, stdout: v.okOut, stderr: '' },
      {
        label: 'typed4',
        answer: { status: 404, body: JSON.stringify({ code: v.typed4Code, detail: 'no local capsule' }) },
        extra: v.onTyped4Extra,
        code: 1,
        stdout: '',
        stderr: `pf: ${v.typed4Code}: no local capsule\n`,
        calls: v.onTyped4Calls,
      },
      {
        label: 'bare4',
        answer: { status: 404, body: 'plain not-found page' },
        code: 1,
        stdout: '',
        stderr: `pf: HTTP-404: ${v.barePrefix ? 'HTTP 404: ' : ''}plain not-found page\n`,
      },
      {
        label: 'typed5',
        answer: { status: 500, body: JSON.stringify({ code: v.typed5Code, detail: 'boom' }) },
        code: 2,
        stdout: '',
        stderr: `pf: ${v.typed5Code}: boom\n`,
      },
      {
        label: 'bare5',
        answer: { status: 502, body: 'proxy garbage' },
        code: 2,
        stdout: '',
        stderr: `pf: HTTP-502: ${v.barePrefix ? 'HTTP 502: ' : ''}proxy garbage\n`,
      },
      ...(v.hub503 ? [{
        label: 'hub503',
        answer: { status: 503, body: '{"code":"DAEMON-503","detail":"Cell \\"default\\": its AIHub is unreachable"}' },
        code: 2,
        stdout: '',
        stderr: 'pf: DAEMON-503: Cell "default": its AIHub is unreachable\n',
      }] : []),
    ];

    for (const m of modes) {
      st.seen.length = 0;
      unexpected.length = 0;
      routes = { ...base, ...m.extra, [v.target]: m.answer };
      const r = await runPf(v.argv, env);
      assert.deepEqual(unexpected, [], `${v.name} ${m.label} unexpected requests`);
      assert.deepEqual(r, { code: m.code, stdout: m.stdout, stderr: m.stderr }, `${v.name} ${m.label}`);
      const targetHit = st.seen.find(req => `${req.method} ${req.path}` === v.target);
      assert.ok(targetHit, `${v.name} ${m.label} must send ${v.target}`);
      if (v.expectBody !== undefined) assert.deepEqual(JSON.parse(targetHit.body), v.expectBody, `${v.name} ${m.label} body`);
      if (m.calls) assert.deepEqual(st.seen.map(req => `${req.method} ${req.path}`), m.calls, `${v.name} ${m.label} calls`);
    }

    st.seen.length = 0;
    unexpected.length = 0;
    routes = { 'GET /profiles': PROFILES_OK };
    assert.deepEqual(await runPf(v.badArgs, env), { code: 1, stdout: '', stderr: v.badArgsErr }, `${v.name} badArgs`);
    assert.deepEqual(unexpected, [], `${v.name} badArgs unexpected`);

    st.seen.length = 0;
    routes = {};
    const flagRes = await runPf(v.badFlag, env);
    assert.equal(flagRes.code, 2, `${v.name} badFlag`);
    assert.equal(flagRes.stdout, '', `${v.name} badFlag stdout`);
    assert.ok(flagRes.stderr.startsWith(`flag provided but not defined: -no-such-flag\n${v.badFlagUsage}`), `${v.name} badFlag stderr`);
    assert.deepEqual(st.seen, [], `${v.name} badFlag zero requests`);
  }

  st.seen.length = 0;
  routes = {};
  assert.deepEqual(await runPf(['ops', 'bogus-action'], env), { code: 1, stdout: '', stderr: 'pf: ops: unknown action "bogus-action"\n' });
  assert.deepEqual(await runPf(['ops', '--no-such-flag'], env), {
    code: 2, stdout: '', stderr: 'flag provided but not defined: -no-such-flag\nUsage of pf ops:\n',
  });
  assert.deepEqual(st.seen, []);
});

test('unreachable station socket exits 1 with the exact endpoint error across daemon-face verbs', { timeout: 15_000 }, async () => {
  const dead = deadSocketPath();
  const env = { PF_DAEMON_SOCKET: dead, ...inSession };
  const cases: readonly [string[], string][] = [
    [['submit', 'wi_x'], `pf: Get "http://daemon/workflow/status": dial unix ${dead}: connect: no such file or directory\n`],
    [
      ['watch', 'wi_x', '--once'],
      `pf: DAEMON-410: the Host's effective workspace index could not be read (GET /profiles: Get "http://daemon/profiles": dial unix ${dead}: connect: no such file or directory), so this command's Cell is unknown and nothing was sent — start or repair the station (open the Polyforge app and connect to this host) and retry, or name the Cell with --profile; pf doctor works without it\n`,
    ],
    [
      ['answer', 'wi_x', '--text', 'yes', '--by', 'usr_1'],
      `pf: DAEMON-410: the Host's effective workspace index could not be read (GET /profiles: Get "http://daemon/profiles": dial unix ${dead}: connect: no such file or directory), so this command's Cell is unknown and nothing was sent — start or repair the station (open the Polyforge app and connect to this host) and retry, or name the Cell with --profile; pf doctor works without it\n`,
    ],
    [
      ['pause', 'wi_x'],
      `pf: DAEMON-410: the Host's effective workspace index could not be read (GET /profiles: Get "http://daemon/profiles": dial unix ${dead}: connect: no such file or directory), so this command's Cell is unknown and nothing was sent — start or repair the station (open the Polyforge app and connect to this host) and retry, or name the Cell with --profile; pf doctor works without it\n`,
    ],
    [
      ['wrap', 'wi_x'],
      `pf: DAEMON-410: the Host's effective workspace index could not be read (GET /profiles: Get "http://daemon/profiles": dial unix ${dead}: connect: no such file or directory), so this command's Cell is unknown and nothing was sent — start or repair the station (open the Polyforge app and connect to this host) and retry, or name the Cell with --profile; pf doctor works without it\n`,
    ],
  ];
  for (const [argv, stderr] of cases) {
    assert.deepEqual(await runPf(argv, env), { code: 1, stdout: '', stderr }, argv[0]);
  }
});
