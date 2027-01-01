import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { api } from '@polyforge/contract/host';
import { AihubError, AihubTransportError } from '@polyforge/hub';
import type { Adapter } from '@polyforge/session/host';
import { TokenRegistry, Router } from '@polyforge/identity';
import { listenStation } from '../../src/faces/socket.ts';
import { executionRoutes } from '../../src/engine/routes.ts';
import { owner, type stationServices } from '../../src/services.ts';
import { wiredServices } from './wired.ts';
import { run, type Writer } from '@polyforge/pf/kernel';

class Sink implements Writer {
  chunks: Buffer[] = [];
  write(chunk: string | Uint8Array): boolean { this.chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk)); return true; }
  text(): string { return Buffer.concat(this.chunks).toString('utf8'); }
}

async function localCli(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'local-cli-'));
  const broken = new Set<string>();
  const adapter: Adapter = { available: async () => true, async start({ id }) {
    return { async prompt() { if (broken.has(id)) throw new Error('harness exited'); }, async deliver() {}, async abort() {}, close() {} };
  } };
  const services = wiredServices({ state: join(root, 'state'), workspace: root,
    adapters: { pi: adapter, claude: { ...adapter, async start() { throw new Error('no such binary'); } }, antigravity: adapter } });
  const a = await services.sessions.start(owner, { cwd: root, harness: 'pi' });
  const agy = await services.sessions.start(owner, { cwd: root, harness: 'antigravity' });
  const b = await services.sessions.start(owner, { cwd: root, harness: 'pi' });
  const stepSession = await services.sessions.start(owner, { cwd: root, harness: 'pi' });
  const targetSession = await services.sessions.start(owner, { cwd: root, harness: 'pi' });
  const butlerSession = await services.sessions.start(owner, { cwd: root, harness: 'pi',
    profile: { kind: 'interactive', env: { PF_BUTLER_TOKEN: 'fixture-token' } },
    butler: { cell: 'default', project: 'fixture', wi: 'wi_2', generation: 2 } });
  const ticketButlerSession = await services.sessions.start(owner, { cwd: root, harness: 'pi',
    profile: { kind: 'interactive', env: { PF_BUTLER_TOKEN: 'fixture-ticket-token' } },
    butler: { cell: 'default', project: 'fixture', generation: 1, wi: 'wi_1', book: 'a'.repeat(64) } });
  services.sessions.patch(owner, { id: a.id, name: 'Worker' });
  const { store } = services.sessions;
  for (const { id } of [agy, b]) store.update(store.sessions.get(id)!, { firstMessage: '帮我看看' });
  const runs = [
    { wi: 'wi_1', lane: { project: 'fixture' }, status: 'active', awaiting: 'session', session: stepSession.id, step: 'work', round: 1, seq: 2 },
    { wi: 'wi_2', lane: { project: 'fixture' }, status: 'active', awaiting: 'session', session: targetSession.id, step: 'work', round: 1, seq: 2 },
  ];
  const fixtureRows = new Map([['fixture', {}]]);
  const ticketRows = new Map([['wi_1', { view: () => ({ sessionId: ticketButlerSession.id }) }], ['wi_2', { view: () => ({ sessionId: butlerSession.id }) }]]);
  const membersOf = (wi: string) => ({ agents: { work: wi === 'wi_1' ? stepSession.id : targetSession.id }, butler: wi === 'wi_1' ? ticketButlerSession.id : butlerSession.id, woken: {} });
  services.hubs.set('default', {
    hub: 'default', machine: 'm-default',
    guard: { list: () => runs, alone: () => false,
      view: (id: string) => { const run = runs.find(row => row.session === id); return run ? { wi: run.wi, step: run.step, round: run.round, session: id } : undefined; },
      members: (wi: string) => membersOf(wi),
      ledger: () => [], placeOf: () => ({ project: 'fixture', open: true }),
    },
    projects: { rows: fixtureRows, rowFor: (project: string, wi?: string) => wi === undefined ? fixtureRows.get(project) : ticketRows.get(wi) },
    projectOf: () => undefined, projectsAt: () => ['fixture'],
    claims: { sessionID: (wi: string) => runs.some(run => run.wi === wi) ? 'held' : undefined },
    directory: () => ({ cell: 'default', mappings: [{ cell: 'default', workspace: root, projects: ['fixture'] }], executions: [
      { cell: 'default', project: 'fixture', wi: 'wi_1', status: 'active', step: 'work', round: 1, session: stepSession.id,
        members: { agents: { work: stepSession.id }, butler: ticketButlerSession.id, woken: {} } },
      { cell: 'default', project: 'fixture', wi: 'wi_2', status: 'active', step: 'work', round: 1, session: targetSession.id,
        members: { agents: { work: targetSession.id }, butler: butlerSession.id, woken: {} } },
    ], butlers: [
      { cell: 'default', project: 'fixture', generation: 2, wi: 'wi_2', session: butlerSession.id, state: 'running', harness: 'pi' },
      { cell: 'default', project: 'fixture', generation: 1, wi: 'wi_1', session: ticketButlerSession.id, state: 'running', harness: 'pi' },
    ] }),
  } as never);
  services.hubs.set('other', { machine: 'm-other', guard: { list: () => [] }, projects: { rows: new Map(), rowFor: () => undefined },
    projectOf: () => undefined, directory: () => ({ cell: 'other', mappings: [], executions: [], butlers: [] }) } as never);
  const tokens = new TokenRegistry();
  const router = new Router({ hubs: { resolve: () => ({ profile: 'default' }) } });
  for (const row of executionRoutes.filter(row => row.scope === 'host' && (row.path.startsWith('/agent/') || row.path.startsWith('/msg/local/')) || ['/msg/send', '/msg/ack'].includes(row.path))) {
    router.registerRoute(row.method, row.path, row.scope, row.handler({ services, connection: () => services.hubs.get('default') } as never));
  }
  const socket = join(root, 'station.sock');
  const server = await listenStation({ socket, router, tokens });
  t.after(async () => {
    await server.close();
    for (const row of [a, b, agy, stepSession, targetSession, butlerSession, ticketButlerSession]) services.sessions.stop(owner, { id: row.id });
    await rm(root, { recursive: true, force: true });
  });
  const pf = async (args: string[], env: Record<string, string> = {}) => {
    const out = new Sink();
    const err = new Sink();
    const full = { PATH: process.env.PATH ?? '', HOME: root, XDG_CONFIG_HOME: join(root, 'config'),
      XDG_DATA_HOME: join(root, 'data'), POLYFORGE_DATA_DIR: join(root, 'data'), PF_DAEMON_SOCKET: socket, ...env };
    const code = await run(args, { stdin: { readAll: () => Buffer.alloc(0) }, stdout: out, stderr: err, env: full, cwd: root });
    return { code, stdout: out.text(), stderr: err.text() };
  };
  const json = async (args: string[], env: Record<string, string> = {}) => {
    const result = await pf(['--json', ...args], env);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout) as never;
  };
  const stepToken = tokens.mint({ kind: 'step', cell: 'default', project: 'fixture', session: stepSession.id, wi: 'wi_1', step: 'work', round: 0, spawnN: 2 });
  const stepEnv = { PF_WI_ID: 'wi_1', PF_DAEMON_ID: 'fixture', PF_STEP_TOKEN: stepToken };
  return { root, broken, services, tokens, router, pf, json, stepEnv, a, b, agy, stepSession, targetSession, butlerSession, ticketButlerSession };
}

