import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeStation, runPf, takeRequests } from '../helpers.ts';

test('host status stays aggregate under a selected connection and preserves the raw JSON', async t => {
  const status = '{"jobs":[],"cells":[],"machine_id":"test"}';
  const st = await fakeStation(() => ({ body: status }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket, PF_PROFILE: 'blue' };
  const json = await runPf(['--json', 'watch', '--host'], env);
  assert.deepEqual(json, { code: 0, stdout: status + '\n', stderr: '' });
  const human = await runPf(['watch', '--host'], env);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /^daemon: test /);
  assert.deepEqual(st.seen.map(r => [r.path, r.headers['x-pf-profile']]), [['/status', undefined], ['/status', undefined]]);
});

test('override reads effective params by step with sources, retaining models and override attribution', async t => {
  const ticket = { work_item: 'wi', posture: 'running' };
  const declared = [{ name: 'a', value: '', source: 'lane' }, { name: 'b', value: 'two', source: 'step override' }];
  const syncParams = [{ name: 'image', value: 'base-img', source: 'bundle demo step sync params.image' }];
  const build = {
    id: 'build', status: 'done', models: ['pi:ov/m-1', 'pi:ov/m-2'], models_by: 'op', can_override_models: true,
    effective: ['pi:ov/m-1', 'pi:ov/m-2'], source: 'project', params: [{ name: 'b', value: 'two', by: 'op' }],
  };
  const sync = { id: 'sync', skippable: true };
  const review = { id: 'review', effective: ['pi:prov/review'], source: 'steps.proj.review.models' };
  const merge = { id: 'merge', status: 'in_progress', model_override_reason: 'busy' };
  let mode: 'running' | 'queued' = 'running';
  const st = await fakeStation(r => {
    if (r.path === '/profiles') return { body: '{"profiles":[],"index":[]}' };
    if (mode === 'queued') {
      if (r.path === '/jobs/wi_q/overrides') {
        return { body: JSON.stringify({ work_item: 'wi_q', posture: 'queued', steps: [{ id: 'build', skippable: true }, { id: 'review', skippable: true }] }) };
      }
      if (r.path === '/jobs/wi_q/params') {
        return { body: JSON.stringify({ work_item: 'wi_q', posture: 'queued', steps: [{ id: 'build', params: syncParams }, { id: 'review', params: [] }] }) };
      }
    } else if (r.path === '/jobs/wi/overrides') {
      return { body: JSON.stringify({ ...ticket, steps: [build, sync, review, merge] }) };
    } else if (r.path === '/jobs/wi/params') {
      return { body: JSON.stringify({ ...ticket, steps: [{ id: 'sync', params: syncParams }, { id: 'build', params: declared }, { id: 'review', params: [] }, { id: 'merge', params: [] }] }) };
    }
    return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected ${r.method} ${r.path}` }) };
  });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };
  const json = await runPf(['--json', 'override', 'wi'], env);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), {
    ...ticket,
    steps: [
      { ...build, params: [declared[0], { ...declared[1], by: 'op' }] },
      { ...sync, params: syncParams },
      { ...review, params: [] },
      { ...merge, params: [] },
    ],
  });
  const reads = [{ method: 'GET', path: '/profiles' }, { method: 'GET', path: '/jobs/wi/overrides' }, { method: 'GET', path: '/jobs/wi/params' }];
  assert.deepEqual(takeRequests(st), reads);
  assert.deepEqual(await runPf(['override', 'wi'], env), {
    code: 0,
    stderr: '',
    stdout:
      'work item:  wi\n' +
      'posture:    running\n' +
      'step build          status=done overlay-models=pi:ov/m-1,pi:ov/m-2 (by op) param b="two" (by op) model-overlay=next-dispatch\n' +
      '              next dispatch: pi:ov/m-1,pi:ov/m-2 (project)\n' +
      '              param a="" (lane)\n' +
      '              param b="two" (step override)\n' +
      'step sync           status=not started skippable\n' +
      "              next dispatch: (none — the harness adapter's default model)\n" +
      '              param image="base-img" (bundle demo step sync params.image)\n' +
      'step review         status=not started\n' +
      '              next dispatch: pi:prov/review (steps.proj.review.models)\n' +
      'step merge          status=in_progress model-overlay=refused\n' +
      "              next dispatch: (none — the harness adapter's default model)\n",
  });
  assert.deepEqual(takeRequests(st), reads);

  mode = 'queued';
  assert.deepEqual(await runPf(['override', 'wi_q'], env), {
    code: 0,
    stderr: '',
    stdout:
      'work item:  wi_q\n' +
      'posture:    queued\n' +
      'step build          status=not started skippable\n' +
      "              next dispatch: (none — the harness adapter's default model)\n" +
      '              param image="base-img" (bundle demo step sync params.image)\n' +
      'step review         status=not started skippable\n' +
      "              next dispatch: (none — the harness adapter's default model)\n",
  });
  assert.deepEqual(takeRequests(st), [
    { method: 'GET', path: '/profiles' },
    { method: 'GET', path: '/jobs/wi_q/overrides' },
    { method: 'GET', path: '/jobs/wi_q/params' },
  ]);
});

test('override propagates a params refusal without printing partial results', async t => {
  const st = await fakeStation(r => r.path.endsWith('/params') ? { status: 409, body: '{"code":"DAEMON-409","detail":"not available"}' } : { body: '{}' });
  t.after(() => st.close());
  assert.deepEqual(await runPf(['override', 'wi'], { PF_DAEMON_SOCKET: st.socket }), {
    code: 1, stdout: '', stderr: 'pf: DAEMON-409: not available\n',
  });
});

test('override validates write flags locally, refuses removed --tier, and renders write outcomes', async t => {
  let reply = { status: 200, body: '{}' };
  const st = await fakeStation(r => {
    if (r.method === 'GET' && r.path === '/profiles') return { body: '{"profiles":[],"index":[]}' };
    if (r.method === 'POST' && r.path === '/jobs/wi/overrides') return reply;
    return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected ${r.method} ${r.path}` }) };
  });
  t.after(() => st.close());
  const pf = (...argv: string[]) => runPf(argv, { PF_DAEMON_SOCKET: st.socket });

  const tier = await pf('override', 'wi', '--tier', 'main');
  assert.equal(tier.code, 2);
  assert.equal(tier.stdout, '');
  assert.match(tier.stderr, /^flag provided but not defined: -tier\n/);

  const multiErr = 'pf: override: exactly one action per call (--models, --clear-models, --skip, --unskip, --param or --clear-param)\n';
  for (const [argv, stderr] of [
    [['override', 'wi', '--skip'], 'pf: override: --step is required for every action\n'],
    [['override', 'wi', '--param', 'image=x'], 'pf: override: --step is required for every action\n'],
    [['override', 'wi', '--step', 'merge', '--skip', '--unskip'], multiErr],
    [['override', 'wi', '--step', 'review', '--param', 'image=x', '--clear-param', 'flag'], multiErr],
    [['override', 'wi', '--step', 'review', '--param', 'image=x', '--models', 'pi:a/b'], multiErr],
    [['override', 'wi', '--step', 'review', '--clear-param', 'image', '--skip'], multiErr],
    [['override', 'wi', '--step', 'merge', '--models', 'no-prefix'], 'pf: override: --models: "no-prefix" needs a harness prefix (pi:… or claude:… or antigravity:… or codex:…)\n'],
    [['override', 'wi', '--step', 'review', '--param', 'noequals'], 'pf: override: --param takes <name>=<value>, got "noequals"\n'],
  ] as const) {
    assert.deepEqual(await pf(...argv), { code: 1, stdout: '', stderr });
  }
  assert.deepEqual(takeRequests(st), []);

  const writes: [string[], Record<string, unknown>, Record<string, unknown>, string][] = [
    [
      ['override', 'wi', '--step', 'build', '--models', 'claude:strong', '--by', 'usr_nd'],
      { step: 'build', operator: 'usr_nd', models: ['claude:strong'] },
      { work_item: 'wi', changed: true, posture: 'running', published: true, note: 'applies next', step: { id: 'build', models: ['claude:strong'], models_by: 'usr_nd', model_effect_scope: 'next_dispatch' } },
      'step build: overlay models=claude:strong (posture running, by usr_nd)\npublished: the capsule chain carries it\nnext dispatch: applies next\n',
    ],
    [
      ['override', 'wi', '--step', 'merge', '--models', 'pi:ov/m-1,pi:ov/m-2', '--by', 'usr_2'],
      { step: 'merge', operator: 'usr_2', models: ['pi:ov/m-1', 'pi:ov/m-2'] },
      { work_item: 'wi', changed: true, posture: 'running', published: true, step: { id: 'merge', models: ['pi:ov/m-1', 'pi:ov/m-2'], models_by: 'usr_2' } },
      'step merge: overlay models=pi:ov/m-1,pi:ov/m-2 (posture running, by usr_2)\npublished: the capsule chain carries it\n',
    ],
    [
      ['override', 'wi', '--step', 'merge', '--clear-models'],
      { step: 'merge', clear_models: true },
      { work_item: 'wi', changed: true, posture: 'running', published: true, step: { id: 'merge' } },
      'step merge: overlay cleared (posture running, by )\npublished: the capsule chain carries it\n',
    ],
    [
      ['override', 'wi', '--step', 'merge', '--skip', '--by', 'op'],
      { step: 'merge', operator: 'op', skip: true },
      { work_item: 'wi', changed: true, posture: 'running', published: true, step: { id: 'merge', skip: true, skip_by: 'op' } },
      'step merge: overlay skip=true (posture running, by op)\npublished: the capsule chain carries it\n',
    ],
    [
      ['override', 'wi', '--step', 'merge', '--unskip'],
      { step: 'merge', skip: false },
      { work_item: 'wi', changed: false, posture: 'running', published: false, step: { id: 'merge' } },
      'step merge: nothing to change (the aspect was not set)\n',
    ],
    [
      ['override', 'wi', '--step', 'review', '--param', 'image=reg/x:1', '--by', 'usr_1'],
      { step: 'review', operator: 'usr_1', param: { name: 'image', value: 'reg/x:1' } },
      { work_item: 'wi', changed: true, posture: 'queued', published: false, note: 'queued: rides attrs', step: { id: 'review', params: [{ name: 'image', value: 'reg/x:1', by: 'usr_1' }] } },
      'step review: overlay param image="reg/x:1" (posture queued, by usr_1)\nqueued: rides attrs\n',
    ],
    [
      ['override', 'wi', '--step', 'review', '--param', 'flag='],
      { step: 'review', param: { name: 'flag', value: '' } },
      { work_item: 'wi', changed: true, posture: 'running', published: true, step: { id: 'review', params: [{ name: 'image', value: 'reg/img:2', by: 'usr_2' }] } },
      'step review: overlay param image="reg/img:2" (posture running, by )\npublished: the capsule chain carries it\n',
    ],
    [
      ['override', 'wi', '--step', 'review', '--param', 'image=a=b'],
      { step: 'review', param: { name: 'image', value: 'a=b' } },
      { work_item: 'wi', changed: true, posture: 'running', published: true, step: { id: 'review', params: [{ name: 'image', value: 'a=b', by: 'op' }] } },
      'step review: overlay param image="a=b" (posture running, by op)\npublished: the capsule chain carries it\n',
    ],
    [
      ['override', 'wi', '--step', 'review', '--clear-param', 'image', '--by', 'op'],
      { step: 'review', operator: 'op', clear_param: 'image' },
      { work_item: 'wi', changed: true, posture: 'running', published: true, step: { id: 'review' } },
      'step review: overlay param image cleared (posture running, by op)\npublished: the capsule chain carries it\n',
    ],
  ];
  for (const [argv, wantBody, resp, stdout] of writes) {
    reply = { status: 200, body: JSON.stringify(resp) };
    assert.deepEqual(await pf(...argv), { code: 0, stdout, stderr: '' });
    assert.deepEqual(takeRequests(st), [
      { method: 'GET', path: '/profiles' },
      { method: 'POST', path: '/jobs/wi/overrides', body: wantBody },
    ]);
  }
  reply = { status: 400, body: '{"code":"DAEMON-400","detail":"the lane declares no step \\"nosuch\\""}' };
  assert.deepEqual(await pf('override', 'wi', '--step', 'nosuch', '--skip'), {
    code: 1, stdout: '', stderr: 'pf: DAEMON-400: the lane declares no step "nosuch"\n',
  });
  assert.deepEqual(takeRequests(st), [
    { method: 'GET', path: '/profiles' },
    { method: 'POST', path: '/jobs/wi/overrides', body: { step: 'nosuch', skip: true } },
  ]);
});

