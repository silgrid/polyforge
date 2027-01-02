import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeStation, inSession, runPf, scratch, takeRequests, type Answer, type TakenRequest } from '../helpers.ts';
import { deadSocketPath } from '../isolation.ts';

const PROFILES_OK: Answer = { body: '{"profiles":[],"index":[]}' };
const WORKFLOW_STATUS_OK: Answer = { body: '{"runs":[]}' };
const QUEUED_WI: Answer = {
  body: '{"id":"wi_abc","slug":"pf-42","seq":42,"project":"polyforge","goal":"the goal","status":"queued","priority":"normal"}',
};

const req = (method: string, path: string, body?: unknown): TakenRequest => (body === undefined ? { method, path } : { method, path, body });

interface VerbCase {
  name: string;
  argv: string[];
  targetMethod: string;
  targetPath: string;
  targetBody?: unknown;
  okRoutes?: Record<string, Answer>;
  errRoutes?: Record<string, Answer>;
  okReqs: TakenRequest[];
  errReqs: TakenRequest[];
  typed4Routes?: Record<string, Answer>;
  typed4Reqs?: TakenRequest[];
  okReply: Answer;
  okOut: string;
  barePrefix: string;
  typed4Code: string;
  typed5Code: string;
  hub503?: boolean;
  badArgs: string[];
  badArgsErr: string;
  badArgsReqs: TakenRequest[];
  badFlag: string[];
  badFlagUsage: string;
}

