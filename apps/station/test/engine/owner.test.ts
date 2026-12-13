import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { formatLane } from '@polyforge/workflow';
import { butlerAddress } from '@polyforge/messaging';
import { readConfig } from '@polyforge/settings/service';
import { recordingHub } from '../../../../test/ts/hub.mts';
import { parseEngineArgs } from '../../src/engine/index.ts';
import { production } from '../../src/production.ts';

test('submit, start, park and answer keep the same ticket, dispatch and watch cursor', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'owner-answer-'));
  const config = join(root, 'cli.toml');
  const factory = join(root, 'lanes');
  const remote = join(root, 'remote');
  const bare = join(remote, 'wi_local.git');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
  git('init', '--quiet', '--bare', '--initial-branch=main', bare);
  const item = { id: 'wi_local', project: 'demo', slug: 'demo#1', bundle_name: 'sample', seq: 1, status: 'ready', goal: 'test' };
  const comment = Promise.withResolvers<string>();
  let held = true, clean = false, paused = false;
  const hub = await recordingHub(t, ({ uri, body }) => {
    const json = (data: unknown, status = 200) => ({ status, body: JSON.stringify(data) });
    const req = body.length ? JSON.parse(body.toString()) : {};
    if (uri.includes('/ready-queue')) return json({ items: [{ ...item, held_by: held ? 'component taken by another ticket' : '' }] });
    if (uri.endsWith('/projects/demo')) return json({ repos: [{ name: 'present' }, { name: 'missing' }] });
    if (uri.endsWith('/claim')) return json({ claim: { repos: [] }, work_item: { ...item, lane_pin: req.lane_pin } });
    if (uri.endsWith('/session-end')) {
      paused = req.status === 'paused';
      clean = req.clean_pause === true;
      return json({});
    }
    if (uri.endsWith('/session-verify')) return json({ matches: true, status: paused ? 'paused' : 'running', clean_pause: clean,
      current_fingerprint: '0123456789abcdef' });
    if (uri.endsWith('/session-attach')) {
      paused = false;
      return json({ claim: {}, work_item: item });
    }
    if (uri.endsWith('/comments')) { comment.resolve(req.body); return json({}); }
    if (uri.endsWith('/attrs')) {
      const value = req.value;
      if (req.key === 'current_step' && (!value?.step || !value.machine || !value.since || Object.keys(value).length !== 3)) return json({ code: 'CORE-400', detail: 'invalid current_step' }, 400);
      return json(item);
    }
    if (uri.includes('/work-items/')) return json(item);
    return json({ items: [], machines: [] });
  });
  await mkdir(join(factory, 'sample'), { recursive: true });
  await writeFile(join(factory, 'sample', 'LANE.md'), formatLane({ format: 1, lane: 'sample', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'work', run: 'session', brief: 'work.md' }] }, 'body'));
  await writeFile(join(factory, 'sample', 'work.md'), 'step');
  await writeFile(config, `server = "${hub.url}"\napi_key = "fixture"\n[workspace."${root}"]\nprojects = ["demo"]\n`, { mode: 0o600 });
  const launch = parseEngineArgs(['--config', config, '--workflows-dir', factory, '--data-dir', join(root, 'data'), '--socket', join(root, 'station.sock'),
    '--machine-id', 'fixture', '--git-remote-base', remote, '--heartbeat-every', '0']);
  const logs: string[] = [];
  const createStation = () => production(readConfig({ PF_STATION_STATE: join(root, 'state'), PF_STATION_PASSWORD: 'fixture',
    PF_STATION_ORIGIN: 'https://host.test', PF_STATION_WORKSPACE: root }), launch,
    { env: { HOME: root, PATH: process.env.PATH }, home: root, cwd: root, log: line => logs.push(line) });
  let station = createStation();
  t.after(async () => { await station.close(); await rm(root, { recursive: true, force: true }); });
  await station.start();
  let engine = station.engine();
  assert.ok(engine, logs.join('\n'));
  async function call(path: string, body?: unknown, status = 200) {
    const res = await engine!.router.dispatch({ method: body ? 'POST' : 'GET', path, body: body ? Buffer.from(JSON.stringify(body)) : null }, { kind: 'user', profile: 'default' });
    const doc = JSON.parse(Buffer.from(res.body).toString());
    assert.equal(res.status, status, `${path}: ${doc.detail ?? ''}`);
    return doc;
  }
  const refused = await call('/jobs/demo%231/claim', {}, 409);
  assert.equal(refused.extra.reason, 'CLAIM_HELD');
  held = false;
  await mkdir(join(root, '.repo/present/.git'), { recursive: true });
  const queued = await call('/jobs/demo%231/claim', {});
  assert.equal(queued.work_item_id, item.id);
  assert.equal(queued.machine_id, 'fixture');
  assert.equal(queued.capsule_path, join(root, 'data/cells/default/capsules', item.id));
  assert.deepEqual(queued.missing_repos, ['missing']);
  assert.equal(queued.state, 'queued');
  assert.equal(hub.seen.some(r => r.uri.endsWith('/claim')), false);
  await call('/jobs/wi_local/resume-paused', {}, 404);
  await call('/jobs/wi_local/wrap', {}, 404);
  await call('/jobs/wi_local/overrides', undefined, 404);
  assert.equal((await call('/jobs/wi_local/answer', { answer_text: 'wait', answered_by: 'usr_root' }, 409)).extra.reason, 'WAKE_BY_CLAIM');
  const run = await call('/run/start', { wi: item.slug });
  const expect = { step: run.step, round: run.round };
  const parked = await call('/run/decide', { wi: item.id, expect, action: 'park', why: 'owner choice' });
  assert.equal(parked.run.status, 'needs_owner');
  assert.match(await comment.promise, /ledgerSeq=2/);
  const scope = { hub: 'default', project: 'demo' }, address = butlerAddress(scope);
  const mail = station.services.mailbox.for({ kind: 'butler' }, scope);
  await mail.send(address, 'owner', { ref: { wi: item.id }, text: 'next?' });
  await call('/jobs/demo%231/answer', { answer_text: 'try again', other: true }, 400);
  for (const answered_by of [undefined, ' ', 42]) await call('/jobs/demo%231/answer', { answer_text: 'try again', answered_by }, 400);
  const answer = await call('/jobs/demo%231/answer', { answer_text: 'try again', answered_by: 'usr_root' });
  assert.equal(answer.status, 'recorded');
  const [message] = await mail.inbox(address);
  assert.equal(message.text, 'try again');
  assert.equal(message.by, 'usr_root');
  assert.equal(message.id, answer.id);
  const view = await call('/jobs/demo%231/watch?after=2');
  assert.deepEqual(view.events.map((event: { kind: string }) => event.kind), ['run.resumed']);
  assert.equal(view.last_seq, 3);
  assert.equal(hub.seen.filter(r => r.uri.endsWith('/session-attach')).length, 1);
  assert.equal(hub.seen.filter(r => r.uri.endsWith('/comments')).length, 1);
  const refs = git('--git-dir', bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/').trim().split('\n');
  assert.ok(refs[0], 'the local capsule remote received the run');
  const saved = JSON.parse(git('--git-dir', bare, 'show', `${refs[0]}:run.json`));
  assert.equal(saved.wi, item.id);
  assert.equal(saved.seq, view.last_seq);

  await call('/jobs/wi_local/pause', {});
  assert.equal(clean, true);
  const retained = (await call('/status')).jobs.find((job: { work_item_id: string }) => job.work_item_id === item.id);
  assert.equal(retained.status, 'paused');
  assert.equal(retained.session_fingerprint, '0123456789abcdef');
  const input = { answer_text: 'continue', answered_by: 'usr_root' };
  const door = await call('/jobs/wi_local/answer', input);
  assert.equal(door.status, 'parked');
  assert.equal(door.park, 'paused');
  await call('/jobs/wi_local/answer', { ...input, wake: door.park }, 409);
  await call('/jobs/wi_local/resume-paused', {}, 409);
  assert.equal(hub.seen.filter(r => r.uri.endsWith('/session-attach')).length, 1);
  assert.equal((await mail.inbox(address)).some(m => m.text === input.answer_text), false);
  clean = false;
  const resumed = await call('/jobs/wi_local/answer', { ...input, wake: door.park });
  assert.equal(resumed.status, 'recorded');
  assert.equal((await mail.inbox(address)).filter(m => m.text === input.answer_text).length, 1);
  assert.equal(hub.seen.filter(r => r.uri.endsWith('/session-attach')).length, 2);

  await call('/jobs/wi_local/pause', {});
  assert.equal(clean, true);
  await station.close();
  clean = false;
  station = createStation();
  await station.start();
  engine = station.engine();
  assert.equal((await call('/run/show', { wi: item.id })).status, 'active');
  assert.equal(hub.seen.filter(r => r.uri.endsWith('/session-attach')).length, 3);
});