test('pause, resume, answer, watch 404, and ops actions render daemon responses and reject retired ops verbs', async t => {
  const routes: Record<string, { status?: number; body: string }> = {
    'GET /profiles': { body: '{"profiles":[],"index":[]}' },
    'POST /jobs/wi_abc/pause': { body: '{"outcome":"sealed","status":"paused","work_item_id":"wi_abc"}' },
    'POST /jobs/wi_missing/pause': { status: 404, body: '{"code":"DAEMON-404","detail":"no local capsule for this work item"}' },
    'GET /jobs/wi_missing/watch?after=0': { status: 404, body: '{"code":"DAEMON-404","detail":"no local capsule for this work item"}' },
    'POST /jobs/wi_abc/resume-paused': { body: '{"outcome":"session_attached","resumed":true,"work_item_id":"wi_abc"}' },
    'POST /jobs/wi_abc/answer': { body: '{"status":"accepted","at":"2026-11-11T00:00:00Z","kind":"reply","ask_at":"2026-11-10T23:59:00Z","step":"fix","spawn_n":2,"delivered":true}' },
  };
  const st = await fakeStation(r => {
    const ans = routes[`${r.method} ${r.path}`];
    if (!ans) throw new Error(`unexpected ${r.method} ${r.path}`);
    return ans;
  });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket, PF_USER_ID: 'usr_9' };

  assert.deepEqual(await runPf(['pause', 'wi_abc'], env), { code: 0, stdout: 'pause requested for wi_abc (parked until resumed)\n', stderr: '' });
  assert.deepEqual(takeRequests(st), [{ method: 'GET', path: '/profiles' }, { method: 'POST', path: '/jobs/wi_abc/pause' }]);
  assert.deepEqual(await runPf(['pause', 'wi_missing'], env), { code: 1, stdout: '', stderr: 'pf: DAEMON-404: no local capsule for this work item\n' });
  assert.deepEqual(takeRequests(st), [{ method: 'GET', path: '/profiles' }, { method: 'POST', path: '/jobs/wi_missing/pause' }]);
  assert.deepEqual(await runPf(['watch', 'wi_missing', '--once'], env), { code: 1, stdout: '', stderr: 'pf: DAEMON-404: no local capsule for this work item\n' });
  assert.deepEqual(takeRequests(st), [{ method: 'GET', path: '/profiles' }, { method: 'GET', path: '/jobs/wi_missing/watch?after=0' }]);
  assert.deepEqual(await runPf(['resume', 'wi_abc'], env), { code: 0, stdout: 'resumed wi_abc\n', stderr: '' });
  assert.deepEqual(takeRequests(st), [{ method: 'GET', path: '/profiles' }, { method: 'POST', path: '/jobs/wi_abc/resume-paused', body: { origin: { owner: 'usr_9' } } }]);
  assert.deepEqual(await runPf(['answer', 'wi_abc', '--text', 'yes'], env), {
    code: 0,
    stdout: "message recorded for step fix (dispatch 2, at 2026-11-11T00:00:00Z): delivered to the step's agent\n",
    stderr: '',
  });
  assert.deepEqual(takeRequests(st), [
    { method: 'GET', path: '/profiles' },
    { method: 'POST', path: '/jobs/wi_abc/answer', body: { answer_text: 'yes', answered_by: 'usr_9' } },
  ]);

  for (const [argv, action] of [[['ops', 'auto', 'on'], 'auto'], [['ops', 'mode', 'drain'], 'mode']] as const) {
    assert.deepEqual(await runPf([...argv], env), { code: 1, stdout: '', stderr: `pf: ops: unknown action "${action}"\n` });
  }
  assert.deepEqual(takeRequests(st), []);
});