test('a letter that does not get in at once is an error of the command that wrote it, by either address, and no notice', { timeout: 20_000 }, async t => {
  const { root, services, pf, a } = await localCli(t);
  const { sessionId: id } = await services.sessions.ensure(owner, { cwd: root, harness: 'claude' });
  services.sessions.store.update(services.sessions.store.sessions.get(id)!, { firstMessage: '旧部署' });
  for (const to of [`session:${id}`, `agent:${id}@localhost`]) {
    for (const env of [{ PF_STATION_SESSION: a.id }, {}] as Record<string, string>[]) {
      const { code, stdout, stderr } = await pf(['--profile', 'default', 'msg', 'send', '--to', to, '--text', '在吗'], env);
      assert.deepEqual([code === 0, stdout], [false, ''], `${to} ${JSON.stringify(env)}`);
      assert.match(stderr, /信没送到：.+/);
    }
  }
  assert.deepEqual(services.mailbox.notices('unsent:'), []);
});

test('a step, a ticket butler and an answer by ack hear that a letter did not get in', { timeout: 20_000 }, async t => {
  const { broken, services, tokens, pf, stepEnv, a, b, agy, ticketButlerSession } = await localCli(t);
  broken.add(ticketButlerSession.id).add(b.id).add(agy.id);
  const spoken = async (args: string[], env: Record<string, string>, profile: string[] = []) => {
    const { code, stdout, stderr } = await pf([...profile, 'msg', ...args], env);
    assert.deepEqual([code === 0, stdout], [false, ''], args.join(' '));
    assert.match(stderr, /信没送到：.+/, args.join(' '));
  };
  await spoken(['send', '--to', 'butler', '--text', '步骤的'], stepEnv);
  const token = tokens.mint({ kind: 'butler', cell: 'default', project: 'fixture', session: ticketButlerSession.id, wi: 'wi_1', step: '', round: 0, spawnN: 1 });
  await spoken(['send', '--to', `session:${b.id}`, '--text', '管家的'], { PF_ACTOR: 'butler', PF_BUTLER_TOKEN: token }, ['--profile', 'default']);
  const { id } = await services.mailbox.local({ kind: 'agent', address: `session:${agy.id}` }).send({ to: `agent:${a.id}@localhost`, text: '在吗' });
  await spoken(['ack', '--id', id, '--reply', '在'], { PF_STATION_SESSION: a.id }, ['--profile', 'default']);
});

