import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { candidatePicks, TICKET_LANE_FIELDS } from '@polyforge/contract';
import { butlerHandbookParts } from '@polyforge/execution';
import { butlerAddress } from '@polyforge/messaging';
import { readConfig, readHandoverSettings } from '@polyforge/settings/host';
import { parseEngineArgs } from '../../src/engine/index.ts';
import { production } from '../../src/production.ts';
import { butlerPages } from '../../src/faces/butler.ts';
import { executionPages } from '../../src/faces/execution.ts';
import { signedIn } from './accounts-page.ts';
import { workflow } from '@polyforge/workflow/host';
import { recordingHub } from '../../../../test/ts/hub.mts';

test('candidatePicks reads a chain candidate as session picks', () => {
  assert.deepEqual(candidatePicks('pi:prov/model-a:high'), { harness: 'pi', model: 'prov/model-a', requested: { model: { provider: 'prov', id: 'model-a' }, effort: 'high' } });
  assert.deepEqual(candidatePicks('claude:claude-opus-5-5'), { harness: 'claude', model: 'claude-opus-5-5', requested: { model: { id: 'claude-opus-5-5' } } });
  assert.equal(candidatePicks('gpt:x'), undefined);
  assert.equal(candidatePicks('pi:'), undefined);
});

const caller = (route: ReturnType<typeof signedIn>) => async (method: string, path: string, body?: unknown, origin: string | null = 'https://host.test') => {
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []),
    { method, url: path, headers: { ...(origin ? { origin } : {}), 'content-type': 'application/json' } });
  const answer: { status: number; body: any } = { status: 0, body: {} };
  const res = { writeHead(status: number) { answer.status = status; return res; }, setHeader() {}, end(text: string) { answer.body = JSON.parse(text); } };
  assert.ok(await route(req as never, res as never, new URL(path, 'https://host.test'), { token: 't', verify() {}, origin: new URL('https://host.test') }));
  return answer;
};

