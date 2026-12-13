import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRepo } from '../lib/repo.mjs';
import { prepare } from '../lib/replay.mjs';
import { rows } from '../lib/inspect.mjs';
import { select } from '../run.mjs';
import { stationRuntime } from '../lib/runtime.mjs';
import { startHub } from '../lib/hub.mjs';
import { ticketClient } from '../lib/tickets.mjs';
import { createPiAdapter } from '@polyforge/session/service';
import { createBus } from '@polyforge/events';
import { configFile } from '@polyforge/settings';
import { Guard, pullRequests, runTools } from '@polyforge/execution';
import { createMailbox, butlerAddress } from '@polyforge/messaging';

function fixture(t) {
  const f = createRepo();
  t.after(f.remove);
  return f;
}

function bins(t) {
  const runtime = stationRuntime();
  t.after(runtime.close);
  return runtime;
}

test('the isolated project has a real local inventory and ready tickets before submission', async t => {
  const runtime = bins(t);
  const hub = await startHub(runtime.aihub);
  t.after(hub.stop);
  const tickets = { W1: {}, W2: {} };
  const f = fixture(t);
  const { env, repo } = f;
  const client = ticketClient(hub, runtime.runner, tickets);
  const user = client.project(repo);
  assert.ok(user);
  for (const wi of Object.keys(tickets)) {
    client.create(wi, 't-tool');
    const item = JSON.parse(await client.getWorkItemRaw(wi));
    assert.equal(item.bundle_name, 't-tool');
    assert.equal(item.status, 'ready');
    assert.equal(item.reporter, user);
    assert.equal(item.repo_inventory[0].name, 'project');
  }
  assert.notEqual(tickets.W1.id, tickets.W2.id);
  const { configure, programs } = await import('../lib/station.mjs');
  const setup = prepare(select('parallel')[0].world, f);
  const binaries = programs(env.HOME, runtime.fakepi, setup);
  const config = await configure(env, hub, user);
  assert.equal(config, join(env.HOME, '.config/polyforge/config.toml'));
  assert.equal(statSync(config).mode & 0o777, 0o600);
  const file = configFile(config);
  const doc = file.read();
  assert.equal(doc.host.socket, join(env.HOME, 'station.sock'));
  assert.equal(doc.host.max_jobs, 2);
  assert.equal(doc.hub.default.server, hub.url);
  assert.equal(doc.hub.default.user_id, user);
  assert.equal(doc.hub.default.machine_id, 'scenario');
  assert.ok(!Object.hasOwn(doc.hub.default, 'api_key'));
  assert.equal(doc.workspace[env.HOME].project.scenario.hub, 'default');
  assert.equal(doc.workspace[env.HOME].project.scenario.butler.auto_start, false);
  assert.ok(existsSync(binaries.step) && existsSync(binaries.pi));
  assert.ok(!existsSync(join(env.HOME, 'station.sock')));
});

test('step adapter drives the real scripted worker and resumes the same dispatch history', async t => {
  const { programs } = await import('../lib/station.mjs');
  const f = fixture(t);
  const { world } = select('stuck')[0];
  const setup = prepare(world, f);
  const { step } = programs(f.env.HOME, bins(t).fakepi, setup);
  const cwd = join(setup.root, 'W1');
  mkdirSync(cwd, { recursive: true });
  const stateDir = join(cwd, 'state');
  mkdirSync(stateDir);
  const adapter = createPiAdapter(() => step);
  for (let n = 1; n <= 2; n++) {
    const done = Promise.withResolvers();
    const runtime = await adapter.start({ id: 'session-1', cwd, stateDir,
      dispatch: { kind: 'step', env: { PF_STEP: 'a', PF_WI_ID: 'W1', PF_CAPSULE: cwd } },
      onEvent(event) { if (event.type === 'agent_end') done.resolve(); },
      onExit(error) { done.reject(error ?? Error('step exited')); },
    });
    try {
      await runtime.prompt('test');
      await done.promise;
    } finally { await runtime.close(); }
  }
  const journal = rows(join(cwd, 'logs/fakepi.jsonl'));
  assert.deepEqual(journal.filter(e => e.type === 'by_step').map(e => [e.step_n, e.resume]), [[1, false], [2, true]]);
  assert.equal(journal.filter(e => e.type === 'prompt').length, 2);
});