const VERBS: readonly VerbCase[] = [
  {
    name: 'file show',
    argv: ['file', 'show', 'wi_x'],
    targetMethod: 'GET',
    targetPath: '/aihub/api/v1/work-items/wi_x',
    okRoutes: { 'GET /aihub/api/v1/work-items/wi_x/dependencies': { body: '{}' } },
    okReqs: [req('GET', '/profiles'), req('GET', '/aihub/api/v1/work-items/wi_x'), req('GET', '/aihub/api/v1/work-items/wi_x/dependencies')],
    errReqs: [req('GET', '/profiles'), req('GET', '/aihub/api/v1/work-items/wi_x')],
    okReply: { body: '{}' },
    okOut: '\n ()\n  status:    (priority )\n  project:  \n  goal:     \n  bundle:   -\n  created:  \n  dependencies:\n    after:  -\n    before: -\n',
    barePrefix: 'HTTP ',
    typed4Code: 'CORE-404',
    typed5Code: 'CORE-500',
    hub503: true,
    badArgs: ['file'],
    badArgsErr: 'pf: file: expected create|edit|comment|show|jira|dep|review|analysis|followup|note (see `pf help file`)\n',
    badArgsReqs: [],
    badFlag: ['file', '--no-such-flag'],
    badFlagUsage: 'Usage of pf file:\n',
  },
  {
    name: 'queue',
    argv: ['queue', '--project', 'polyforge'],
    targetMethod: 'GET',
    targetPath: '/aihub/api/v1/work-items?project=polyforge',
    okRoutes: { 'GET /status': { status: 404, body: '404 page not found\n' } },
    okReqs: [req('GET', '/profiles'), req('GET', '/aihub/api/v1/work-items?project=polyforge'), req('GET', '/status'), req('GET', '/status')],
    errReqs: [req('GET', '/profiles'), req('GET', '/aihub/api/v1/work-items?project=polyforge')],
    okReply: { body: '{}' },
    okOut: '0 work item(s)\nSLUG  PROJECT  STATUS  SESSION  PRIORITY  BUNDLE  GOAL\n----  -------  ------  -------  --------  ------  ----\n',
    barePrefix: 'HTTP ',
    typed4Code: 'CORE-404',
    typed5Code: 'CORE-500',
    hub503: true,
    badArgs: ['queue', '--limit', '0'],
    badArgsErr: 'pf: queue: --limit must be 1..200\n',
    badArgsReqs: [],
    badFlag: ['queue', '--no-such-flag'],
    badFlagUsage: 'Usage of pf queue:\n',
  },
  {
    name: 'cancel',
    argv: ['cancel', 'wi_x'],
    targetMethod: 'POST',
    targetPath: '/jobs/wi_x/cancel',
    okReqs: [req('GET', '/profiles'), req('POST', '/jobs/wi_x/cancel')],
    errReqs: [req('GET', '/profiles'), req('POST', '/jobs/wi_x/cancel')],
    okReply: { body: '{}' },
    okOut: 'cancelled  (status )\n',
    barePrefix: '',
    typed4Code: 'CORE-404',
    typed5Code: 'CORE-500',
    hub503: true,
    badArgs: ['cancel'],
    badArgsErr: 'pf: cancel: expected exactly one work item id\n',
    badArgsReqs: [],
    badFlag: ['cancel', '--no-such-flag'],
    badFlagUsage: 'Usage of pf cancel:\n',
  },
  {
    name: 'recall',
    argv: ['recall', '--project', 'polyforge', 'query words'],
    targetMethod: 'GET',
    targetPath: '/aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge&q=query+words',
    okReqs: [req('GET', '/profiles'), req('GET', '/aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge&q=query+words')],
    errReqs: [req('GET', '/profiles'), req('GET', '/aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge&q=query+words')],
    okReply: { body: '{}' },
    okOut: '0 hit(s)\nID  TYPE  AUTHOR  WRITER  SUMMARY  UPDATED  TAGS\n--  ----  ------  ------  -------  -------  ----\n',
    barePrefix: 'HTTP ',
    typed4Code: 'CORE-404',
    typed5Code: 'CORE-500',
    hub503: true,
    badArgs: ['recall'],
    badArgsErr: 'pf: recall: --project is required — there is no default project (polyforge#113); the routing skill derives it from the WI under discussion\n',
    badArgsReqs: [req('GET', '/profiles')],
    badFlag: ['recall', '--no-such-flag'],
    badFlagUsage: 'Usage of pf recall:\n',
  },
  {
    name: 'remember',
    argv: ['remember', '--type', 'experience.debug', '--project', 'polyforge', 'the lesson'],
    targetMethod: 'POST',
    targetPath: '/aihub/api/v1/memories',
    targetBody: { project: 'polyforge', type: 'experience.debug', content: 'the lesson', visibility: 'project' },
    okReqs: [req('GET', '/profiles'), req('POST', '/aihub/api/v1/memories', { project: 'polyforge', type: 'experience.debug', content: 'the lesson', visibility: 'project' })],
    errReqs: [req('GET', '/profiles'), req('POST', '/aihub/api/v1/memories', { project: 'polyforge', type: 'experience.debug', content: 'the lesson', visibility: 'project' })],
    okReply: { body: '{}' },
    okOut: '',
    barePrefix: 'HTTP ',
    typed4Code: 'CORE-404',
    typed5Code: 'CORE-500',
    hub503: true,
    badArgs: ['remember', 'content without --type'],
    badArgsErr: 'pf: remember: --type is required (e.g. experience.debug)\n',
    badArgsReqs: [],
    badFlag: ['remember', '--no-such-flag'],
    badFlagUsage: 'Usage of pf remember:\n',
  },
  {
    name: 'submit',
    argv: ['submit', 'wi_x'],
    targetMethod: 'POST',
    targetPath: '/jobs/wi_x/claim',
    targetBody: { priority: 'normal' },
    okRoutes: { 'GET /workflow/status': WORKFLOW_STATUS_OK, 'GET /aihub/api/v1/work-items/wi_x': QUEUED_WI },
    errRoutes: { 'GET /workflow/status': WORKFLOW_STATUS_OK, 'GET /aihub/api/v1/work-items/wi_x': QUEUED_WI },
    okReqs: [req('GET', '/workflow/status'), req('GET', '/profiles'), req('GET', '/aihub/api/v1/work-items/wi_x'), req('POST', '/jobs/wi_x/claim', { priority: 'normal' })],
    errReqs: [req('GET', '/workflow/status'), req('GET', '/profiles'), req('GET', '/aihub/api/v1/work-items/wi_x'), req('POST', '/jobs/wi_x/claim', { priority: 'normal' })],
    okReply: { body: '{"accepted":true,"work_item_id":"wi_x"}' },
    okOut: 'submitted pf-42 (accepted by the local daemon)\n',
    barePrefix: '',
    typed4Code: 'DAEMON-404',
    typed5Code: 'DAEMON-500',
    badArgs: ['submit'],
    badArgsErr: 'pf: submit: expected exactly one work item id\n',
    badArgsReqs: [],
    badFlag: ['submit', '--no-such-flag'],
    badFlagUsage: 'Usage of pf submit:\n',
  },
  {
    name: 'watch',
    argv: ['watch', 'wi_x', '--once'],
    targetMethod: 'GET',
    targetPath: '/jobs/wi_x/watch?after=0',
    okRoutes: { 'GET /aihub/api/v1/work-items/wi_x/notes': { status: 503, body: '{"code":"DAEMON-503","detail":"AIHub unavailable"}' } },
    okReqs: [req('GET', '/profiles'), req('GET', '/jobs/wi_x/watch?after=0'), req('GET', '/aihub/api/v1/work-items/wi_x/notes')],
    errReqs: [req('GET', '/profiles'), req('GET', '/jobs/wi_x/watch?after=0')],
    okReply: { body: '{"work_item":"wi_x","project":"p","status":"running"}' },
    okOut: 'work item:  wi_x\nstatus:     queued/preparing\nnote:       this daemon holds nothing for the work item yet (queued/preparing, or not submitted here)\nnotes:      unavailable (DAEMON-503: AIHub unavailable)\n',
    barePrefix: '',
    typed4Code: 'DAEMON-404',
    typed5Code: 'DAEMON-500',
    badArgs: ['watch', '--once'],
    badArgsErr: 'pf: watch: a work item id is required (pf watch <wi> --once)\n',
    badArgsReqs: [],
    badFlag: ['watch', '--no-such-flag'],
    badFlagUsage: 'Usage of pf watch:\n',
  },
  {
    name: 'answer',
    argv: ['answer', 'wi_x', '--text', 'yes', '--by', 'usr_1'],
    targetMethod: 'POST',
    targetPath: '/jobs/wi_x/answer',
    targetBody: { answer_text: 'yes', answered_by: 'usr_1' },
    okReqs: [req('GET', '/profiles'), req('POST', '/jobs/wi_x/answer', { answer_text: 'yes', answered_by: 'usr_1' })],
    errReqs: [req('GET', '/profiles'), req('POST', '/jobs/wi_x/answer', { answer_text: 'yes', answered_by: 'usr_1' })],
    okReply: { body: '{"applied":true,"delivered":true}' },
    okOut: 'message recorded for step  (dispatch 0, at ): delivered to the step\'s agent\n',
    barePrefix: '',
    typed4Code: 'DAEMON-404',
    typed5Code: 'DAEMON-500',
    badArgs: ['answer', 'wi_x'],
    badArgsErr: 'pf: answer: --text is required\n',
    badArgsReqs: [],
    badFlag: ['answer', '--no-such-flag'],
    badFlagUsage: 'Usage of pf answer:\n',
  },
  {
    name: 'pause',
    argv: ['pause', 'wi_x'],
    targetMethod: 'POST',
    targetPath: '/jobs/wi_x/pause',
    okReqs: [req('GET', '/profiles'), req('POST', '/jobs/wi_x/pause')],
    errReqs: [req('GET', '/profiles'), req('POST', '/jobs/wi_x/pause')],
    okReply: { body: '{"outcome":"sealed","status":"paused","work_item_id":"wi_x"}' },
    okOut: 'pause requested for wi_x (parked until resumed)\n',
    barePrefix: '',
    typed4Code: 'DAEMON-404',
    typed5Code: 'DAEMON-500',
    badArgs: ['pause'],
    badArgsErr: 'pf: pause: expected exactly one work item id or --host\n',
    badArgsReqs: [],
    badFlag: ['pause', '--no-such-flag'],
    badFlagUsage: 'Usage of pf pause:\n',
  },
  {
    name: 'wrap',
    argv: ['wrap', 'wi_x'],
    targetMethod: 'POST',
    targetPath: '/jobs/wi_x/wrap',
    targetBody: { reason: 'wrap' },
    okReqs: [req('GET', '/profiles'), req('POST', '/jobs/wi_x/wrap', { reason: 'wrap' })],
    errReqs: [req('GET', '/profiles'), req('POST', '/jobs/wi_x/wrap', { reason: 'wrap' })],
    typed4Routes: { 'GET /aihub/api/v1/work-items/wi_x': { status: 404, body: '{"code":"DAEMON-404","detail":"no such route"}' } },
    typed4Reqs: [req('GET', '/profiles'), req('POST', '/jobs/wi_x/wrap', { reason: 'wrap' }), req('GET', '/aihub/api/v1/work-items/wi_x')],
    okReply: { body: '{}' },
    okOut: 'wrap requested for wi_x\n',
    barePrefix: '',
    typed4Code: 'DAEMON-404',
    typed5Code: 'DAEMON-500',
    badArgs: ['wrap'],
    badArgsErr: 'pf: wrap: expected exactly one work item id\n',
    badArgsReqs: [],
    badFlag: ['wrap', '--no-such-flag'],
    badFlagUsage: 'Usage of pf wrap:\n',
  },
];