test('each handover setting is saved alone, and a wrong one is refused', async t => {
  const state = mkdtempSync(join(tmpdir(), 'handover-settings-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const call = caller(signedIn(butlerPages({ hubs: new Map(), mailbox: { ownerInbox: () => [] } } as never, state, undefined as never)));
  const read = async () => {
    const { handoverThreshold, auto, messages, megabytes } = (await call('GET', '/api/butler')).body;
    return [handoverThreshold, auto, messages, megabytes];
  };
  assert.deepEqual(await read(), [600_000, true, 1800, 300]);
  for (const change of [{ handoverThreshold: 300_000 }, { auto: false }, { messages: 0 }, { megabytes: 50 }]) {
    const { since } = readHandoverSettings(state);
    await delay(2);
    assert.equal((await call('PUT', '/api/butler/settings', change)).status, 200);
    assert.equal(readHandoverSettings(state).since === since, 'handoverThreshold' in change, 'only a change of an ordinary session\'s lines counts');
  }
  assert.deepEqual(await read(), [300_000, false, 0, 50]);
  for (const wrong of [{}, { handoverThreshold: 0 }, { messages: 99 }, { megabytes: 1.5 }, { auto: 1 }, { since: 0 }]) {
    assert.equal((await call('PUT', '/api/butler/settings', wrong)).status, 400);
  }
  assert.deepEqual(await read(), [300_000, false, 0, 50]);
});

test('a station keeps project drivers, decisions and mailbox replies in their own hub across restarts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'butler-pages-'));
  const state = join(root, 'state'), factory = join(root, 'factory');
  mkdirSync(join(factory, '_butler'), { recursive: true });
  for (const part of ['common', 'ticket']) {
    writeFileSync(join(factory, '_butler', `${part}.md`), `# ${part} 手册\n${part} 规矩正文\n`);
  }
  const answer = { status: 200, body: '{}' };
  const defaultHub = await recordingHub(t, () => answer);
  const secondHub = await recordingHub(t, () => answer);
  let config = '';
  for (const [name, url, projects] of [['default', defaultHub.url, ['alpha', 'beta']], ['second', secondHub.url, ['alpha']]] as const) {
    const workspace = join(root, name);
    mkdirSync(workspace);
    config += `[hub.${name}]\nserver = "${url}"\napi_key = "fixture-${name}"\n[workspace."${workspace}"]\nname = "${name}"\n`;
    for (const project of projects) config += `project.${project}.hub = "${name}"\n`;
  }
  writeFileSync(join(root, 'config.toml'), config, { mode: 0o600 });
  const launch = parseEngineArgs(['--config', join(root, 'config.toml'), '--workflows-dir', factory, '--socket', join(root, 'station.sock'),
    '--data-dir', join(root, 'data'), '--machine-id', 'fixture', '--heartbeat-every', '0']);
  const logs: string[] = [];
  const create = () => production(readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'https://host.test',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: root }), launch,
    { cwd: root, home: root, env: { HOME: root, PATH: process.env.PATH }, log: line => logs.push(line) });
  const home = process.env.HOME;
  process.env.HOME = root;
  let station = create();
  t.after(async () => {
    await station.close();
    rmSync(root, { recursive: true, force: true });
    if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
  });
  await station.start();
  assert.ok(station.engine(), logs.join('\n'));
  const { services } = station;
  const a = services.hub('default'), b = services.hub('second');
  assert.notEqual(a.guard, b.guard);
  assert.equal(a.guard.slots, b.guard.slots);
  assert.deepEqual([...a.projects.rows.keys()].sort(), ['alpha', 'beta']);
  assert.deepEqual([...b.projects.rows.keys()], ['alpha']);
  const custom = join(root, 'data/custom-workflows');
  const { lanes, handbook } = workflow({ factory, custom, fields: TICKET_LANE_FIELDS, handbookParts: butlerHandbookParts });
  const route = signedIn({ ...butlerPages(services, state, handbook), ...executionPages(services, { lanes }) });
  const call = caller(route);
  const scope = { hub: 'default', project: 'alpha' }, address = butlerAddress(scope);
  const box = services.mailbox.for({ kind: 'butler' }, scope);
  const { id } = await box.send(address, 'owner', { text: '要继续吗？', options: [{ id: 'yes', label: '继续' }] });
  const listed = await call('GET', '/api/butler');
  assert.equal(listed.body.handoverThreshold, 600000);
  assert.equal(listed.body.rows.length, 3);
  assert.deepEqual(listed.body.rows.map((r: { pending: unknown[] }) => r.pending.length), [1, 0, 0]);
  assert.equal((await call('GET', '/api/inbox?for=owner')).body.length, 1);
  assert.equal((await call('POST', '/api/inbox/ack', { id }, null)).status, 403);
  assert.equal((await call('POST', '/api/inbox/ack', { id, reply: '继续' })).status, 200);
  assert.equal((await box.inbox(address))[0].text, '继续');
  assert.equal((await call('PUT', '/api/butler/settings', { handoverThreshold: 10 })).status, 400);
  assert.equal((await call('PUT', '/api/butler/settings', { handoverThreshold: 300000 })).status, 200);
  assert.equal((await call('GET', '/api/butler')).body.handoverThreshold, 300000);
  services.handbook = undefined;
  const at = { cell: 'default', project: 'alpha' };
  assert.equal((await call('PUT', '/api/butler/handbook', { ...at, part: 'other', text: 'x' })).status, 400);
  assert.equal((await call('PUT', '/api/butler/handbook', { ...at, part: 'memory', text: 'x' })).status, 400);
  const books: Record<string, string> = {};
  services.handbook = {
    read: async (pair: { project: string }) => books[pair.project] === undefined ? undefined : { text: books[pair.project]!, updatedAt: '2026-12-22T00:00:00Z' },
    write: async (pair: { project: string }, text: string) => { books[pair.project] = text; },
  } as unknown as typeof services.handbook;
  const initial = await call('GET', '/api/butler/handbook?cell=default&project=alpha');
  assert.equal(initial.status, 200);
  assert.deepEqual(Object.keys(initial.body).sort(), ['common', 'ticket', 'ticketMemory']);
  assert.deepEqual(initial.body.ticketMemory, { text: '' });
  const saved = await call('PUT', '/api/butler/handbook', { ...at, part: 'ticketMemory', text: '票管家规矩' });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.ticketMemory.text, '票管家规矩');
  assert.deepEqual(books, { alpha: '票管家规矩' });
  assert.deepEqual((await call('GET', '/api/butler/handbook?cell=default&project=beta')).body.ticketMemory, { text: '' });
  mkdirSync(join(custom, '_butler'), { recursive: true });
  writeFileSync(join(custom, '_butler', 'common.md'), 'common 新规矩');
  const second = (await call('GET', '/api/butler/handbook?cell=second&project=alpha')).body;
  assert.deepEqual([second.common, second.ticket], [{ text: 'common 新规矩' }, { text: '# ticket 手册\nticket 规矩正文\n' }]);
  for (const part of ['common', 'ticket', 'memory', 'project']) {
    assert.equal((await call('PUT', '/api/butler/handbook', { ...at, part, text: 'x' })).status, 400);
  }
  const header = { lane: 'sample', steps: [{ id: 'work', run: 'session' }] };
  for (const h of [a, b]) await h.guard.open('wi_1', { project: 'alpha', header }, {});
  const engine = station.engine()!;
  const other = await engine.router.dispatch({ method: 'GET', path: '/jobs/wi_1/watch?after=0' }, { kind: 'user', profile: 'second' });
  assert.equal(other.status, 200);
  assert.equal(JSON.parse(Buffer.from(other.body).toString()).known, true);
  const foreign = await engine.router.dispatch({ method: 'GET', path: '/jobs/wi_foreign/watch?after=0' }, { kind: 'user', profile: 'second' });
  assert.equal(foreign.status, 200);
  assert.deepEqual(JSON.parse(Buffer.from(foreign.body).toString()), { work_item: 'wi_foreign', known: false, events: [], last_seq: 0 });
  await b.guard.apply('wi_1', { kind: 'step.started', session: 'step-fixture', step: 'work' });
  assert.equal(b.activityRows()[0].step_started_at, b.guard.ledger('wi_1').at(-1)!.at);
  assert.equal(a.activityRows()[0].step_started_at, undefined);
  await a.guard.apply('wi_1', { kind: 'decision', action: 'park', why: 'test' }, a.guard.get('wi_1'));
  assert.equal(b.guard.get('wi_1').status, 'active');
  const read = (await call('GET', '/api/polyforge/runs/wi_1?hub=default&project=alpha')).body;
  assert.equal(read.ledger.length, 2);
  assert.equal('pipelines' in read, false);
  const { agents, butler } = a.guard.members('wi_1');
  assert.ok(agents.work && butler);
  assert.deepEqual(read.members, { agents, butler, woken: {}, quota: {}, waits: 0 });
  assert.equal((await call('GET', '/api/polyforge/runs/wi_1?hub=default&project=beta')).status, 404);
  const archived: string[] = [];
  for (let i = 0; i < 21; i++) {
    const session = services.sessions.store.create('pi', root, undefined,
      { kind: 'butler', butler: { cell: 'default', project: 'alpha', generation: 1, wi: `wi_ended_${i}`, book: 'a'.repeat(64) } });
    session.createdAt = i;
    services.sessions.store.update(session, { archived: true });
    archived.push(session.id);
  }
  const listedEnded = await call('GET', '/api/butler');
  const alphaRow = listedEnded.body.rows.find((item: { cell: string; project: string }) => item.cell === 'default' && item.project === 'alpha');
  assert.equal(alphaRow.ended.length, 20);
  assert.equal(alphaRow.ended.every((item: { wi: string; sessionId: string; harness: string; cwd: string }) =>
    item.wi && item.sessionId && item.harness === 'pi' && item.cwd === root), true);
  const queried = await call('GET', '/api/butler?wi=wi_ended_0');
  const queriedRow = queried.body.rows.find((item: { cell: string; project: string }) => item.cell === 'default' && item.project === 'alpha');
  assert.deepEqual(queriedRow.ended.map((item: { wi: string }) => item.wi), ['wi_ended_0']);
  assert.equal(queriedRow.ticket, undefined);
  await a.guard.open('wi_ticket', { project: 'alpha', header }, {});
  await a.guard.apply('wi_ticket', { kind: 'decision', action: 'park', why: 'ticket row' }, a.guard.get('wi_ticket'));
  a.projects.syncTicket(a.guard.get('wi_ticket'));
  const live = await call('GET', '/api/butler?wi=wi_ticket');
  const liveRow = live.body.rows.find((item: { cell: string; project: string }) => item.cell === 'default' && item.project === 'alpha');
  assert.equal(liveRow.ticket.wi, 'wi_ticket');
  assert.equal(liveRow.ticket.state, 'starting');
  assert.equal(liveRow.ended.length, 0);
  assert.deepEqual(Object.keys(alphaRow).sort(), ['cell', 'cwd', 'ended', 'pending', 'project']);
  assert.equal((await call('POST', '/api/butler/default/alpha/restart', {})).status, 404);
  assert.equal((await call('POST', '/api/butler/default/alpha/restart', { wi: 'wi_missing' })).status, 404);
  services.disabled = p => p === join(root, 'second');
  await services.reconcile();
  assert.equal(b.projects.rows.size, 0);
  await station.close();
  assert.equal(services.hubs.size, 0);
  station = create();
  await station.start();
  assert.ok(station.engine(), logs.join('\n'));
  assert.equal(station.services.hub('default').guard.get('wi_1').status, 'needs_owner');
  assert.equal(station.services.hub('second').guard.get('wi_1').status, 'active');
  assert.equal((await station.services.mailbox.for({ kind: 'user' }, scope).inbox('owner', { unread: true })).length, 0);
});

