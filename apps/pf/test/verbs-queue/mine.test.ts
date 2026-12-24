// mine.test.ts — `pf queue --mine` in-process against a fake station: the human table over the merged mapping, and a
// --mine without its value. The op itself (values, echo, refusals) is ops.test.ts's; its command line is the recording
// TestD31QueueMine.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noIndex, runPf, scratch, startStation, type Seen } from '../verbs-file/helpers.ts';

const T = { timeout: 20_000 };
const route = (s: Seen): string => `${s.method} ${s.path}`;

const row = (slug: string, project: string, status: string) =>
  `{"id":"wi_${slug.replace('#', '_')}","slug":"${slug}","seq":1,"project":"${project}","goal":"goal of ${slug}","status":"${status}","priority":"normal","parent_id":null,` +
  `"reporter":"usr_lin","assignee":null,"bundle_name":"develop","created_at":"t","updated_at":"t","closed_at":null,` +
  `"content_facts":{"acceptance":true,"analysis":true}}`;
const pageOf = (mine: string, project = 'polyforge') =>
  `{"items":[${row(`${project}#3`, project, 'ready')}],"total":1,"next_cursor":"","mine":"${mine}"}`;

test('queue --mine: the human table of the merged mapping, every mapped project\'s query carrying it; no value is a flag error', T, async () => {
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
    const bare = await runPf(['queue', '--readable', '--mine'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.equal(bare.code, 2);
    assert.match(bare.stderr, /^flag needs an argument: -mine\n/);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

