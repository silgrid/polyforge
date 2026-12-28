// carries: packages/execution/src/station/views.ts packages/hub/src/cells/heartbeat.ts apps/station/src/faces/butler.ts packages/session/src/service/sharing.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sharingHost } from '../sharing-host.ts';

test("a heartbeat says whether each ticket's butler is public: as the host, or as set for that ticket", { timeout: 120_000 }, async t => {
  const host = await sharingHost(t, ['wi_one', 'wi_two']);
  const soon = { timeout: 30_000 };
  let { station, services, page } = await host.start();
  const told = () => Object.fromEntries(host.beats().at(-1)?.live?.jobs?.map(job => [job.wi, job.public === true]) ?? []);
  const reads = (want: Record<string, boolean>) => t.waitFor(() => assert.deepEqual(told(), want), soon);
  const butler = async (wi: string) => {
    const { rows } = (await page<{ rows: { ticket?: { sessionId?: string; state: string; public: boolean } }[] }>('GET', `/api/butler?wi=${wi}`)).body;
    return rows.find(row => row.ticket)!.ticket!;
  };
  const up = (wi: string) => t.waitFor(async () => {
    const row = await butler(wi);
    assert.equal(row.state, 'running');
    return row.sessionId!;
  }, soon);
  for (const wi of ['wi_one', 'wi_two']) await services.hub('default').tools.call({ kind: 'user' }, '/run/start', { wi });
  const first = await up('wi_one');
  await up('wi_two');
  await reads({ wi_one: true, wi_two: true });

  const beats = host.beats().length;
  assert.equal((await page('PATCH', `/api/sessions/${first}`, { public: false })).status, 200);
  assert.deepEqual([(await butler('wi_one')).public, (await butler('wi_two')).public], [false, true]);
  await reads({ wi_one: false, wi_two: true });
  assert.equal(host.beats().length, beats + 1);

  await page('POST', '/api/settings/config', { kind: 'session-sharing', public: false });
  assert.deepEqual([(await butler('wi_one')).public, (await butler('wi_two')).public], [false, false]);
  await page('PATCH', `/api/sessions/${first}`, { public: true });
  await reads({ wi_one: true, wi_two: false });

  await services.hub('default').projects.rowFor('demo', 'wi_one')!.restart();
  const row = services.hub('default').projects.rowFor('demo', 'wi_one')!;
  const next = await services.sessions.start({ kind: 'user' }, { harness: 'pi', cwd: host.workspace,
    butler: { cell: 'default', project: 'demo', wi: 'wi_one', generation: row.view().generation + 1 },
    profile: { kind: 'interactive', env: { PF_BUTLER_TOKEN: 'fixture' } } });
  assert.equal(next.public, true);
  await station.close();

  ({ station, services, page } = await host.start());
  await up('wi_one');
  assert.deepEqual([(await butler('wi_one')).public, (await butler('wi_two')).public], [true, false]);
  await reads({ wi_one: true, wi_two: false });
});