test('real station host routes serve the local CLI directory and mailbox without Hub or config', { timeout: 20_000 }, async t => {
  const { root, services, tokens, router, pf, json, stepEnv, a, b, agy, stepSession, targetSession, butlerSession, ticketButlerSession } = await localCli(t);
  assert.deepEqual(await json(['agent', 'self']), { kind: 'user', role: 'user', address: 'user:owner@localhost' });
  const { agents: listed } = await json(['agent', 'list']) as unknown as { agents: { address: string; role: string }[] };
  assert.ok(listed.some(row => row.address === `agent:${a.id}@localhost`));
  assert.ok(listed.some(row => row.address === `agent:${b.id}@localhost`));
  const { agents: butlers } = await json(['agent', 'list', '--role', 'butler', '--project', 'fixture']) as unknown as
    { agents: { address: string; role: string; scope: { wi?: string } }[] };
  assert.equal(butlers.filter(row => row.address === `agent:${butlerSession.id}@localhost` && row.scope.wi === 'wi_2').length, 1);
  const ticketButler = butlers.find(row => row.address === `agent:${ticketButlerSession.id}@localhost`);
  assert.equal(ticketButler?.role, 'butler');
  assert.equal(ticketButler?.scope.wi, 'wi_1');
  const shown = await json(['agent', 'show', '--member', 'Worker']) as unknown as { kind: string; member: { address: string } };
  assert.equal(shown.kind, 'unique');
  assert.equal(shown.member.address, `agent:${a.id}@localhost`);
  const sent = await json(['msg', 'send', '--to', `agent:${a.id}@localhost`, '--text', 'local hello']) as unknown as { id: string; from: string; to: string; state: string };
  assert.equal(sent.from, 'user:owner@localhost');
  assert.equal(sent.to, `session:${a.id}`);
  const inboxA = await json(['msg', 'inbox', '--agent'], { PF_STATION_SESSION: a.id }) as unknown as { id: string; from: string; text: string; source: string }[];
  const received = inboxA.find(row => row.id === sent.id);
  assert.equal(received?.from, 'user:owner@localhost');
  assert.equal(received?.source, 'user');
  const agentSent = await json(['msg', 'send', '--to', `agent:${b.id}@localhost`, '--text', 'from agent'], { PF_STATION_SESSION: a.id });
  assert.equal((agentSent as { from: string }).from, `session:${a.id}`);
  const agySent = await json(['msg', 'send', '--to', `agent:${b.id}@localhost`, '--text', 'from agy'], { PF_STATION_SESSION: agy.id });
  assert.equal((agySent as { from: string }).from, `session:${agy.id}`);
  const inboxB = await serviceInbox(services, b.id, 'from agent');
  assert.equal(inboxB?.source, 'agent');
  const reply = await json(['msg', 'reply', sent.id, '--text', 'agent reply'], { PF_STATION_SESSION: a.id }) as unknown as { id: string; to: string };
  assert.equal(reply.to, 'user:owner@localhost');
  const userInbox = await json(['msg', 'inbox', '--agent']) as unknown as { id: string; text: string }[];
  assert.ok(userInbox.some(row => row.id === reply.id && row.text === 'agent reply'));
  const status = await json(['msg', 'status', reply.id]) as unknown as { state: string; from: string; to: string };
  assert.equal(status.from, `session:${a.id}`);
  assert.equal(status.state, sent.state === 'failed' ? 'failed' : status.state);
  const badStatus = await pf(['--json', 'msg', 'status', reply.id], { PF_STATION_SESSION: b.id });
  assert.equal(badStatus.code, 1);
  assert.match(badStatus.stderr, /AUTH-403/);
  const badMarker = await pf(['msg', 'send', '--to', `agent:${b.id}@localhost`, '--text', 'bad'], { PF_STATION_SESSION: '0faf1898-ea66-41bb-8a09-6fa48381bdee' });
  assert.equal(badMarker.code, 1);
  assert.match(badMarker.stderr, /AUTH-403: Invalid station session marker\./);
  const both = await pf(['msg', 'send', '--to', `agent:${b.id}@localhost`, '--member', 'Worker', '--text', 'x']);
  assert.equal(both.code, 1);
  assert.match(both.stderr, /--to and --member cannot be used together/);
  const byMember = await json(['msg', 'send', '--member', 'Worker', '--workspace', root, '--text', 'by member']);
  assert.equal((byMember as { to: string }).to, `session:${a.id}`);
  const atHub = await json(['--profile', 'other', 'agent', 'show', '--to', `agent:${a.id}@aihub`]) as unknown as
    { kind: string; member?: { address: string } };
  assert.deepEqual([atHub.kind, atHub.member?.address], ['unique', `agent:${a.id}@localhost`]);
  const profiledSend = await json(['--profile', 'other', 'msg', 'send', '--to', `agent:${a.id}@aihub`, '--text', 'via other'], { PF_STATION_SESSION: b.id }) as unknown as
    { to: string };
  assert.equal(profiledSend.to, `session:${a.id}`);
  const oldForm = await pf(['--json', 'agent', 'show', '--to', `agent:${a.id}@m-other`]);
  assert.equal(oldForm.code, 1);
  assert.equal((JSON.parse(oldForm.stdout) as { reason?: string }).reason, 'invalid-address');

  const stepSelf = await json(['agent', 'self'], stepEnv) as unknown as { kind: string; role: string; address: string };
  assert.deepEqual([stepSelf.kind, stepSelf.role, stepSelf.address], ['step', 'step', `agent:${stepSession.id}@localhost`]);
  const { agents: own } = await json(['agent', 'list'], stepEnv) as unknown as { agents: { address: string }[] };
  assert.deepEqual(own.map(row => row.address), [`agent:${ticketButlerSession.id}@localhost`, `agent:${stepSession.id}@localhost`]);
  const stepSend = await json(['msg', 'send', '--member', 'butler', '--text', 'step mail'], stepEnv);
  assert.equal((stepSend as { from: string }).from, `session:${stepSession.id}`);
  assert.equal((stepSend as { to: string }).to, `session:${ticketButlerSession.id}`);
  for (const target of [['--member', 'work', '--wi', 'wi_2'], ['--member', 'Worker'],
    ...[targetSession, butlerSession, b].map(row => ['--to', `agent:${row.id}@localhost`])]) {
    const outside = await pf(['msg', 'send', ...target, '--text', 'no'], stepEnv);
    assert.equal(outside.code, 1);
    assert.match(outside.stderr, /CORE-404: No local agent matches the selector\./);
  }
  const asked = await json(['msg', 'send', '--to', `agent:${stepSession.id}@localhost`, '--text', 'how far?'], { PF_STATION_SESSION: b.id }) as unknown as { id: string };
  const answered = await json(['msg', 'reply', asked.id, '--text', 'half way'], stepEnv) as unknown as { to: string };
  assert.equal(answered.to, `session:${b.id}`);
  const stepToHuman = await pf(['msg', 'send', '--to', 'user:owner@localhost', '--text', 'no'], stepEnv);
  assert.equal(stepToHuman.code, 1);
  assert.match(stepToHuman.stderr, /refused inside a workflow step/);
  const staleClaims = { kind: 'step' as const, cell: 'default', project: 'fixture', session: stepSession.id, wi: 'wi_1', step: 'other', round: 0, spawnN: 2 };
  const staleByIdentity = await router.dispatch({ method: 'POST', path: '/msg/local/send',
    body: Buffer.from(JSON.stringify({ to: `agent:${targetSession.id}@localhost`, text: 'stale' })) }, { kind: 'step', claims: staleClaims });
  assert.equal(staleByIdentity.status, 403);

  const butlerToken = tokens.mint({ kind: 'butler', cell: 'default', project: 'fixture', session: butlerSession.id, wi: 'wi_2', step: '', round: 0, spawnN: 2 });
  const butlerEnv = { PF_ACTOR: 'butler', PF_BUTLER_TOKEN: butlerToken };
  const butlerSelf = await json(['agent', 'self'], butlerEnv) as unknown as { kind: string; role: string; address: string };
  assert.deepEqual([butlerSelf.kind, butlerSelf.role, butlerSelf.address], ['butler', 'butler', `agent:${butlerSession.id}@localhost`]);
  const butlerHuman = await pf(['msg', 'send', '--to', 'user:owner@localhost', '--text', 'no'], butlerEnv);
  assert.equal(butlerHuman.code, 1);
  assert.match(butlerHuman.stderr, /AUTH-403/);
  const staleButler = tokens.mint({ kind: 'butler', cell: 'default', project: 'fixture', session: butlerSession.id, wi: 'wi_2', step: '', round: 0, spawnN: 1 });
  const butlerStale = await pf(['--json', 'agent', 'self'], { PF_ACTOR: 'butler', PF_BUTLER_TOKEN: staleButler });
  assert.equal(butlerStale.code, 1);
  assert.match(butlerStale.stderr, /AUTH-403/);

  const taskIdentity = { kind: 'task' as const, claims: { kind: 'task' as const, cell: 'default', wi: 'wi_1', step: 'tsk_1', round: 1, spawnN: 1 } };
  const taskDirect = await router.dispatch({ method: 'GET', path: '/agent/self' }, taskIdentity);
  assert.equal(taskDirect.status, 403);
  const taskCli = await pf(['agent', 'self'], { PF_TASK_ID: 'tsk_1', PF_DAEMON_ID: 'fixture' });
  assert.equal(taskCli.code, 1);
  assert.match(taskCli.stderr, /refused inside a task agent/);
});

