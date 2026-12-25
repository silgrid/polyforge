import { memberMailboxPort } from '@polyforge/execution';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Adapter } from '@polyforge/session/service';
import { TokenRegistry, Router } from '@polyforge/identity';
import { listenStation } from '../../src/faces/socket.ts';
import { executionRoutes } from '../../src/engine/routes.ts';
import { owner, stationServices } from '../../src/services.ts';
import { run, type Writer } from '@polyforge/pf/kernel';

class Sink implements Writer {
  chunks: Buffer[] = [];
  write(chunk: string | Uint8Array): boolean { this.chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk)); return true; }
  text(): string { return Buffer.concat(this.chunks).toString('utf8'); }
}

/** A station whose tickets wi_1 and wi_2 each run a step named `work`, and the CLI on its socket. */
async function localCli(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'local-cli-'));
  const adapter: Adapter = { available: async () => true, async start() {
    return { async prompt() {}, async deliver() {}, async abort() {}, close() {} };
  } };
  const services = stationServicesW({ state: join(root, 'state'), workspace: root,
    adapters: { pi: adapter, claude: adapter, antigravity: adapter } });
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
  const runs = [
    { wi: 'wi_1', lane: { project: 'fixture' }, status: 'active', awaiting: 'session', session: stepSession.id, step: 'work', round: 1, seq: 2 },
    { wi: 'wi_2', lane: { project: 'fixture' }, status: 'active', awaiting: 'session', session: targetSession.id, step: 'work', round: 1, seq: 2 },
  ];
  const fixtureRows = new Map([['fixture', {}]]);
  const ticketRows = new Map([['wi_1', { view: () => ({ sessionId: ticketButlerSession.id }) }], ['wi_2', { view: () => ({ sessionId: butlerSession.id }) }]]);
  const membersOf = (wi: string) => ({ agents: { work: wi === 'wi_1' ? stepSession.id : targetSession.id }, butler: wi === 'wi_1' ? ticketButlerSession.id : butlerSession.id, woken: {} });
  services.hubs.set('default', {
    machine: 'm-default',
    guard: { list: () => runs,
      view: (id: string) => { const run = runs.find(row => row.session === id); return run ? { wi: run.wi, step: run.step, round: run.round, session: id } : undefined; },
      members: (wi: string) => membersOf(wi),
      ledger: () => [],
    },
    projects: { rows: fixtureRows, rowFor: (project: string, wi?: string) => wi === undefined ? fixtureRows.get(project) : ticketRows.get(wi) },
    projectOf: () => undefined,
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
  for (const row of executionRoutes.filter(row => row.scope === 'host' && (row.path.startsWith('/agent/') || row.path.startsWith('/msg/local/')))) {
    router.registerRoute(row.method, row.path, row.scope, row.handler({ services, connection: () => { throw new Error('unexpected cell'); } } as never));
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
  return { root, services, tokens, router, pf, json, stepEnv, a, b, agy, stepSession, targetSession, butlerSession, ticketButlerSession };
}

test('real station host routes serve the local CLI directory and mailbox without Hub or config', { timeout: 20_000 }, async t => {
  const { root, services, tokens, router, pf, json, stepEnv, a, b, agy, stepSession, targetSession, butlerSession, ticketButlerSession } = await localCli(t);
  assert.deepEqual(await json(['agent', 'self']), { kind: 'user', role: 'user', address: 'user:owner@localhost' });
  const listed = await json(['agent', 'list']) as unknown as { address: string; role: string }[];
  assert.ok(listed.some(row => row.address === `agent:${a.id}@localhost`));
  assert.ok(listed.some(row => row.address === `agent:${b.id}@localhost`));
  const butlers = await json(['agent', 'list', '--role', 'butler', '--project', 'fixture']) as unknown as
    { address: string; role: string; scope: { wi?: string } }[];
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
  // An address at AIHub names the same session: whoever is on this host is reached here, whatever connection is named.
  const atHub = await json(['--profile', 'other', 'agent', 'show', '--to', `agent:${a.id}@aihub`]) as unknown as
    { kind: string; member?: { address: string } };
  assert.deepEqual([atHub.kind, atHub.member?.address], ['unique', `agent:${a.id}@localhost`]);
  const profiledSend = await json(['--profile', 'other', 'msg', 'send', '--to', `agent:${a.id}@aihub`, '--text', 'via other'], { PF_STATION_SESSION: b.id }) as unknown as
    { to: string };
  assert.equal(profiledSend.to, `session:${a.id}`);
  const oldForm = await pf(['--json', 'agent', 'show', '--to', `agent:${a.id}@m-other`]);
  assert.equal(oldForm.code, 0);
  assert.equal((JSON.parse(oldForm.stdout) as { reason?: string }).reason, 'invalid-address');

  const stepSelf = await json(['agent', 'self'], stepEnv) as unknown as { kind: string; role: string; address: string };
  assert.deepEqual([stepSelf.kind, stepSelf.role, stepSelf.address], ['step', 'step', `agent:${stepSession.id}@localhost`]);
  const own = await json(['agent', 'list'], stepEnv) as unknown as { address: string }[];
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
  // The step's token itself, without the CLI's own refusal.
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

test('the channel flag is refused', { timeout: 20_000 }, async t => {
  const { pf } = await localCli(t);
  for (const args of [['agent', 'list'], ['agent', 'show', '--member', 'work'], ['msg', 'send', '--member', 'work', '--text', 'x']]) {
    const refused = await pf([...args, '--channel', 'default']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /flag provided but not defined: -channel/);
  }
});

test('what narrows a member is refused without one, and nothing is sent', { timeout: 20_000 }, async t => {
  const { root, services, pf, a } = await localCli(t);
  const to = `agent:${a.id}@localhost`;
  for (const args of [['--to', to, '--wi', 'wi_2'], ['--to', to, '--workspace', root], ['--to', 'butler', '--wi', 'wi_2'], ['--to', 'alice', '--wi', 'wi_2'], ['--wi', 'wi_2']]) {
    const refused = await pf(['msg', 'send', ...args, '--text', 'stray']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /msg send: --wi、--workspace 只和 --member 一起用；要说明是哪张票用 --about-wi/);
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

async function serviceInbox(services: ReturnType<typeof stationServices>, id: string, text: string) {
  return services.mailbox.local({ kind: 'agent', address: `session:${id}` }).inbox().then(rows => rows.find(row => row.text === text));
}

function wire(station: any) {
  const set = station.hubs.set.bind(station.hubs);
  station.hubs.set = (profile: string, c: any) => {
    c.projects ??= { rowFor: () => undefined };
    c.memberMailbox ??= memberMailboxPort({ runs: () => c.guard.list(), members: (wi: string) => c.guard.members(wi),
      startedStep: (wi: string, id: string) => c.guard.ledger(wi).findLast((e: any) => e.change.kind === 'step.started' && e.change.session === id)?.change.step,
      butlerSession: (wi: string, project: string) => c.projects.rowFor(project, wi)?.view().sessionId, logicalButler: (project: string) => `butler:${profile}/${project}` as never });
    c.tools = { undelivered: () => false, ...c.tools };
    c.guard.onChange?.((e: any) => station.recheckTicket(profile, e.wi));
    return set(profile, c);
  };
  return station;
}
function stationServicesW(...args: Parameters<typeof stationServices>): ReturnType<typeof stationServices> { return wire(stationServices(...args)); }