test('the model gets only a frozen lane and argv to the isolated CLI', async t => {
  const { command } = await import('../lib/butler.mjs');
  const { env } = fixture(t);
  const dir = join(env.HOME, 'wi_real/lane');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'LANE.md'), 'snapshot');
  const pf = join(env.HOME, 'cli');
  writeFileSync(pf, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const call = argv => command({ pf, root: env.HOME, env }, argv);
  assert.equal(await call(['read', 'wi_real']), 'snapshot');
  assert.match(await call(['run', 'show', 'wi_real']), /run\nshow\nwi_real/);
  for (const argv of [['read', '..'], ['read', '/tmp'], ['bash'], ['config'], ['file', 'edit'], ['run', 'merge', 'wi_real', '--heads=@world.json'], ['msg', 'send', '--text', '@check.mjs']]) {
    await assert.rejects(call(argv));
  }
  const literal = '$(exit 1); hi';
  assert.ok((await call(['run', 'step', 'wi_real', 'a', '--note', literal])).includes(literal));
});

test('the relay refuses a station without an isolated Pi transport before configuring anything', async t => {
  const { startStation } = await import('../lib/station.mjs');
  const { env } = fixture(t);
  await assert.rejects(startStation({ workspace: env.HOME, env }), /No isolated Pi transport/);
  assert.ok(!existsSync(join(env.HOME, '.config')));
});

test('the RPC transport forwards only the session and the limited tool, and closes on EOF', async t => {
  const { relay } = await import('../lib/relay.mjs');
  const { programs } = await import('../lib/station.mjs');
  const f = fixture(t);
  const home = f.env.HOME;
  const setup = prepare(select('linear')[0].world, f);
  const { pi } = programs(home, bins(t).fakepi, setup);
  const probe = join(home, 'probe');
  writeFileSync(probe, `#!/usr/bin/env node
    const fs = require('node:fs');
    fs.writeFileSync('probe.json', JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env) }));
    process.stdin.pipe(process.stdout);
  `, { mode: 0o700 });
  const server = await relay(home, probe);
  t.after(() => server.close());
  const run = spawn(pi, ['--mode', 'rpc', '--session-id', 'abc', '--session-dir', home, '--tools', 'bash,read', '-e', 'untrusted'], {
    cwd: home, env: { ...f.env, SC_RELAY: server.path, PF_ACTOR: 'butler', EXTRA: 'not passed' }, timeout: 10000,
  });
  const done = once(run, 'exit');
  run.stdin.write('transport only\n');
  assert.equal(String((await once(run.stdout, 'data'))[0]), 'transport only\n');
  run.stdin.end();
  assert.deepEqual(await done, [0, null]);
  const { args, env } = JSON.parse(readFileSync(join(home, 'probe.json')));
  assert.equal(args[args.indexOf('--tools') + 1], 'pf');
  assert.ok(args.includes('--no-extensions') && args.includes('--no-context-files'));
  assert.ok(!args.includes('untrusted') && !args.includes('bash,read'));
  assert.ok(!env.includes('EXTRA') && !env.includes('PF_ACTOR'));
  assert.ok(!existsSync(join(home, 'cli-abc.sock')));
});