test('agent list distinguishes first messages and agent names from manual titles', async t => {
  const { services, root, a, b, pf, json } = await localCli(t);
  const { store } = services.sessions;
  const agent = store.create('pi', root, { agent: { id: 'review', name: '审查', prompt: '审。' } });
  store.update(store.sessions.get(a.id)!, { firstMessage: '旧标题' });
  const preview = '🔍'.repeat(40);
  const full = preview + '评'.repeat(120);
  store.update(store.sessions.get(b.id)!, { firstMessage: full + '末尾' });
  const { agents } = await json(['agent', 'list']) as Listing;
  const row = (id: string) => agents.find(item => item.address === `agent:${id}@localhost`)!;
  assert.equal(row(b.id).autoName, full);
  assert.equal(row(b.id).title, undefined);
  assert.equal(row(agent.id).autoName, '审查');
  assert.equal(row(a.id).title, 'Worker');
  assert.equal(row(a.id).autoName, undefined);
  const { stdout } = await pf(['agent', 'list']);
  assert.ok(stdout.includes(`agent:${b.id}@localhost  -  「${preview}」  `));
  assert.ok(stdout.includes(`agent:${a.id}@localhost  -  Worker  `));
  const shown = await json(['agent', 'show', '--to', `agent:${b.id}@localhost`]) as { member: object };
  assert.equal('autoName' in shown.member, false);
  assert.equal((await pf(['agent', 'show', '--member', '审查'])).code, 1);
});

test('agent list searches within page titles and step names without widening visibility', async t => {
  const { services, a, b, json, stepSession, stepEnv } = await localCli(t);
  const { store } = services.sessions;
  const title = `【ieops · PR 评审】${'请看'.repeat(50)}结尾`;
  store.update(store.sessions.get(b.id)!, { firstMessage: title.replace('PR ', 'PR\n  ') });
  const find = async (name: string, flags: string[] = [], env = {}) => {
    const { agents } = await json(['agent', 'list', '--name', name, ...flags], env) as Listing;
    return agents.map(row => row.address);
  };
  const address = `agent:${b.id}@localhost`;
  assert.deepEqual(await find('pr   评'), [address]);
  assert.deepEqual(await find(title), [address]);
  assert.deepEqual(await find('KER'), [`agent:${a.id}@localhost`]);
  assert.deepEqual(await find('OR', [], stepEnv), [`agent:${stepSession.id}@localhost`]);
  store.update(store.sessions.get(b.id)!, { archived: true });
  assert.deepEqual(await find('结尾'), []);
  assert.deepEqual(await find('结尾', ['--all']), [address]);
  assert.deepEqual(await find('结尾', ['--all'], stepEnv), []);
});

