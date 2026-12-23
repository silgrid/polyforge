import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { candidatePicks } from '@polyforge/execution';
import { butlerAddress } from '@polyforge/messaging';
import { readConfig } from '@polyforge/settings/service';
import { parseEngineArgs } from '../../src/engine/index.ts';
import { production } from '../../src/production.ts';
import { butlerPages, projectButlerSessions } from '../../src/faces/butler.ts';
import { executionPages } from '../../src/faces/execution.ts';
import { signedIn } from './accounts-page.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';

test('candidatePicks reads a chain candidate as session picks', () => {
  assert.deepEqual(candidatePicks('pi:prov/model-a:high'), { harness: 'pi', model: 'prov/model-a', requested: { model: { provider: 'prov', id: 'model-a' }, effort: 'high' } });
  assert.deepEqual(candidatePicks('claude:claude-opus-5-5'), { harness: 'claude', model: 'claude-opus-5-5', requested: { model: { id: 'claude-opus-5-5' } } });
  assert.equal(candidatePicks('gpt:x'), undefined);
  assert.equal(candidatePicks('pi:'), undefined);
});

test('a station keeps project drivers, decisions and mailbox replies in their own hub across restarts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'butler-pages-'));
  const state = join(root, 'state'), factory = join(root, 'factory');
  mkdirSync(join(factory, '_butler'), { recursive: true });
  for (const part of ['common', 'project', 'ticket']) {
    writeFileSync(join(factory, '_butler', `${part}.md`), `# ${part} 手册\n${part} 规矩正文\n`);
  }
  const settingsReply = (uri: string) => {
    const match = /^\/api\/v1\/projects\/([^/]+)$/.exec(uri);
    if (!match) return { status: 200, body: '{}' };
    const name = match[1]!;
    return { status: 200, body: JSON.stringify({ id: name, name, status: 'active', settings: {}, settings_rev: 0 }) };
  };
  const defaultHub = await recordingHub(t, ({ uri }) => settingsReply(uri));
  const secondHub = await recordingHub(t, ({ uri }) => settingsReply(uri));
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
  const route = signedIn({ ...butlerPages(services, state), ...executionPages(services, factory, () => false) });
  const call = async (method: string, path: string, body?: unknown, origin: string | null = 'https://host.test') => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []),
      { method, url: path, headers: { ...(origin ? { origin } : {}), 'content-type': 'application/json' } });
    const answer: { status: number; body: any } = { status: 0, body: {} };
    const res = { writeHead(status: number) { answer.status = status; return res; }, setHeader() {}, end(text: string) { answer.body = JSON.parse(text); } };
    assert.ok(await route(req as never, res as never, new URL(path, 'https://host.test'), { token: 't', verify() {}, origin: new URL('https://host.test') }));
    return answer;
  };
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
  const books: Record<string, Record<string, string>> = { alpha: {}, beta: {} };
  const written: { project: string; role: string; text: string }[] = [];
  services.handbook = {
    read: async (pair: { project: string }, role: 'project' | 'ticket') =>
      books[pair.project]![role] === undefined ? undefined : { text: books[pair.project]![role]!, updatedAt: '2026-12-22T00:00:00Z' },
    write: async (pair: { project: string }, text: string, role: 'project' | 'ticket') => {
      books[pair.project]![role] = text;
      written.push({ project: pair.project, role, text });
    },
  } as unknown as typeof services.handbook;
  const initial = await call('GET', '/api/butler/handbook?cell=default&project=alpha');
  assert.equal(initial.status, 200);
  assert.deepEqual([initial.body.memory, initial.body.ticketMemory], [{ text: '' }, { text: '' }]);
  const savedProject = await call('PUT', '/api/butler/handbook', { ...at, part: 'memory', text: '项目管家规矩' });
  assert.equal(savedProject.status, 200);
  assert.equal(savedProject.body.memory.text, '项目管家规矩');
  assert.equal(savedProject.body.ticketMemory.text, '');
  const savedTicket = await call('PUT', '/api/butler/handbook', { ...at, part: 'ticketMemory', text: '票管家规矩' });
  assert.equal(savedTicket.status, 200);
  assert.equal(savedTicket.body.memory.text, '项目管家规矩');
  assert.equal(savedTicket.body.ticketMemory.text, '票管家规矩');
  assert.deepEqual(written, [
    { project: 'alpha', role: 'project', text: '项目管家规矩' },
    { project: 'alpha', role: 'ticket', text: '票管家规矩' },
  ]);
  const betaBook = await call('GET', '/api/butler/handbook?cell=default&project=beta');
  assert.deepEqual([betaBook.body.memory, betaBook.body.ticketMemory], [{ text: '' }, { text: '' }]);
  for (const part of ['common', 'project', 'ticket']) {
    const saved = await call('PUT', '/api/butler/handbook', { ...at, part, text: `${part} 新规矩` });
    assert.equal(saved.status, 200);
    assert.equal(saved.body[part].text, `${part} 新规矩`);
    const restored = await call('POST', '/api/butler/handbook/restore', { ...at, part });
    assert.equal(restored.status, 200);
    assert.match(restored.body[part].text, new RegExp(`${part} 规矩正文`));
  }
  assert.equal((await call('POST', '/api/butler/handbook/restore', { ...at, part: 'memory' })).status, 400);
  assert.equal((await call('POST', '/api/butler/handbook/restore', { ...at, part: 'ticketMemory' })).status, 400);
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
  assert.equal((await call('GET', '/api/polyforge/runs/wi_1?hub=default&project=alpha')).body.ledger.length, 2);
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
  const pastSession = (generation: number, harness: 'pi' | 'claude', model: { id: string; provider?: string }, text?: string) => {
    const session = services.sessions.store.create(harness, root, { requested: { model } },
      { kind: 'butler', butler: { cell: 'default', project: 'alpha', generation, book: 'd'.repeat(64) } });
    session.createdAt = generation * 1000;
    services.sessions.store.update(session, { archived: true });
    if (text !== undefined) {
      writeFileSync(join(state, 'sessions', session.id, 'history.jsonl'),
        `${JSON.stringify({ id: `h-${generation}`, message: { role: 'user', content: [{ type: 'text', text }] } })}\n`);
    }
    return session;
  };
  const newest = pastSession(41, 'claude', { id: 'claude-opus-5-5' }, 'newest');
  const older = pastSession(40, 'pi', { id: 'glm-5.3', provider: 'zai' }, 'older');
  const emptySession = pastSession(42, 'pi', { id: 'glm-5.3', provider: 'zai' });
  const listedHistory = await call('GET', '/api/butler');
  const historyRow = listedHistory.body.rows.find((item: { cell: string; project: string }) => item.cell === 'default' && item.project === 'alpha');
  assert.ok(Array.isArray(historyRow.sessions));
  assert.equal(historyRow.sessions.every((item: { generation: number }) => Number.isSafeInteger(item.generation)), true);
  assert.deepEqual(historyRow.sessions.map((item: { generation: number }) => item.generation),
    [...historyRow.sessions.map((item: { generation: number }) => item.generation)].sort((a, b) => b - a));
  const byId = new Map(historyRow.sessions.map((item: { sessionId: string }) => [item.sessionId, item]));
  assert.deepEqual(byId.get(newest.id), { generation: 41, sessionId: newest.id, harness: 'claude', model: 'claude-opus-5-5',
    startedAt: new Date(41000).toISOString() });
  assert.deepEqual(byId.get(older.id), { generation: 40, sessionId: older.id, harness: 'pi', model: 'zai/glm-5.3',
    startedAt: new Date(40000).toISOString() });
  assert.equal(byId.has(emptySession.id), false);
  assert.equal(historyRow.sessions.some((item: { generation: number }) => item.generation < 40), false);
  const withCurrent = projectButlerSessions(services.sessions.store, 'default', 'alpha', emptySession.id);
  assert.deepEqual(withCurrent.map((item: { generation: number }) => item.generation), [42, 41, 40]);
  const withTicket = projectButlerSessions(services.sessions.store, 'default', 'alpha', undefined);
  assert.equal(withTicket.some((item: { sessionId: string }) => item.sessionId === archived[0]), false);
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
