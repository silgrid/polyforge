import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeStation, inSession, runPf } from '../helpers.ts';

test('submit distinguishes a queued target from a confirmed claim and leaves JSON intact', async t => {
  const target = { machine_id: 'm1', capsule_path: '/data/cells/blue/capsules/w' };
  const accepted = { accepted: true, work_item_id: 'w' };
  const queued = { ...accepted, state: 'queued', queued_reason: 'starting on this host', ...target, missing_repos: ['app', 'lib'] };
  let reply = { status: 200, body: JSON.stringify(queued) };
  const station = await fakeStation(req => req.path === '/jobs/w/claim' ? reply : { body: JSON.stringify({ id: 'w', status: 'ready', bundle_name: 'develop', content: '## Acceptance\n\n- AC1 ok\n\n## 分析\n\n- ok\n' }) });
  t.after(() => station.close());
  const submit = (...flags: string[]) => runPf([...flags, 'submit', 'w'], { PF_PROFILE: 'blue', PF_DAEMON_SOCKET: station.socket, ...inSession });
  const line = 'submitted w (accepted by the local daemon)\n';
  const waiting = await submit();
  assert.equal(waiting.code, 0, waiting.stderr);
  assert.ok(waiting.stdout.startsWith(line));
  assert.match(waiting.stdout, /queued for machine m1, capsule \/data\/cells\/blue\/capsules\/w/);
  assert.match(waiting.stdout, /queued: starting on this host .*nothing is claimed yet.*pf watch w/);
  assert.match(waiting.stdout, /warning: no local clone under .repo\/ for repo\(s\) app, lib/);
  assert.doesNotMatch(waiting.stdout, /placement:|claimed by machine/);
  const json = await submit('--json');
  assert.equal(json.code, 0, json.stderr);
  assert.equal(json.stdout, JSON.stringify(queued) + '\n');

  reply.body = JSON.stringify({ ...accepted, state: 'claimed', ...target });
  assert.deepEqual(await submit(), { code: 0, stdout: line + `placement: claimed by machine m1, capsule ${target.capsule_path}\n`, stderr: '' });
  reply.body = JSON.stringify({ ...accepted, state: 'claimed', ...target, missing_repos: ['ra', 'rb'] });
  assert.deepEqual(await submit(), {
    code: 0,
    stdout: line + `placement: claimed by machine m1, capsule ${target.capsule_path}\nwarning: no local clone under .repo/ for repo(s) ra, rb — the claim clones fresh\n`,
    stderr: '',
  });
  for (const facts of [target, { ...target, state: 'unknown' }, { machine_id: 'm1', state: 'claimed' }, {}]) {
    reply.body = JSON.stringify({ ...accepted, ...facts });
    assert.deepEqual(await submit(), { code: 0, stdout: line, stderr: '' });
  }
  reply = { status: 409, body: '{"code":"CORE-409","detail":"not claimable"}' };
  const refused = await submit();
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /CORE-409: w was not submitted.*not claimable/);
  reply = { status: 403, body: '{"code":"CORE-403","detail":"project polyforge is deactivated: it is read-only, restore it first (pf projects restore polyforge)","extra":{"reason":"PROJECT_DEACTIVATED"}}' };
  assert.deepEqual(await submit(), {
    code: 1,
    stdout: '',
    stderr: 'pf: CORE-403: w was not submitted — aihub refused the claim; nothing stays queued: project polyforge is deactivated: it is read-only, restore it first (pf projects restore polyforge)\n',
  });
});

test('submit posts claim with the work item id and prints its slug in human output', async t => {
  const claimBody = JSON.stringify({
    accepted: true, work_item_id: 'wi_abc', state: 'claimed', machine_id: 'm-place',
    capsule_path: '/ws/capsules/pf-42', missing_repos: ['ra', 'rb'],
  });
  const wiBody = JSON.stringify({
    id: 'wi_abc', slug: 'pf-42', status: 'ready', bundle_name: 'develop',
    content: '## Acceptance\n\n- AC1 ok\n\n## 分析\n\n- ok\n',
  });
  const station = await fakeStation({
    'GET /workflow/status': { body: '{"runs":[]}' },
    'GET /aihub/api/v1/work-items/wi_abc': { body: wiBody },
    'POST /jobs/wi_abc/claim': { body: claimBody },
  });
  t.after(() => station.close());
  assert.deepEqual(await runPf(['submit', 'wi_abc'], { PF_PROFILE: 'blue', PF_DAEMON_SOCKET: station.socket, ...inSession }), {
    code: 0,
    stdout: 'submitted pf-42 (accepted by the local daemon)\nplacement: claimed by machine m-place, capsule /ws/capsules/pf-42\nwarning: no local clone under .repo/ for repo(s) ra, rb — the claim clones fresh\n',
    stderr: '',
  });
  assert.deepEqual(
    station.seen.map(r => `${r.method} ${r.path}`),
    ['GET /workflow/status', 'GET /aihub/api/v1/work-items/wi_abc', 'POST /jobs/wi_abc/claim'],
  );
});

test('work starts from a session only: the command asks before it changes anything', async t => {
  let unknown = false;
  const station = await fakeStation(req => req.path === '/workflow/status' && unknown
    ? { status: 403, body: '{"code":"AUTH-403","detail":"Invalid station session marker."}' } : { body: '{"runs":[]}' });
  t.after(() => station.close());
  const verbs = [['submit', 'w'], ['submit', 'w', '--session'], ['submit', 'w', '--adopt-capsule', 'chain.bundle'], ['workflow', 'start', 'note']];
  const asked = async (env: Record<string, string>) => {
    for (const argv of verbs) {
      const { code, stderr } = await runPf(argv, { PF_PROFILE: 'blue', PF_DAEMON_SOCKET: station.socket, ...env });
      assert.equal(code, 1);
      assert.match(stderr, /DAEMON-403: .*在会话里让它开，或者到页面上点。/, argv.join(' '));
    }
  };
  for (const env of [{}, { PF_STATION_SESSION: 'terminal' }, { ...inSession, PF_WI_ID: 'wi_1' }, { ...inSession, PF_BUTLER_TOKEN: 'b' }]) await asked(env as Record<string, string>);
  assert.deepEqual(station.seen, []);
  unknown = true;
  await asked(inSession);
  assert.deepEqual([...new Set(station.seen.map(({ path }) => path))], ['/workflow/status']);
});