test('agent show ends alike with and without --json: found, not found, ambiguous', { timeout: 20_000 }, async t => {
  const { services, pf, a, b, agy } = await localCli(t);
  for (const { id } of [b, agy]) services.sessions.patch(owner, { id, name: 'Twin' });
  for (const [member, code, kind, said] of [['Worker', 0, 'unique', /^$/], ['Nobody', 1, 'unavailable', /^pf: agent show: unavailable \(not-found\)\n$/],
    ['Twin', 1, 'ambiguous', /^pf: agent show: ambiguous \(agent:\S+@localhost, agent:\S+@localhost\)\n$/]] as const) {
    const plain = await pf(['agent', 'show', '--member', member]);
    const json = await pf(['--json', 'agent', 'show', '--member', member]);
    assert.deepEqual([plain.code, json.code], [code, code], member);
    assert.equal((JSON.parse(json.stdout) as { kind: string }).kind, kind);
    assert.equal(plain.stdout.includes(`agent:${a.id}@localhost`), kind === 'unique');
    for (const { stderr } of [plain, json]) assert.match(stderr, said);
  }
});

test('only the chosen session drafts', { timeout: 20_000 }, async t => {
  const { services, router, pf, json, stepEnv, tokens, a, b, stepSession, butlerSession } = await localCli(t);
  const { id } = services.drafts.start({ profile: 'default', conversation: 'conv_1', group: false, name: '张三',
    messages: [{ id: 'msg_1', from: '张三', text: '周五能发吗？' }], session: a.id });
  const draft = (env: Record<string, string>, text = '好的') => pf(['msg', 'draft', id, '--text', text], env);
  const butlerToken = tokens.mint({ kind: 'butler', cell: 'default', project: 'fixture', session: butlerSession.id, wi: 'wi_2', step: '', round: 0, spawnN: 2 });
  for (const [env, why] of [[{ PF_STATION_SESSION: b.id }, /AUTH-403: 只有被选中的会话能写这条草稿。/], [{}, /AUTH-403/],
    [stepEnv, /refused inside a workflow step/], [{ PF_ACTOR: 'butler', PF_BUTLER_TOKEN: butlerToken }, /DAEMON-403/]] as const) {
    const refused = await draft(env);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, why);
  }
  const claims = { kind: 'step' as const, cell: 'default', project: 'fixture', session: stepSession.id, wi: 'wi_1', step: 'work', round: 1, spawnN: 2 };
  const direct = await router.dispatch({ method: 'POST', path: '/msg/local/draft', body: Buffer.from(JSON.stringify({ id, text: '不该写' })) }, { kind: 'step', claims });
  assert.equal(direct.status, 403);
  assert.equal(services.drafts.list()[0]!.state, 'working');

  assert.deepEqual(await draft({ PF_STATION_SESSION: a.id }, '周五下午发\n放心'), { code: 0, stdout: `drafted ${id}; the owner sends it\n`, stderr: '' });
  assert.deepEqual([services.drafts.list()[0]!.state, services.drafts.list()[0]!.text], ['written', '周五下午发\n放心']);
  assert.deepEqual(await json(['msg', 'draft', id, '--text', '改一版'], { PF_STATION_SESSION: a.id }), { id, state: 'written' });
  await services.drafts.done(id);
  assert.match((await draft({ PF_STATION_SESSION: a.id })).stderr, /CORE-409: 这次起草已经停止/);
  for (const args of [[id], ['--text', 'x'], [id, 'more', '--text', 'x']]) {
    assert.match((await pf(['msg', 'draft', ...args], { PF_STATION_SESSION: a.id })).stderr, /msg draft: expected <draft id> and --text/);
  }
});

test('what narrows a member is refused without one, and nothing is sent', { timeout: 20_000 }, async t => {
  const { root, services, pf, a } = await localCli(t);
  const to = `agent:${a.id}@localhost`;
  for (const args of [['--to', to, '--wi', 'wi_2'], ['--to', to, '--workspace', root], ['--to', 'butler', '--wi', 'wi_2'], ['--to', 'alice', '--wi', 'wi_2'], ['--wi', 'wi_2']]) {
    const refused = await pf(['msg', 'send', ...args, '--text', 'stray']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /msg send: --wi、--workspace 只和 --member 一起用；要说明是哪张工单用 --about-wi/);
  }
  assert.equal(await serviceInbox(services, a.id, 'stray'), undefined);
});