test('check, owner question and reply observations use actual identities and sequence numbers', async t => {
  const { observe } = await import('../lib/observe.mjs');
  const { env } = fixture(t);
  const scope = { hub: 'default', project: 'scenario' };
  const root = join(env.HOME, 'capsules');
  const bus = createBus();
  const mailbox = createMailbox({ state: env.HOME, bus });
  const guard = new Guard({ root, bus, hub: scope.hub, pendingwrites: { async enqueue() {} } });
  const tools = { call: runTools({ guard, root, hub: scope.hub }).call,
    resume: id => guard.apply(id, { kind: 'run.resumed' }) };
  const tickets = { W1: { id: 'wi_actual', dir: join(root, 'wi_actual') } };
  const sent = [];
  const { afterTurn } = observe({ bus, mailbox, hub: () => ({ guard, tools }) }, { tickets, answer: 'yes' }, m => sent.push(m),
    async (id, answer) => {
      await mailbox.for({ kind: 'user' }, scope).ack('owner', id, answer);
      await tools.resume(wi);
    });
  const wi = tickets.W1.id;
  const lane = { project: scope.project, repos: [], header: { lane: 't', steps: [{ id: 'a', owes: ['file:missing'] }] } };
  await guard.open(wi, lane, {});
  const p = { kind: 'butler' };
  const actual = await tools.call(p, '/run/check', { wi, step: 'a' });
  assert.equal(actual[0].status, 'missing');
  assert.deepEqual(sent.find(m => m.ticket?.field === 'checks').ticket.row, { step: 'a', seq: 1, rows: actual });
  const address = butlerAddress(scope);
  const { id } = await mailbox.for(p, scope).send(address, 'owner', { text: 'question', ref: { wi } });
  assert.equal(await afterTurn(), false);
  assert.equal((await mailbox.for(p, scope).inbox(address)).length, 0);
  await guard.apply(wi, { kind: 'decision', action: 'park', why: 'ask' }, guard.get(wi));
  assert.equal(await afterTurn(), false);
  const [reply] = await mailbox.for(p, scope).inbox(address);
  assert.equal(reply.text, 'yes');
  assert.equal(guard.get(wi).awaiting, 'butler');
  const messages = sent.flatMap(m => m.ticket?.field === 'messages' ? [m.ticket.row] : []);
  assert.deepEqual(messages.map(m => [m.wi, m.id, m.seq]), [['W1', id, 1], ['W1', reply.id, 2]]);
  assert.equal(messages[1].replyTo, id);
  assert.ok(sent.some(m => m.event?.kind === 'run.opened'));
});

test('production pull requests merge only in the round repository and find an interrupted merge', async t => {
  const { programs } = await import('../lib/station.mjs');
  const f = fixture(t);
  const { env, repo } = f;
  const setup = prepare(select('restart')[0].world, f);
  const { gh } = programs(env.HOME, bins(t).fakepi, setup);
  assert.ok(gh && existsSync(gh));
  const dir = join(env.HOME, 'clone');
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
  execFileSync('git', ['clone', '-q', repo, dir], { env });
  const base = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'pf/wi_real');
  git('commit', '-qm', 'new', '--allow-empty');
  const head = git('rev-parse', 'HEAD');
  const input = { wi: 'wi_real', head, base, repo: { dir, target: 'main', branch: 'pf/wi_real' } };
  const forge = pullRequests({ async run(_, cmd, args) {
    return (await promisify(execFile)(cmd === 'gh' ? gh : cmd, args, { cwd: dir, env })).stdout.trim();
  } });
  await forge.publish(input);
  assert.equal((await forge.inspect(input)).head, head);
  const commit = await forge.merge(input);
  assert.equal((await forge.inspect(input)).merged, commit);
  assert.equal(git('-C', repo, 'rev-parse', 'main^2'), head);
  await forge.clean(input);
  assert.equal((await forge.inspect(input)).merged, commit);
});

test('only requested interruptions restart a worker and a clean exit without completion still fails', async t => {
  const { supervise } = await import('../lib/station.mjs');
  const { env } = fixture(t);
  const path = mkdtempSync(join(env.HOME, 'restart-'));
  const events = [];
  const child = join(path, 'interrupt.mjs');
  writeFileSync(child, `process.once('message', ({ point, restarting }) => {
    if (!point) process.exit(restarting ? 0 : 9);
    process.send({ point, seq: restarting ? 11 : 2 });
    setTimeout(() => process.exit(8), 5000);
  });`);
  await assert.rejects(supervise(child, env, { events, path }, ['session', 'merge']), /completion/);
  assert.deepEqual(events, [
    { point: 'session', seq: 2, signal: 'SIGKILL' }, { point: 'merge', seq: 11, signal: 'SIGKILL' },
  ]);
  assert.equal(JSON.parse(readFileSync(join(path, 'observations.json'))).responses, 0);
});

test('missing production assembly fails before a model or a replacement engine can run', async t => {
  const { supervise } = await import('../lib/station.mjs');
  const { env } = fixture(t);
  const path = mkdtempSync(join(env.HOME, 'result-'));
  const events = [];
  const child = join(path, 'unavailable.mjs');
  writeFileSync(child, `process.on('message', () => process.exit(7));`);
  await assert.rejects(supervise(child, env, { events, path }, []), /7/);
  assert.deepEqual(events, []);
});