test('run snapshot reads frozen pipeline progress for valid, missing, invalid, oversize, and legacy lanes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'run-pipelines-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runs = new Map<string, { dir: string; run: Record<string, unknown> }>();
  const addRun = (wi: string, pipelines?: readonly Record<string, unknown>[]) => {
    const dir = join(root, wi);
    mkdirSync(dir, { recursive: true });
    runs.set(wi, {
      dir,
      run: {
        wi,
        step: 'build',
        round: 1,
        status: 'active',
        awaiting: 'session',
        lane: {
          project: 'alpha',
          header: {
            lane: 'demo',
            ...(pipelines ? { pipelines } : {}),
            steps: [{ id: 'build', run: 'session' }, { id: 'review', run: 'session' }],
          },
        },
      },
    });
    return dir;
  };
  const guard = {
    get: (wi: string) => {
      const found = runs.get(wi);
      if (!found) throw new Error(`Run not open: ${wi}`);
      return found.run;
    },
    ledger: () => [],
    members: () => ({ agents: {}, butler: 'agent:b@localhost', woken: {} }),
    dir: (wi: string) => runs.get(wi)!.dir,
  };
  const cell = { projects: { rows: new Map([['alpha', {}]]) }, guard, quotaOf: () => ({}) };
  const services = { hub: () => cell, hubs: new Map(), waitsFor: () => [] };
  const call = caller(signedIn(executionPages(services as never, { lanes: undefined as never })));

  const okDir = addRun('wi_ok', [{ steps: ['build', 'review'], concurrent: ['build'], progress: 'artifacts/build/units.json', label: '单元流水线' }]);
  mkdirSync(join(okDir, 'artifacts/build'), { recursive: true });
  writeFileSync(join(okDir, 'artifacts/build/units.json'), JSON.stringify({
    format: 1,
    units: [
      { id: 'u1', label: '单元 1', step: 'review', state: 'done', note: '已审过', repo: 'app', status: '通过', reviewed_commit: 'abc123' },
      { id: 'u2', step: 'review', state: 'done', note: '已合入', status: '已合入' },
      { id: 'u3', step: 'review', state: 'failed', note: '没审过', status: '没审过' },
      { id: 'u4', step: 'build', state: 'waiting', waiting_for: ['u1', 'u2'], status: '待做' },
    ],
  }));
  const okRes = await call('GET', '/api/polyforge/runs/wi_ok?hub=default&project=alpha');
  assert.equal(okRes.status, 200);
  assert.deepEqual(okRes.body.pipelines, [{
    progress: 'artifacts/build/units.json',
    label: '单元流水线',
    steps: ['build', 'review'],
    status: 'ok',
    units: [
      { id: 'u1', label: '单元 1', step: 'review', state: 'done', note: '已审过' },
      { id: 'u2', label: 'u2', step: 'review', state: 'done', note: '已合入' },
      { id: 'u3', label: 'u3', step: 'review', state: 'failed', note: '没审过' },
      { id: 'u4', label: 'u4', step: 'build', state: 'waiting', waiting_for: ['u1', 'u2'] },
    ],
  }]);

  addRun('wi_missing', [{ steps: ['build', 'review'], progress: 'artifacts/build/units.json' }]);
  const missingRes = await call('GET', '/api/polyforge/runs/wi_missing?hub=default&project=alpha');
  assert.equal(missingRes.status, 200);
  assert.deepEqual(missingRes.body.pipelines, [{
    progress: 'artifacts/build/units.json',
    steps: ['build', 'review'],
    status: 'missing',
  }]);

  const badJsonDir = addRun('wi_bad_json', [{ steps: ['build', 'review'], progress: 'artifacts/build/units.json' }]);
  mkdirSync(join(badJsonDir, 'artifacts/build'), { recursive: true });
  writeFileSync(join(badJsonDir, 'artifacts/build/units.json'), '{not-json');
  const badJsonRes = await call('GET', '/api/polyforge/runs/wi_bad_json?hub=default&project=alpha');
  assert.equal(badJsonRes.status, 200);
  assert.equal(badJsonRes.body.pipelines[0].status, 'invalid');
  assert.ok(typeof badJsonRes.body.pipelines[0].error === 'string' && badJsonRes.body.pipelines[0].error.length > 0);

  const badSchemaDir = addRun('wi_bad_schema', [{ steps: ['build', 'review'], progress: 'artifacts/build/units.json' }]);
  mkdirSync(join(badSchemaDir, 'artifacts/build'), { recursive: true });
  writeFileSync(join(badSchemaDir, 'artifacts/build/units.json'), JSON.stringify({
    format: 1,
    units: [{ id: 'u1', step: 'build', state: 'bogus' }],
  }));
  const badSchemaRes = await call('GET', '/api/polyforge/runs/wi_bad_schema?hub=default&project=alpha');
  assert.equal(badSchemaRes.status, 200);
  assert.equal(badSchemaRes.body.pipelines[0].status, 'invalid');
  assert.match(badSchemaRes.body.pipelines[0].error, /state/);

  const bigDir = addRun('wi_oversize', [{ steps: ['build', 'review'], progress: 'artifacts/build/units.json' }]);
  mkdirSync(join(bigDir, 'artifacts/build'), { recursive: true });
  writeFileSync(join(bigDir, 'artifacts/build/units.json'), 'x'.repeat(256 * 1024 + 1));
  const bigRes = await call('GET', '/api/polyforge/runs/wi_oversize?hub=default&project=alpha');
  assert.equal(bigRes.status, 200);
  assert.equal(bigRes.body.pipelines[0].status, 'invalid');
  assert.match(bigRes.body.pipelines[0].error, /256 KB/);

  const dirPath = addRun('wi_dir', [{ steps: ['build', 'review'], progress: 'artifacts/build' }]);
  mkdirSync(join(dirPath, 'artifacts/build'), { recursive: true });
  const dirRes = await call('GET', '/api/polyforge/runs/wi_dir?hub=default&project=alpha');
  assert.equal(dirRes.status, 200);
  assert.equal(dirRes.body.pipelines[0].status, 'invalid');
  assert.ok(dirRes.body.pipelines[0].error.length > 0);

  addRun('wi_escape', [{ steps: ['build', 'review'], progress: '../outside.json' }]);
  const escapeRes = await call('GET', '/api/polyforge/runs/wi_escape?hub=default&project=alpha');
  assert.equal(escapeRes.status, 200);
  assert.equal(escapeRes.body.pipelines[0].status, 'invalid');
  assert.ok(escapeRes.body.pipelines[0].error.length > 0);

  const outsideDir = join(root, 'outside');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'units.json'), JSON.stringify({ format: 1, units: [] }));
  const symDir = addRun('wi_symlink', [{ steps: ['build', 'review'], progress: 'artifacts/link/units.json' }]);
  mkdirSync(join(symDir, 'artifacts'), { recursive: true });
  symlinkSync(outsideDir, join(symDir, 'artifacts/link'));
  const symRes = await call('GET', '/api/polyforge/runs/wi_symlink?hub=default&project=alpha');
  assert.equal(symRes.status, 200);
  assert.equal(symRes.body.pipelines[0].status, 'invalid');

  const dotdotDir = addRun('wi_dotdot_name', [{ steps: ['build', 'review'], progress: '..u' }]);
  writeFileSync(join(dotdotDir, '..u'), JSON.stringify({ format: 1, units: [] }));
  const dotdotRes = await call('GET', '/api/polyforge/runs/wi_dotdot_name?hub=default&project=alpha');
  assert.equal(dotdotRes.status, 200);
  assert.equal(dotdotRes.body.pipelines[0].status, 'ok');

  const badUtf8Dir = addRun('wi_bad_utf8', [{ steps: ['build', 'review'], progress: 'artifacts/units.json' }]);
  mkdirSync(join(badUtf8Dir, 'artifacts'), { recursive: true });
  writeFileSync(
    join(badUtf8Dir, 'artifacts/units.json'),
    Buffer.concat([Buffer.from('{"format":1,"units":[{"id":"u'), Buffer.from([0xff]), Buffer.from('","step":"build","state":"running"}]}')]),
  );
  const badUtf8Res = await call('GET', '/api/polyforge/runs/wi_bad_utf8?hub=default&project=alpha');
  assert.equal(badUtf8Res.status, 200);
  assert.equal(badUtf8Res.body.pipelines[0].status, 'invalid');
  assert.match(badUtf8Res.body.pipelines[0].error, /UTF-8/);

  const fifoDir = addRun('wi_fifo', [{ steps: ['build', 'review'], progress: 'artifacts/pipe' }]);
  mkdirSync(join(fifoDir, 'artifacts'), { recursive: true });
  execFileSync('mkfifo', [join(fifoDir, 'artifacts/pipe')]);
  const fifoRes = await call('GET', '/api/polyforge/runs/wi_fifo?hub=default&project=alpha');
  assert.equal(fifoRes.status, 200);
  assert.equal(fifoRes.body.pipelines[0].status, 'invalid');

  addRun('wi_legacy');
  const legacyRes = await call('GET', '/api/polyforge/runs/wi_legacy?hub=default&project=alpha');
  assert.equal(legacyRes.status, 200);
  assert.equal('pipelines' in legacyRes.body, false);
});