test('a member is found by its ticket', { timeout: 20_000 }, async t => {
  const { pf, json, stepSession, targetSession } = await localCli(t);
  const both = await pf(['agent', 'show', '--member', 'work']);
  assert.equal(both.code, 1);
  assert.match(both.stderr, /agent show: ambiguous \(.+, .+\)/);
  const many = await pf(['msg', 'send', '--member', 'work', '--text', 'which?']);
  assert.match(many.stderr, /CORE-409: Ambiguous local member; choose one address: .+, .+/);
  for (const [wi, session] of [['wi_1', stepSession], ['wi_2', targetSession]] as const) {
    const address = `agent:${session.id}@localhost`;
    const shown = await json(['agent', 'show', '--member', 'work', '--wi', wi]) as unknown as { kind: string; member: { address: string; channel?: string } };
    assert.deepEqual([shown.kind, shown.member.address, 'channel' in shown.member], ['unique', address, false]);
    assert.match((await pf(['agent', 'show', '--member', 'work', '--wi', wi, '--project', 'fixture'])).stdout, new RegExp(`^${wi}  step  ${address}  `));
    const sent = await json(['msg', 'send', '--member', 'work', '--wi', wi, '--text', 'hello']) as unknown as { to: string };
    assert.equal(sent.to, `session:${session.id}`);
    assert.match((await pf(['agent', 'list', '--wi', wi, '--role', 'step'])).stdout, new RegExp(`^${wi}  step  ${address}  work  `));
  }
  assert.match((await pf(['agent', 'list', '--name', 'Worker'])).stdout, /^-  session  agent:/);
  for (const [flag, value] of [['--project', 'other'], ['--workspace', '/elsewhere']] as const) {
    assert.match((await pf(['msg', 'send', '--member', 'Worker', flag, value, '--text', 'x'])).stderr, /CORE-404/);
    assert.match((await pf(['agent', 'show', '--member', 'Worker', flag, value])).stderr, /agent show: unavailable \(not-found\)/);
  }
});

function aihub(t: TestContext, services: ReturnType<typeof stationServices>, profile = 'default', { agents = [] as Partial<api.AgentEntry>[], more = false, down = false } = {}) {
  const asked: Record<string, string>[] = [], letters: api.AgentLetter[] = [], marks: [string, boolean][] = [];
  t.after(() => services.office.detach(profile));
  services.office.attach(profile, { version: () => 2, machine: 'm-here', user: () => 'usr_me', builtin: false, client: {
    async reportAgents() { return { refused: [] }; },
    async listAgents(params: Record<string, string> = {}) {
      asked.push(params);
      if (down) throw new AihubTransportError('Get "http://hub.test/api/v1/agents": connect ECONNREFUSED 127.0.0.1:1');
      return { agents: agents.filter(row => (!params.q || row.name?.includes(params.q)) && (!params.wi || row.address === `butler:${params.wi}` || row.work_item === params.wi)),
        ...(more && { next_cursor: 'later' }) };
    },
    async sendAgentLetter(letter: api.AgentLetter) { letters.push(letter); return { ...letter, conversation_id: 'conv_1' }; },
    async getMessage(id: string) { return Buffer.from(JSON.stringify({ id, seq: 1, conversation_id: 'conv_chat', sender_id: 'usr_li', text: '在吗', created_at: '2026-12-25T00:00:00Z' })); },
    async setRoundDone(conversation: string, done: boolean, agent?: string) {
      if (agent !== letters.find(letter => !letter.reply_to)?.from_agent) throw new AihubError('AUTH-403', `only the agent acting for the side that started conversation ${conversation} marks it, not ${agent}`);
      marks.push([conversation, done]);
    },
  } as never });
  return { asked, letters, marks };
}
const remote = (n: number) => `${n}faf1898-ea66-41bb-8a09-6fa48381bdee`;
const teammate = { address: `agent:${remote(1)}`, name: '改登录页', public: true, projects: ['fixture'], user_id: 'usr_li', user_name: '李四',
  machine_id: 'm-lisi', machine_name: 'lisi', harness: 'claude', last_active_at: '2099-01-02T00:00:00Z' };
const mine = { ...teammate, address: `agent:${remote(2)}`, name: '', user_id: 'usr_me', user_name: '张三', machine_id: 'm-home', machine_name: 'home',
  harness: 'pi', last_active_at: '2000-01-01T00:00:00Z' };
const ticket = { ...teammate, address: 'butler:wi_9', name: 'fixture#9', work_item: 'fixture#9', harness: '' };
type Listing = { agents: { address: string; title?: string; autoName?: string; own: boolean; owner?: string; host?: string; lastActiveAt?: string }[]; more?: string[]; missing?: { profile: string; reason: string }[] };

test('a session does not speak in a chat', { timeout: 20_000 }, async t => {
  const { services, tokens, pf, a, butlerSession } = await localCli(t);
  const { letters } = aihub(t, services);
  const butlerToken = tokens.mint({ kind: 'butler', cell: 'default', project: 'fixture', session: butlerSession.id, wi: 'wi_2', step: '', round: 0, spawnN: 2 });
  const chat = ['msg', 'send', '--conversation', 'conv_chat', '--text', '在'];
  for (const env of [{ PF_STATION_SESSION: a.id }, { PF_ACTOR: 'butler', PF_BUTLER_TOKEN: butlerToken }] as Record<string, string>[]) {
    const refused = await pf(chat, env);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /AUTH-403: 聊天由人发/);
  }
  const reply = await pf(['msg', 'reply', 'msg_chat', '--text', '在'], { PF_STATION_SESSION: a.id });
  assert.equal(reply.code, 1);
  assert.match(reply.stderr, /聊天由人发/);
  assert.deepEqual(letters, []);
  assert.doesNotMatch((await pf(chat)).stderr, /聊天由人发/);
});

