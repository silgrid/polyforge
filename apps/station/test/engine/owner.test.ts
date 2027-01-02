import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { formatLane } from '@polyforge/workflow/host';
import { butlerAddress } from '@polyforge/messaging';
import type { Connection } from '@polyforge/execution';
import { executionPages } from '../../src/faces/execution.ts';
import { signedIn } from '../faces/accounts-page.ts';
import { Readable } from 'node:stream';
import { readConfig } from '@polyforge/settings/host';
import { recordingHub } from '../../../../test/ts/hub.mts';
import { parseEngineArgs } from '../../src/engine/index.ts';
import { production } from '../../src/production.ts';
import { letGo } from './let-go.ts';
import { eventually } from '../../../../test/fixtures/teardown.ts';

test('submit, start, park and answer keep the same ticket, dispatch and watch cursor', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'owner-answer-'));
  const config = join(root, 'config.toml');
  const factory = join(root, 'lanes');
  const remote = join(root, 'remote');
  const bare = join(remote, 'wi_local.git');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
  git('init', '--quiet', '--bare', '--initial-branch=main', bare);
  git('--git-dir', bare, 'config', 'receive.shallowUpdate', 'true');
  const source = join(root, 'source');
  git('init', '--quiet', '--initial-branch=main', source);
  const commit = (dir: string) => git('-C', dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'work');
  await writeFile(join(source, 'tracked'), 'base');
  git('-C', source, 'add', '.');
  commit(source);
  const item = { id: 'wi_local', project: 'demo', slug: 'demo#1', bundle_name: 'sample', seq: 1, status: 'ready', goal: 'test' };
  const comment = Promise.withResolvers<string>();
  let lost = false, failClaim = false, held = true, clean = false, paused = false, refuseCancel = true;
  let sessionId = '';
  const hub = await recordingHub(t, ({ uri, body, method }) => {
    const json = (data: unknown, status = 200) => ({ status, body: JSON.stringify(data) });
    const req = body.length ? JSON.parse(body.toString()) : {};
    if (uri.includes('/ready-queue')) return json({ items: [{ ...item, held_by: held ? 'component demo:core is taken by demo#9 (running)' : '' }] });
    if (uri.endsWith('/projects/demo')) return json({ repos: [{ name: 'present' }, { name: 'missing' }] });
    if (uri.endsWith('/claim') && failClaim) return json({ code: 'CORE-500', detail: 'down' }, 500);
    if (uri.endsWith('/claim')) {
      sessionId = req.session_id ?? '';
      return json({ claim: { repos: [{ name: 'present', url: source }] }, work_item: { ...item, lane_pin: req.lane_pin } });
    }
    if (uri.endsWith('/cancel')) {
      if (refuseCancel) return json({ code: 'CORE-409', detail: 'not canceled' }, 409);
      item.status = 'canceled';
      sessionId = '';
      return json(item);
    }
    if (method === 'PATCH' && req.clean_pause === false) clean = false;
    if (uri.endsWith('/resume-parked')) item.status = req.to;
    if (uri.endsWith('/session-end')) {
      if (item.status === 'canceled') return json({ code: 'CORE-403', detail: 'released session' }, 403);
      item.status = req.status;
      paused = req.status === 'paused';
      clean = req.clean_pause === true;
      if (req.status !== 'paused' && req.status !== 'wrapping') sessionId = '';
      return json({});
    }
    if (uri.endsWith('/session-verify')) {
      const matches = !lost && sessionId !== '' && req.session_id === sessionId;
      return json({ matches, status: paused ? 'paused' : 'running', clean_pause: clean,
        current_fingerprint: '0123456789abcdef' });
    }
    if (uri.endsWith('/session-attach')) {
      if (lost || sessionId === '' || req.session_id !== sessionId) {
        return json({
          code: 'CORE-403', detail: 'session does not match the current holder',
          extra: { reason: 'STALE_SESSION' },
        }, 403);
      }
      if (!paused || clean) {
        return json({
          code: 'CORE-409', detail: 'attach requires a paused, non-clean-paused work item',
          extra: { reason: 'NOT_ATTACHABLE' },
        }, 409);
      }
      paused = false;
      item.status = 'running';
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
  await mkdir(join(factory, 'checked'));
  await writeFile(join(factory, 'checked', 'LANE.md'), formatLane({ format: 1, lane: 'checked', summary: 'fixture', acceptance: 'required',
    steps: [{ id: 'work', run: 'session', brief: 'work.md' }] }, 'body'));
  await writeFile(join(factory, 'checked', 'work.md'), 'step');
  await writeFile(config, `[hub.default]\nserver = "${hub.url}"\napi_key = "fixture"\n[workspace."${root}"]\nname = "ws"\nproject.demo.hub = "default"\n`, { mode: 0o600 });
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
  await mkdir(join(root, '.repo/present/.git'), { recursive: true });
  const elsewhere = async (change: object, status: number) => {
    const before = { ...item };
    Object.assign(item, { status: 'parked' }, change);
    try { return await call('/jobs/wi_local/answer', { answer_text: 'go on', answered_by: 'usr_root' }, status); }
    finally { for (const key of Object.keys(change)) delete (item as Record<string, unknown>)[key]; Object.assign(item, before); }
  };
  assert.equal((await elsewhere({ lane_pin: { name: 'sample', source: 'factory', version: 9, hash: 'gone' } }, 414)).code, 'DAEMON-414');
  assert.match((await elsewhere({ bundle_name: 'checked', content: 'no acceptance' }, 400)).detail, /missing acceptance/);
  assert.equal((await elsewhere({}, 409)).extra.reason, 'WAKE_BY_CLAIM');
  const queued = await call('/jobs/demo%231/claim', {});
  assert.equal(queued.work_item_id, item.id);
  assert.equal(queued.machine_id, 'fixture');
  assert.equal(queued.capsule_path, join(root, 'capsules/demo-1'));
  assert.deepEqual(queued.missing_repos, ['missing']);
  assert.equal(queued.state, 'queued');
  assert.match(queued.queued_reason, /demo#9/);
  assert.equal(hub.seen.some(r => r.uri.endsWith('/claim')), false);
  await call('/jobs/wi_local/resume-paused', {}, 404);
  await call('/jobs/wi_local/wrap', {}, 404);
  await call('/jobs/wi_local/overrides', undefined, 404);
  assert.equal((await call('/jobs/wi_local/answer', { answer_text: 'wait', answered_by: 'usr_root' }, 409)).extra.reason, 'WAKE_BY_CLAIM');
  held = false;
  const engineHub = station.services.hub('default') as Connection;
  await engineHub.projects.rowFor('demo')!.driver.refresh();
  await t.waitFor(() => assert.equal(engineHub.guard.get(item.id).status, 'active'), { timeout: 20_000 });
  const run = await call('/run/show', { wi: item.id });
  const expect = { step: run.step, round: run.round };
  const parked = await call('/run/decide', { wi: item.id, expect, action: 'park', why: 'owner choice', question: 'next?' });
  assert.equal(parked.run.status, 'needs_owner');
  assert.match(await comment.promise, /ledgerSeq=2/);
  const scope = { hub: 'default', project: 'demo' }, address = butlerAddress(scope);
  const mail = station.services.mailbox.for({ kind: 'butler' }, scope);
  await call('/jobs/demo%231/answer', { answer_text: 'try again', other: true }, 400);
  for (const answered_by of [undefined, ' ', 42]) await call('/jobs/demo%231/answer', { answer_text: 'try again', answered_by }, 400);
  const again = { answer_text: 'try again', answered_by: 'usr_root' }, asking = await call('/jobs/demo%231/answer', again);
  assert.deepEqual([asking.status, asking.park, asking.delivered], ['parked', undefined, false]);
  const answer = await call('/jobs/demo%231/answer', { ...again, wake: asking.wake });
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
  await call('/jobs/wi_local/answer', { ...input, wake: door.wake }, 409);
  assert.equal(hub.seen.filter(r => r.uri.endsWith('/session-attach')).length, 1);
  const words = (await mail.inbox(address)).length;
  assert.deepEqual(await call('/jobs/wi_local/resume-paused', {}), { resumed: true, work_item_id: item.id, outcome: 'attached' });
  assert.equal(clean, false);
  assert.equal((await call('/run/show', { wi: item.id })).status, 'active');
  assert.equal(hub.seen.filter(r => r.uri.endsWith('/session-attach')).length, 2);
  assert.equal((await mail.inbox(address)).length, words);
  await call('/jobs/wi_local/pause', {});
  assert.equal(clean, true);
  assert.equal((await mail.inbox(address)).some(m => m.text === input.answer_text), false);
  clean = false;
  await call('/jobs/wi_local/answer', { ...input, wake: door.wake }, 409);
  const { wake } = await call('/jobs/wi_local/answer', input), resumed = await call('/jobs/wi_local/answer', { ...input, wake });
  assert.equal(resumed.status, 'recorded');
  assert.equal((await mail.inbox(address)).filter(m => m.text === input.answer_text).length, 1);
  assert.equal(hub.seen.filter(r => r.uri.endsWith('/session-attach')).length, 3);

  await call('/jobs/wi_local/pause', {});
  assert.equal(clean, true);
  await station.close();
  clean = false;
  station = createStation();
  await station.start();
  engine = station.engine();
  assert.equal((await call('/run/show', { wi: item.id })).status, 'active');
  assert.equal(hub.seen.filter(r => r.uri.endsWith('/session-attach')).length, 4);

  const park = (why: string, question: string) => {
    const { step, round } = station.services.hub('default').guard.get(item.id);
    return call('/run/decide', { wi: item.id, action: 'park', why, question, expect: { step, round } });
  };
  const stopped = async (why: string) => {
    const decided = await park(why, 'repaired?');
    const [asked] = await station.services.mailbox.questions(scope, item.id);
    await station.services.mailbox.for({ kind: 'user' }, scope).ack('owner', asked!.id);
    await letGo(station.services.hub('default') as Connection, item.id);
    return decided;
  };
  const live = () => station.services.hub('default').activityRows().map(row => row.wi);
  const dir = queued.capsule_path;
  const repo = join(dir, 'repos/present');
  await writeFile(join(repo, 'tracked'), 'committed');
  git('-C', repo, 'add', '.');
  commit(repo);
  const head = git('-C', repo, 'rev-parse', 'HEAD');
  await writeFile(join(repo, 'tracked'), 'uncommitted');
  await writeFile(join(repo, 'untracked'), 'new');
  const before = await stopped('env: repair the build cache');
  assert.equal(item.status, 'parked');
  assert.deepEqual(live(), []);
  assert.equal(git('--git-dir', bare, 'rev-parse', 'refs/pf-task/present'), head);
  assert.equal(git('--git-dir', bare, 'rev-parse', 'refs/pf-wip/present^'), head);
  await writeFile(join(dir, 'local-only'), 'keep');
  await station.close();
  station = createStation();
  await station.start();
  engine = station.engine();
  assert.deepEqual(live(), []);
  assert.equal((await call('/run/show', { wi: item.id })).seq, before.run.seq);
  const box = station.services.mailbox.for({ kind: 'butler' }, scope);
  const late = await box.send(address, 'owner', { ref: { wi: item.id }, text: 'repair in progress?' });
  await call('/msg/ack', { project: scope.project, id: late.id, reply: 'not yet' });
  assert.equal((await box.inbox(address)).at(-1)?.text, 'not yet');
  assert.equal((await call('/run/show', { wi: item.id })).status, 'needs_owner');
  const door2 = await call('/jobs/wi_local/answer', input);
  assert.equal(door2.park, 'parked');
  await call('/jobs/wi_local/resume-paused', {}, 409);
  await call('/jobs/wi_local/answer', { ...input, wake: door2.wake }, 409);
  const claims = () => hub.seen.filter(r => r.uri.endsWith('/claim')).map(r => JSON.parse(r.body.toString()).session_id);
  const issued = claims().length;
  const replies = (text = input.answer_text) => box.inbox(address).then(rows => rows.filter(m => m.text === text));
  assert.equal((await replies()).length, 1);
  item.status = 'ready';
  const continued = await call('/jobs/wi_local/answer', { ...input, wake: door2.wake });
  assert.equal(continued.status, 'recorded');
  assert.equal((await replies()).at(-1)?.id, continued.id);
  const started = () => t.waitFor(() => assert.deepEqual(live(), [item.id]), { timeout: 10_000 });
  await started();
  assert.equal(git('-C', repo, 'rev-parse', 'HEAD'), head);
  assert.equal(await readFile(join(repo, 'tracked'), 'utf8'), 'uncommitted');
  assert.equal(await readFile(join(repo, 'untracked'), 'utf8'), 'new');
  assert.equal(git('-C', repo, 'diff', '--cached', '--name-only'), '');
  assert.ok(claims().length > issued);
  assert.notEqual(claims().at(-1), claims()[0]);
  const old = (await readdir(join(dir, '..'))).find(name => name.startsWith('demo-1.quarantined.'));
  assert.ok(old);
  assert.equal(await readFile(join(dir, '..', old, 'local-only'), 'utf8'), 'keep');
  assert.ok(!(await readdir(dir)).includes('local-only'));
  assert.equal((await call('/run/show', { wi: item.id })).seq, before.run.seq + 1);
  assert.equal(hub.seen.filter(r => r.uri.endsWith('/session-attach')).length, 4);

  const route = signedIn(executionPages(station.services, { lanes: {} as never }));
  const page = async (id: string, reply: string) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ id, reply }))]), { method: 'POST', url: '/api/inbox/ack',
      headers: { origin: 'https://host.test', 'content-type': 'application/json' } });
    const answer: { status: number; body: any } = { status: 0, body: {} };
    const res = { writeHead(status: number) { answer.status = status; return res; }, setHeader() {}, end(text: string) { answer.body = JSON.parse(text); } };
    await route(req as never, res as never, new URL('https://host.test/api/inbox/ack'), { token: 't', verify() {}, origin: new URL('https://host.test') });
    return answer;
  };
  for (const stop of [() => call('/jobs/wi_local/pause', {}), () => stopped('env: repair it again')]) {
    await stop();
    assert.equal((await call('/run/show', { wi: item.id })).status, 'needs_owner');
    const { status, body } = await page(item.id, '放行');
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal((await station.services.mailbox.ownerMessage(scope, body.id))?.text, '放行', 'it has a message id a release can quote');
    await started();
    assert.equal((await call('/run/show', { wi: item.id })).status, 'active');
  }
  for (const stop of [() => call('/jobs/wi_local/pause', {}), () => stopped('env: and again')]) {
    await stop();
    const ask = await box.send(address, 'owner', { ref: { wi: item.id }, text: '接着做吗？' });
    const { status, body } = await page(ask.id, '接着做');
    assert.deepEqual([status, body.id], [200, `reply:${ask.id}`]);
    await started();
    assert.equal((await call('/run/show', { wi: item.id })).status, 'active');
    assert.equal((await replies('接着做')).at(-1)?.id, `reply:${ask.id}`);
    assert.deepEqual(await station.services.mailbox.questions(scope, item.id), []);
  }
  const forged = await engine!.router.dispatch({ method: 'POST', path: '/jobs/wi_local/answer', body: Buffer.from(JSON.stringify({ answer_text: '放行', answered_by: 'owner' })) },
    { kind: 'butler', claims: { kind: 'butler', cell: 'default', project: 'demo', wi: item.id, step: '', round: 0, session: 'x', spawnN: 1 } });
  assert.equal(forged.status, 403, 'a butler cannot write the words that waive its own checks');
  const early = await page(item.id, '再说一句');
  assert.deepEqual([early.status, early.body], [409, { error: '这张工单没在等你，没有发出' }]);
  assert.equal((await page('wi_unknown', '放行')).status, 404);
  await stopped('env: the hub is down');
  failClaim = true;
  assert.equal((await page(item.id, '再来')).status, 200, 'the words are kept whether or not the start succeeds');
  await t.waitFor(() => assert.throws(() => (station.services.hub('default') as Connection).guard.get(item.id), /not open/), { timeout: 20_000 });
  const between = await page(item.id, '再来');
  assert.deepEqual([between.status, between.body], [409, { error: '这张工单正在重新启动，这句没有发出' }]);
  failClaim = false;
  station.services.hub('default').retryClaimed!(item.id);
  await started();
  await eventually(async () => assert.equal((await readFile(join(dir, 'owner-answers.jsonl'), 'utf8')).split('再来').length, 2));

  const human = station.services.mailbox.local({ kind: 'user' });
  const waiting = await human.send({ to: address, text: 'still there?', ref: { wi: item.id }, scope });
  assert.equal(waiting.state, 'pending');
  await box.send(address, 'owner', { ref: { wi: item.id }, text: 'open?' });
  lost = true;
  await (station.services.hub('default') as Connection).verify();
  assert.equal((await human.status(waiting.id)).reason, 'ticket-ended');
  assert.deepEqual(await station.services.mailbox.questions(scope, item.id), []);
  lost = false;
  item.status = 'ready';
  await (station.services.hub('default') as Connection).tools.call({ kind: 'user' }, '/run/start', { wi: item.id });

  await park('question: waiting for a reply', 'next?');
  assert.equal(item.status, 'paused');
  await call('/jobs/wi_local/cancel', {}, 409);
  assert.deepEqual(live(), [item.id]);
  refuseCancel = false;
  const ends = () => hub.seen.filter(r => r.uri.endsWith('/session-end')).length;
  const count = ends();
  assert.equal((await call('/jobs/wi_local/cancel', {})).status, 'canceled');
  assert.equal(ends(), count);
  assert.deepEqual(live(), []);
  assert.equal((await call('/run/show', { wi: item.id })).status, 'fail');
});
