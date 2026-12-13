// mine.test.ts — `pf queue --mine` in-process against a fake station
// (polyforge#286 dev.31 DASHV2): the value passed to AIHub as ?mine= in
// every list form (--readable, --project, the merged mapping), the echoed
// answer shown; an answer without the echo (an AIHub before the filter) is
// refused with exit 1 and nothing on stdout; a bad value or --ready is
// refused before anything is sent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noIndex, runPf, scratch, startStation, type Seen } from '../verbs-file/helpers.ts';

const T = { timeout: 20_000 };
const route = (s: Seen): string => `${s.method} ${s.path}`;

const row = (slug: string, project: string, status: string) =>
  `{"id":"wi_${slug.replace('#', '_')}","slug":"${slug}","seq":1,"project":"${project}","goal":"goal of ${slug}","status":"${status}","priority":"normal","parent_id":null,` +
  `"reporter":"usr_lin","assignee":null,"bundle_name":"develop","created_at":"t","updated_at":"t","closed_at":null,` +
  `"content_facts":{"acceptance":true,"analysis":true,"analysis_unconfirmed":false}}`;
const pageOf = (mine: string | null, project = 'polyforge') =>
  `{"items":[${row(`${project}#3`, project, 'ready')}],"total":1,"next_cursor":""${mine === null ? '' : `,"mine":"${mine}"`}}`;
const refusal = (mine: string) =>
  `pf: queue --mine: this AIHub does not filter the list by owner (its answer does not echo mine=${mine}: the AIHub predates the filter) — upgrade the AIHub, or list without --mine\n`;

test('queue --mine --json: each value goes to AIHub as ?mine= (--readable and --project), the echoed page as the server sent it', T, async () => {
  for (const mine of ['any', 'reported', 'assigned', 'ran']) {
    const sc = await scratch();
    const readable = `/aihub/api/v1/work-items/summary?mine=${mine}&status=ready`;
    const project = `/aihub/api/v1/work-items?bundle=develop&mine=${mine}&project=polyforge`;
    const st = await startStation(sc.dir, {
      'GET /profiles': noIndex, [`GET ${readable}`]: { status: 200, body: pageOf(mine) }, [`GET ${project}`]: { status: 200, body: pageOf(mine) },
    });
    try {
      const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
      assert.deepEqual(await runPf(['--json', 'queue', '--readable', '--summary', '--status', 'ready', '--mine', mine], env),
        { code: 0, stdout: pageOf(mine) + '\n', stderr: '' }, mine);
      assert.deepEqual(await runPf(['--json', 'queue', '--project', 'polyforge', '--bundle', 'develop', `--mine=${mine}`], env),
        { code: 0, stdout: pageOf(mine) + '\n', stderr: '' }, mine);
      assert.deepEqual(st.seen.map(route).filter((k) => k.includes('/work-items')), [`GET ${readable}`, `GET ${project}`], mine);
    } finally {
      await st.close();
      sc.cleanup();
    }
  }
});

test('queue --mine: the human table of the merged mapping, every mapped project\'s query carrying it', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items?mine=assigned&project=polyforge': { status: 200, body: pageOf('assigned') },
  });
  try {
    const r = await runPf(['queue', '--mine', 'assigned'], { ...sc.env, PF_DAEMON_SOCKET: st.socket }, { cwd: sc.ws });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    const lines = r.stdout.split('\n');
    assert.equal(lines[0], '1 work item(s)');
    assert.match(lines[3]!, /^polyforge#3 +polyforge +ready +/);
    assert.deepEqual(st.seen.map(route).filter((k) => k.includes('/work-items')), ['GET /aihub/api/v1/work-items?mine=assigned&project=polyforge']);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('queue --mine: an AIHub whose answer does not echo it (it predates the filter) is refused, exit 1, nothing shown', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items?mine=any': { status: 200, body: pageOf(null) },
    'GET /aihub/api/v1/work-items/summary?mine=ran&project=polyforge': { status: 200, body: pageOf('any') },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    assert.deepEqual(await runPf(['queue', '--readable', '--mine', 'any'], env), { code: 1, stdout: '', stderr: refusal('any') });
    assert.deepEqual(await runPf(['--json', 'queue', '--project', 'polyforge', '--summary', '--mine', 'ran'], env),
      { code: 1, stdout: '', stderr: refusal('ran') }); // a refusal without a code is the plain line under --json too
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('queue --mine: a value outside the four, an empty one or --ready is refused before anything is sent; no value is a flag error', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    assert.deepEqual(await runPf(['queue', '--readable', '--mine', 'everyone'], env),
      { code: 1, stdout: '', stderr: 'pf: queue: --mine must be any, reported, assigned or ran (got "everyone")\n' });
    assert.deepEqual(await runPf(['queue', '--readable', '--mine='], env),
      { code: 1, stdout: '', stderr: 'pf: queue: --mine must be any, reported, assigned or ran (got "")\n' });
    assert.deepEqual(await runPf(['queue', '--ready', '--project', 'polyforge', '--mine', 'any'], env),
      { code: 1, stdout: '', stderr: 'pf: queue: --mine cannot be combined with --ready (it filters the default list mode only)\n' });
    const bare = await runPf(['queue', '--readable', '--mine'], env);
    assert.equal(bare.code, 2);
    assert.match(bare.stderr, /^flag needs an argument: -mine\n/);
    assert.deepEqual(st.seen, []);
  } finally {
    await st.close();
    sc.cleanup();
  }
});