test('naming only a person writes to whichever session they pick, from a session and from a ticket butler', { timeout: 20_000 }, async t => {
  const { services, tokens, pf, a, butlerSession } = await localCli(t);
  const { letters } = aihub(t, services);
  const butlerToken = tokens.mint({ kind: 'butler', cell: 'default', project: 'fixture', session: butlerSession.id, wi: 'wi_2', step: '', round: 0, spawnN: 2 });
  for (const env of [{ PF_STATION_SESSION: a.id }, { PF_ACTOR: 'butler', PF_BUTLER_TOKEN: butlerToken }] as Record<string, string>[]) {
    for (const to of ['usr_li', 'user:usr_li@aihub']) {
      const sent = await pf(['--profile', 'default', 'msg', 'send', '--to', to, '--text', '登录页坏了'], env);
      assert.equal(sent.code, 0, sent.stderr);
      assert.match(sent.stdout, /^sent msg_\w+ to usr_li \(sent\)\n$/);
    }
  }
  assert.deepEqual(letters.map(({ from_agent, to_user, to_agent }) => [from_agent, to_user, to_agent]),
    [`agent:${a.id}`, `agent:${a.id}`, 'butler:wi_2', 'butler:wi_2'].map(from => [from, 'usr_li', undefined]));
});

test('only the starting agent marks it done', { timeout: 20_000 }, async t => {
  const { services, pf, json, stepEnv, a, b } = await localCli(t);
  const { marks } = aihub(t, services);
  const as = (session: { id: string }) => ({ PF_STATION_SESSION: session.id });
  const { id } = await json(['msg', 'send', '--to', `agent:${b.id}@localhost`, '--text', '查一下 401'], as(a)) as { id: string };
  const answer = await json(['msg', 'reply', id, '--text', '查到了'], as(b)) as { id: string };
  const state = () => services.mailbox.round(id)!.round.state;
  for (const env of [as(b), {}, stepEnv]) assert.equal((await pf(['msg', 'done', id], env)).code, 1);
  assert.match((await pf(['msg', 'done', id], as(b))).stderr, /AUTH-403: 只有发起这件事的会话能标/);
  assert.match((await pf(['msg', 'done', id])).stderr, /AUTH-403: .*「未处理」/);
  assert.match((await pf(['msg', 'done', id], stepEnv)).stderr, /refused inside a workflow step/);
  assert.equal(state(), 'answered');
  assert.deepEqual(await json(['msg', 'done', answer.id], as(a)), { id: answer.id, done: true });
  assert.equal(state(), 'done');
  assert.equal((await pf(['msg', 'done', id, '--undo'], as(a))).code, 0);
  assert.equal(state(), 'answered');

  const away = await json(['msg', 'send', '--to', `agent:${remote(1)}@aihub`, '--text', '你那边呢'], as(a)) as { id: string };
  assert.match((await pf(['msg', 'done', away.id], as(b))).stderr, /AUTH-403: 只有发起这件事的会话能标「办完了」。/);
  assert.deepEqual(marks, []);
  await json(['msg', 'done', away.id], as(a));
  await json(['msg', 'done', away.id, '--undo'], as(a));
  assert.deepEqual(marks, [['conv_1', true], ['conv_1', false]]);
});

test('the agent list spans hosts for a session, and a step sees its own ticket only', { timeout: 20_000 }, async t => {
  const { services, pf, json, stepEnv, a, b } = await localCli(t);
  const { asked } = aihub(t, services, 'default', { agents: [{ ...mine, state: 'awaiting', state_since: '2026-12-29T00:00:00Z' }, ticket, teammate], more: true });
  const env = { PF_STATION_SESSION: a.id };
  const { agents, more, missing } = await json(['agent', 'list'], env) as unknown as Listing;
  assert.deepEqual([agents[0]!.address, agents.at(-1)!.address], [`agent:${remote(1)}@aihub`, `agent:${remote(2)}@aihub`]);
  assert.ok(agents.some(row => row.address === `agent:${b.id}@localhost` && row.own && row.host === undefined && row.lastActiveAt));
  assert.deepEqual([agents[0], agents.at(-1)].map(row => [row!.own, row!.owner, row!.host]), [[false, '李四', 'lisi'], [true, '张三', 'home']]);
  assert.equal(agents.some(row => row.address.startsWith('butler:')), false);
  assert.deepEqual([more, missing], [['default'], undefined]);
  assert.deepEqual(asked, [{ not_machine: 'm-here' }]);
  const { stdout } = await pf(['agent', 'list'], env);
  assert.match(stdout, new RegExp(`^-  session  agent:${remote(1)}@aihub  -  改登录页  -  -  李四  lisi  2099-01-02T00:00:00Z\n`));
  assert.match(stdout, new RegExp(`agent:${b.id}@localhost  .*  我  本机  \\d{4}-`));
  assert.match(stdout, new RegExp(`agent:${remote(2)}@aihub  .*  awaiting  我  home  2000-`));
  assert.match(stdout, /AIHub「default」上还有更多/);

  const addresses = async (args: string[], who = env as Record<string, string>) => (await json(['agent', 'list', ...args], who) as unknown as Listing).agents.map(row => row.address);
  assert.deepEqual(await addresses(['--wi', 'wi_9']), ['butler:wi_9@aihub']);
  assert.deepEqual(await addresses(['--name', '改登录页']), [`agent:${remote(1)}@aihub`]);
  assert.deepEqual(await addresses(['--harness', 'claude']), [`agent:${remote(1)}@aihub`]);
  assert.deepEqual(await addresses(['--workspace', '/elsewhere']), []);
  const before = asked.length;
  assert.equal((await addresses([], stepEnv)).every(address => address.endsWith('@localhost')), true);
  assert.equal(asked.length, before);
});