test('ops end-session validates flags locally, reads display name, handles forbidden, and prints human or JSON results', async t => {
  let getReply = { status: 200, body: '{"id":"wi_abc","slug":"pf-42"}' };
  let forceReply = { status: 204, body: '' };
  const st = await fakeStation(r => {
    if (r.method === 'GET' && r.path === '/profiles') return { body: '{"profiles":[],"index":[]}' };
    if (r.method === 'GET' && r.path === '/aihub/api/v1/work-items/wi_abc') return getReply;
    if (r.method === 'POST' && r.path === '/aihub/api/v1/work-items/wi_abc/force-end-session') return forceReply;
    return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected ${r.method} ${r.path}` }) };
  });
  t.after(() => st.close());
  const pf = (...argv: string[]) => runPf(argv, { PF_DAEMON_SOCKET: st.socket });

  for (const [argv, stderr] of [
    [['ops', 'end-session', 'wi_abc'], 'pf: ops end-session: --reason is required (recorded in the audit event)\n'],
    [['ops', 'end-session', 'wi_abc', '--reason', '   '], 'pf: ops end-session: --reason is required (recorded in the audit event)\n'],
    [['ops', 'end-session', '--reason', 'drill'], 'pf: ops end-session: expected exactly one work item id\n'],
  ] as const) {
    assert.deepEqual(await pf(...argv), { code: 1, stdout: '', stderr });
  }
  assert.deepEqual(takeRequests(st), []);

  assert.deepEqual(await pf('ops', 'end-session', 'wi_abc', '--reason', 'holder machine died'), {
    code: 0,
    stderr: '',
    stdout: 'ended the session of pf-42; it is ready again — claim it on any daemon with `pf submit wi_abc`\n' +
      '  the previous holder is fenced (its secret no longer matches)\n',
  });
  assert.deepEqual(takeRequests(st), [
    { method: 'GET', path: '/profiles' },
    { method: 'GET', path: '/aihub/api/v1/work-items/wi_abc' },
    { method: 'POST', path: '/aihub/api/v1/work-items/wi_abc/force-end-session', body: { reason: 'holder machine died' } },
  ]);

  const asJson = await pf('--json', 'ops', 'end-session', 'wi_abc', '--reason', 'drill');
  assert.equal(asJson.code, 0, asJson.stderr);
  assert.equal(asJson.stderr, '');
  assert.deepEqual(JSON.parse(asJson.stdout), { work_item_id: 'wi_abc', status: 'ready' });
  assert.deepEqual(takeRequests(st), [
    { method: 'GET', path: '/profiles' },
    { method: 'GET', path: '/aihub/api/v1/work-items/wi_abc' },
    { method: 'POST', path: '/aihub/api/v1/work-items/wi_abc/force-end-session', body: { reason: 'drill' } },
  ]);

  getReply = { status: 403, body: '{"code":"AUTH-403","detail":"force-end-session requires admin or a project maintainer"}' };
  forceReply = { status: 403, body: '{"code":"AUTH-403","detail":"force-end-session requires admin or a project maintainer"}' };
  assert.deepEqual(await pf('ops', 'end-session', 'wi_abc', '--reason', 'drill'), {
    code: 1, stdout: '', stderr: 'pf: AUTH-403: force-end-session requires admin or a project maintainer\n',
  });
  assert.deepEqual(takeRequests(st), [
    { method: 'GET', path: '/profiles' },
    { method: 'GET', path: '/aihub/api/v1/work-items/wi_abc' },
    { method: 'POST', path: '/aihub/api/v1/work-items/wi_abc/force-end-session', body: { reason: 'drill' } },
  ]);
});

test('wrap relays daemon refusals, warns on --note through daemon, rejects --fail, and falls back to hubWrap on DAEMON-404', async t => {
  let daemonReply = { status: 200, body: '{"work_item_id":"wi_abc","slug":"pf-42","outcome":"sealed","reason":"wrapped"}' };
  let wiReply = { status: 200, body: JSON.stringify({ id: 'wi_abc', slug: 'pf-42', status: 'draft' }) };
  const st = await fakeStation(r => {
    if (r.method === 'GET' && r.path === '/profiles') return { body: '{"profiles":[],"index":[]}' };
    if (r.method === 'POST' && r.path === '/jobs/wi_abc/wrap') return daemonReply;
    if (r.method === 'GET' && r.path === '/aihub/api/v1/work-items/wi_abc') return wiReply;
    if (r.method === 'POST' && r.path === '/aihub/api/v1/work-items/wi_abc/wrap') return { body: JSON.stringify({ id: 'wi_abc', slug: 'pf-42', status: 'done' }) };
    return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected ${r.method} ${r.path}` }) };
  });
  t.after(() => st.close());
  const pf = (...argv: string[]) => runPf(argv, { PF_DAEMON_SOCKET: st.socket });

  const failFlag = await pf('wrap', 'wi_abc', '--fail');
  assert.equal(failFlag.code, 2);
  assert.match(failFlag.stderr, /^flag provided but not defined: -fail\n/);
  assert.deepEqual(takeRequests(st), []);

  const daemonWrap = [{ method: 'GET', path: '/profiles' }, { method: 'POST', path: '/jobs/wi_abc/wrap', body: { reason: 'wrap' } }];
  const noteWarn = 'note not recorded: --note is kept only when aihub closes the work item; this wrap went through the daemon\n';
  assert.deepEqual(await pf('wrap', 'wi_abc', '--note', 'done'), { code: 0, stdout: 'wrap requested for pf-42\n', stderr: noteWarn });
  assert.deepEqual(takeRequests(st), daemonWrap);
  assert.deepEqual(await pf('--json', 'wrap', 'wi_abc', '--note', 'done'), { code: 0, stdout: daemonReply.body + '\n', stderr: noteWarn });
  assert.deepEqual(takeRequests(st), daemonWrap);

  daemonReply = { status: 409, body: '{"code":"DAEMON-409","detail":"refused"}' };
  assert.deepEqual(await pf('wrap', 'wi_abc'), { code: 1, stdout: '', stderr: 'pf: DAEMON-409: refused\n' });
  assert.deepEqual(takeRequests(st), daemonWrap);
  daemonReply = { status: 500, body: '{"code":"DAEMON-500","detail":"refused"}' };
  assert.deepEqual(await pf('wrap', 'wi_abc'), { code: 2, stdout: '', stderr: 'pf: DAEMON-500: refused\n' });
  assert.deepEqual(takeRequests(st), daemonWrap);

  daemonReply = { status: 404, body: '{"code":"DAEMON-404","detail":"no local capsule for this work item"}' };
  assert.deepEqual(await pf('wrap', 'wi_abc', '--note', 'shipped'), { code: 0, stdout: 'pf-42 closed at aihub: status done\n', stderr: '' });
  assert.deepEqual(takeRequests(st), [
    ...daemonWrap,
    { method: 'GET', path: '/aihub/api/v1/work-items/wi_abc' },
    { method: 'POST', path: '/aihub/api/v1/work-items/wi_abc/wrap', body: { note: 'shipped' } },
  ]);

  for (const ticket of [
    { id: 'wi_abc', slug: 'pf-42', status: 'blocked', bundle_name: 'develop' },
    { id: 'wi_abc', slug: 'pf-42', status: 'canceled' },
  ]) {
    wiReply = { status: 200, body: JSON.stringify(ticket) };
    assert.deepEqual(await pf('wrap', 'wi_abc'), { code: 1, stdout: '', stderr: 'pf: DAEMON-404: no local capsule for this work item\n' });
    assert.deepEqual(takeRequests(st), [...daemonWrap, { method: 'GET', path: '/aihub/api/v1/work-items/wi_abc' }]);
  }
});