test('AIHub and daemon verbs hit exact request sequences, enforce 0/1/2 exit codes, and format outputs and errors', { timeout: 30_000 }, async t => {
  const ws = await scratch();
  t.after(ws.cleanup);
  let routes: Record<string, Answer> = {};
  const st = await fakeStation((s) => routes[`${s.method} ${s.path}`] ?? { status: 599, body: JSON.stringify({ code: 'TEST-UNEXPECTED', detail: `${s.method} ${s.path}` }) });
  t.after(() => st.close());
  const env = { ...ws.env, PF_DAEMON_SOCKET: st.socket, ...inSession };

  for (const v of VERBS) {
    const targetKey = `${v.targetMethod} ${v.targetPath}`;
    const modes: readonly { label: string; routes: Record<string, Answer>; reqs: TakenRequest[]; code: number; stdout: string; stderr: string }[] = [
      {
        label: 'ok',
        routes: { 'GET /profiles': PROFILES_OK, ...v.okRoutes, [targetKey]: v.okReply },
        reqs: v.okReqs,
        code: 0,
        stdout: v.okOut,
        stderr: '',
      },
      {
        label: 'typed4',
        routes: { 'GET /profiles': PROFILES_OK, ...v.errRoutes, ...v.typed4Routes, [targetKey]: { status: 404, body: JSON.stringify({ code: v.typed4Code, detail: 'no local capsule' }) } },
        reqs: v.typed4Reqs ?? v.errReqs,
        code: 1,
        stdout: '',
        stderr: `pf: ${v.typed4Code}: no local capsule\n`,
      },
      {
        label: 'bare4',
        routes: { 'GET /profiles': PROFILES_OK, ...v.errRoutes, [targetKey]: { status: 404, body: 'plain not-found page' } },
        reqs: v.errReqs,
        code: 1,
        stdout: '',
        stderr: `pf: HTTP-404: ${v.barePrefix ? 'HTTP 404: ' : ''}plain not-found page\n`,
      },
      {
        label: 'typed5',
        routes: { 'GET /profiles': PROFILES_OK, ...v.errRoutes, [targetKey]: { status: 500, body: JSON.stringify({ code: v.typed5Code, detail: 'boom' }) } },
        reqs: v.errReqs,
        code: 2,
        stdout: '',
        stderr: `pf: ${v.typed5Code}: boom\n`,
      },
      {
        label: 'bare5',
        routes: { 'GET /profiles': PROFILES_OK, ...v.errRoutes, [targetKey]: { status: 502, body: 'proxy garbage' } },
        reqs: v.errReqs,
        code: 2,
        stdout: '',
        stderr: `pf: HTTP-502: ${v.barePrefix ? 'HTTP 502: ' : ''}proxy garbage\n`,
      },
      ...(v.hub503 ? [{
        label: 'hub503',
        routes: { 'GET /profiles': PROFILES_OK, ...v.errRoutes, [targetKey]: { status: 503, body: '{"code":"DAEMON-503","detail":"Cell \\"default\\": its AIHub is unreachable"}' } },
        reqs: v.errReqs,
        code: 2,
        stdout: '',
        stderr: 'pf: DAEMON-503: Cell "default": its AIHub is unreachable\n',
      }] : []),
    ];

    for (const m of modes) {
      routes = m.routes;
      const r = await runPf(v.argv, env);
      assert.deepEqual(takeRequests(st), m.reqs, `${v.name} ${m.label} requests`);
      assert.deepEqual(r, { code: m.code, stdout: m.stdout, stderr: m.stderr }, `${v.name} ${m.label}`);
    }

    routes = v.badArgsReqs.length ? { 'GET /profiles': PROFILES_OK } : {};
    assert.deepEqual(await runPf(v.badArgs, env), { code: 1, stdout: '', stderr: v.badArgsErr }, `${v.name} badArgs`);
    assert.deepEqual(takeRequests(st), v.badArgsReqs, `${v.name} badArgs requests`);

    routes = {};
    const flagRes = await runPf(v.badFlag, env);
    assert.equal(flagRes.code, 2, `${v.name} badFlag`);
    assert.equal(flagRes.stdout, '', `${v.name} badFlag stdout`);
    assert.ok(flagRes.stderr.startsWith(`flag provided but not defined: -no-such-flag\n${v.badFlagUsage}`), `${v.name} badFlag stderr`);
    assert.deepEqual(takeRequests(st), [], `${v.name} badFlag zero requests`);
  }

  routes = {};
  assert.deepEqual(await runPf(['ops', 'bogus-action'], env), { code: 1, stdout: '', stderr: 'pf: ops: unknown action "bogus-action"\n' });
  assert.deepEqual(takeRequests(st), []);
  assert.deepEqual(await runPf(['ops', '--no-such-flag'], env), {
    code: 2, stdout: '', stderr: 'flag provided but not defined: -no-such-flag\nUsage of pf ops:\n',
  });
  assert.deepEqual(takeRequests(st), []);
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