test('a member who is not on this host is looked for at AIHub', { timeout: 20_000 }, async t => {
  const { services, pf, json, stepEnv, a } = await localCli(t);
  const twin = { ...teammate, address: `agent:${remote(3)}`, name: '两个一样' };
  const { letters, asked } = aihub(t, services, 'default', { agents: [teammate, ticket, twin, { ...twin, address: `agent:${remote(4)}` }] });
  const env = { PF_STATION_SESSION: a.id };
  const send = (args: string[], who: Record<string, string> = env) => pf(['msg', 'send', ...args, '--text', '在吗'], who);
  assert.equal((await json(['msg', 'send', '--member', '改登录页', '--text', '在吗'], env) as { to: string }).to, `agent:${remote(1)}@aihub`);
  assert.equal((await send(['--member', 'butler', '--wi', 'fixture#9'])).code, 0);
  assert.deepEqual(letters.map(letter => letter.to_agent), [`agent:${remote(1)}`, 'butler:wi_9']);
  assert.match((await send(['--member', '两个一样'])).stderr, new RegExp(`CORE-409: .*agent:${remote(3)}@aihub.*agent:${remote(4)}@aihub`));
  assert.match((await send(['--member', '改登录'])).stderr, /CORE-404: 本机和 AIHub 上都没有找到「改登录」.*没公开.*--to user:/);
  const before = asked.length;
  assert.match((await send(['--member', '改登录页', '--workspace', '/elsewhere'])).stderr, /CORE-404/);
  assert.match((await send(['--member', '改登录页'], {})).stderr, /CORE-404/);
  assert.match((await send(['--member', '改登录页'], stepEnv)).stderr, /CORE-404/);
  assert.equal(asked.length, before);
  services.hubs.set('other', { ...services.hubs.get('default'), hub: 'other' } as never);
  const other = aihub(t, services, 'other', { agents: [teammate] });
  assert.match((await send(['--member', '改登录页'])).stderr, /CORE-409: .*--profile.*default.*other/);
  assert.equal((await pf(['--profile', 'other', 'msg', 'send', '--member', '改登录页', '--text', '在吗'], env)).code, 0);
  assert.deepEqual([letters.length, other.letters.length], [2, 1]);
});

test('the agent list asks the AIHub that is named, and says whose row is which when there are several', { timeout: 20_000 }, async t => {
  const { services, tokens, pf, json, a, butlerSession } = await localCli(t);
  services.hubs.set('other', { ...services.hubs.get('default'), hub: 'other' } as never);
  const one = aihub(t, services, 'default', { agents: [teammate] });
  const env = { PF_STATION_SESSION: a.id };
  const row = `-  session  agent:${remote(1)}@aihub  -  改登录页  -  -  李四  lisi  2099-01-02T00:00:00Z`;
  assert.match((await pf(['agent', 'list'], env)).stdout, new RegExp(`^${row}\\n`));
  const two = aihub(t, services, 'other', { agents: [teammate] });
  const { stdout } = await pf(['agent', 'list'], env);
  assert.deepEqual(stdout.split('\n').slice(0, 2), [`${row}  default`, `${row}  other`]);
  assert.match(stdout, new RegExp(`agent:${a.id}@localhost  .*Z  -\\n`));
  for (const args of [['agent', 'list', '--cell', 'other'], ['--profile', 'other', 'agent', 'list']]) {
    const before = one.asked.length, asked = two.asked.length;
    assert.ok((await pf(args, env)).stdout.startsWith(`${row}\n`));
    assert.deepEqual([one.asked.length - before, two.asked.length - asked], [0, 1]);
  }
  const butlerToken = tokens.mint({ kind: 'butler', cell: 'default', project: 'fixture', session: butlerSession.id, wi: 'wi_2', step: '', round: 0, spawnN: 2 });
  const butler = { PF_ACTOR: 'butler', PF_BUTLER_TOKEN: butlerToken };
  await json(['agent', 'list'], butler);
  assert.equal(one.asked.at(-1)!.project, 'fixture');
  await json(['agent', 'list', '--project', 'elsewhere'], butler);
  assert.equal(one.asked.at(-1)!.project, 'elsewhere');
});

test('an AIHub that cannot be reached is said so in words, without its address', { timeout: 20_000 }, async t => {
  const { services, pf, a } = await localCli(t);
  aihub(t, services, 'default', { down: true });
  const env = { PF_STATION_SESSION: a.id };
  const listed = await pf(['agent', 'list'], env);
  assert.equal(listed.code, 0);
  assert.match(listed.stdout, /没有列全：连不上 AIHub「default」。/);
  const refused = await pf(['msg', 'send', '--member', '改登录页', '--text', '在吗'], env);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /CORE-409: 本机没有「改登录页」，AIHub 上也没查成：连不上 AIHub「default」/);
  assert.doesNotMatch(listed.stdout + refused.stderr, /ECONNREFUSED|http:/);
});

async function serviceInbox(services: ReturnType<typeof stationServices>, id: string, text: string) {
  return services.mailbox.local({ kind: 'agent', address: `session:${id}` }).inbox().then(rows => rows.find(row => row.text === text));
}
