// carries: acp.ts fixtures/acp.mjs ../frame/acp.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { allowAll } from '../access/index.ts';
import { acpStateName, createAcpAdapter } from './acp.ts';
import type { Runtime } from './types.ts';

const fixture = new URL('./fixtures/acp.mjs', import.meta.url);
const opts = { timeout: 30_000 };
type Entry = Record<string, any>;

async function environment(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-acp-adapter-'));
  const cwd = join(root, 'work');
  const stateDir = join(root, 'state');
  const executable = join(root, 'acp.mjs');
  const log = join(root, 'fixture.jsonl');
  await mkdir(cwd);
  await mkdir(stateDir);
  await copyFile(fixture, executable);
  await chmod(executable, 0o700);
  const active: Runtime[] = [];
  t.after(async () => {
    for (const runtime of active) { try { await runtime.close(); } catch { /* already closed */ } }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  function adapter(config: { args?: readonly string[]; env?: Record<string, string> } = {}) {
    return createAcpAdapter(() => executable, {
      args: config.args,
      env: { PF_ACP_FIXTURE_LOG: log, ...config.env },
    });
  }
  async function launch(config: { args?: readonly string[]; env?: Record<string, string> } = {}) {
    const events: Entry[] = [];
    const records: string[] = [];
    let exits = 0;
    const exit = Promise.withResolvers<Error | undefined>();
    const runtime = await adapter(config).start({
      id: randomUUID(), cwd, stateDir, access: undefined,
      onEvent: event => events.push(event),
      onRecord: line => records.push(line),
      onExit: error => { exits++; exit.resolve(error); },
    });
    active.push(runtime);
    return { runtime, events, records, exit: exit.promise, exits: () => exits };
  }
  async function entries(): Promise<Entry[]> {
    const text = await readFile(log, 'utf8').catch(() => '');
    return text.trim() ? text.trim().split('\n').map(line => JSON.parse(line) as Entry) : [];
  }
  async function pidOfLaunch(index: number): Promise<number> {
    const launches = (await entries()).filter(entry => entry.kind === 'launch');
    assert.ok(launches[index], `missing launch ${index}`);
    return launches[index].pid;
  }
  return { root, cwd, stateDir, log, adapter, launch, entries, pidOfLaunch };
}

const methods = (entries: Entry[], pid: number) => entries
  .filter(entry => entry.pid === pid && entry.kind === 'recv' && typeof entry.message?.method === 'string')
  .map(entry => entry.message.method as string);

async function waitIdle(runtime: Runtime): Promise<void> {
  const deadline = Date.now() + 5000;
  while (runtime.options!().busy) {
    if (Date.now() > deadline) assert.fail('ACP runtime stayed busy');
    await pause(10);
  }
}

test('initialize negotiates capabilities, session/new persists its id and resume skips load and replay', opts, async t => {
  const h = await environment(t);
  const first = await h.launch();
  assert.equal(first.runtime.access!(), allowAll);
  assert.equal(first.runtime.permissionsBusy!(), false);
  assert.equal(await first.runtime.commands!(), undefined);
  assert.deepEqual(first.runtime.options!(), { model: { id: 'acp-fixture-model' }, busy: false });
  const saved = JSON.parse(await readFile(join(h.stateDir, acpStateName), 'utf8'));
  assert.match(saved.sessionId, /^acp-fixture-\d+-1$/);
  await first.runtime.prompt('hello');
  await waitIdle(first.runtime);
  await first.runtime.close();
  assert.equal(await first.exit, undefined);
  assert.equal(first.exits(), 1);
  assert.deepEqual(first.events, []);

  const firstPid = await h.pidOfLaunch(0);
  const firstEntries = await h.entries();
  assert.deepEqual(methods(firstEntries, firstPid), ['initialize', 'session/new', 'session/prompt']);
  const initialize = firstEntries.find(entry => entry.pid === firstPid && entry.message?.method === 'initialize')!.message;
  assert.equal(initialize.params.protocolVersion, 1);
  assert.equal(typeof initialize.params.clientCapabilities, 'object');
  const created = firstEntries.find(entry => entry.pid === firstPid && entry.message?.method === 'session/new')!.message;
  assert.deepEqual(created.params, { cwd: h.cwd, mcpServers: [] });

  const second = await h.launch();
  assert.equal(second.runtime.options!().model?.id, 'acp-fixture-model');
  await second.runtime.prompt('resumed prompt');
  await waitIdle(second.runtime);
  await second.runtime.close();
  assert.equal(await second.exit, undefined);
  const secondPid = await h.pidOfLaunch(1);
  const secondEntries = await h.entries();
  assert.deepEqual(methods(secondEntries, secondPid), ['initialize', 'session/resume', 'session/prompt']);
  assert.ok(!methods(secondEntries, secondPid).includes('session/load'));
  assert.equal(JSON.parse(await readFile(join(h.stateDir, acpStateName), 'utf8')).sessionId, saved.sessionId);
});

test('resume refusal, unknown id, missing capability, bad mapping and bad protocol fail clearly without new or load', opts, async t => {
  const h = await environment(t);
  const seed = await h.launch();
  await seed.runtime.close();
  await seed.exit;

  for (const [args, pattern] of [
    [['--resume=reject'], /ACP session\/resume failed \(-32002\): fixture resume refused/],
    [['--resume=unknown'], /ACP session\/resume failed \(-32001\): fixture session not found/],
  ] as const) {
    await assert.rejects(h.launch({ args }), pattern);
  }
  let entries = await h.entries();
  let lastPid = entries.filter(entry => entry.kind === 'launch').at(-1)!.pid;
  assert.deepEqual(methods(entries, lastPid), ['initialize', 'session/resume']);

  await assert.rejects(h.launch({ args: ['--no-resume-cap'] }), /does not support session\/resume/);
  entries = await h.entries();
  lastPid = entries.filter(entry => entry.kind === 'launch').at(-1)!.pid;
  assert.deepEqual(methods(entries, lastPid), ['initialize']);

  const before = entries.filter(entry => entry.kind === 'launch').length;
  await writeFile(join(h.stateDir, acpStateName), JSON.stringify({ version: 1 }));
  await assert.rejects(h.launch(), /no session id; refusing to create a new session/);
  await writeFile(join(h.stateDir, acpStateName), '{broken');
  await assert.rejects(h.launch(), /not valid JSON; refusing to create a new session/);
  assert.equal((await h.entries()).filter(entry => entry.kind === 'launch').length, before);

  await rm(join(h.stateDir, acpStateName));
  await assert.rejects(h.launch({ args: ['--protocol=2'] }), /Unsupported ACP protocol version: 2/);
  entries = await h.entries();
  lastPid = entries.filter(entry => entry.kind === 'launch').at(-1)!.pid;
  assert.deepEqual(methods(entries, lastPid), ['initialize']);
  await assert.rejects(h.launch({ args: ['--init-error=1'] }), /ACP initialize failed \(-32000\): fixture initialize refused/);
});

test('chunked and batched frames, unknown requests and error responses leave the runtime usable', opts, async t => {
  const h = await environment(t);
  const live = await h.launch();
  for (const prompt of ['chunked', 'batch', 'unknown-request']) {
    await live.runtime.prompt(prompt);
    await waitIdle(live.runtime);
  }
  assert.ok(live.records.some(line => line.includes('chunk one')));
  assert.ok(live.records.some(line => line.includes('batch thought')));
  assert.ok(live.records.some(line => line.includes('unknown error -32601')));
  const pid = await h.pidOfLaunch(0);
  const entries = await h.entries();
  const unknown = entries.find(entry => entry.pid === pid && entry.kind === 'recv' &&
    typeof entry.message?.id === 'string' && entry.message.id.startsWith('unknown-'));
  assert.ok(unknown, 'the unknown request got a response');
  assert.equal(unknown.message.error.code, -32601);
  assert.ok(entries.some(entry => entry.pid === pid && entry.kind === 'send' && entry.chunked === true));
  assert.ok(entries.some(entry => entry.pid === pid && entry.kind === 'send' && entry.batched === true));

  await assert.rejects(live.runtime.configure!({ model: { id: 'nope' } }), /ACP session\/set_model failed \(-32602\): unknown model/);
  await live.runtime.configure!({ model: { id: 'acp-fixture-alt' } });
  assert.equal(live.runtime.options!().model?.id, 'acp-fixture-alt');
  await assert.rejects(live.runtime.configure!({ model: { id: 'acp-fixture-alt' }, effort: 'low' }), /does not support effort/);
  await live.runtime.prompt('still alive');
  await waitIdle(live.runtime);
  assert.deepEqual(live.events, []);
  assert.deepEqual(methods(await h.entries(), pid).filter(method => method === 'session/prompt').length, 4);
});

test('cancel sends session/cancel, settles the turn and lets the next prompt continue', opts, async t => {
  const h = await environment(t);
  const live = await h.launch();
  await live.runtime.abort();
  await live.runtime.prompt('cancel');
  const deadline = Date.now() + 3000;
  while (!live.runtime.options!().busy) {
    if (Date.now() > deadline) assert.fail('the cancel turn never became busy');
    await pause(10);
  }
  await live.runtime.abort();
  await waitIdle(live.runtime);
  const pid = await h.pidOfLaunch(0);
  const entries = await h.entries();
  const cancel = entries.find(entry => entry.pid === pid && entry.kind === 'recv' && entry.message?.method === 'session/cancel');
  assert.ok(cancel);
  assert.equal(cancel.message.params.sessionId, JSON.parse(await readFile(join(h.stateDir, acpStateName), 'utf8')).sessionId);
  await live.runtime.prompt('after cancel');
  await waitIdle(live.runtime);
  assert.deepEqual(live.events, []);
  await live.runtime.close();
  assert.equal(await live.exit, undefined);
});

test('process exit ends a pending prompt and a late old-process frame reaches no callback', opts, async t => {
  const h = await environment(t);
  const dying = await h.launch();
  await dying.runtime.prompt('exit');
  const error = await dying.exit;
  assert.ok(error instanceof Error);
  assert.match(error.message, /ACP exited \(3\)/);
  await waitIdle(dying.runtime);
  await dying.runtime.close();
  assert.equal(dying.exits(), 1);

  const late = await h.launch({ args: ['--late-ms=120'] });
  await late.runtime.prompt('hello');
  await waitIdle(late.runtime);
  const before = late.records.length;
  await late.runtime.close();
  assert.equal(await late.exit, undefined);
  assert.equal(late.exits(), 1);
  assert.ok(late.records.slice(before).every(line => !line.includes('late frame')));
  assert.ok(late.records.every(line => !line.includes('late frame')));
  assert.deepEqual(late.events, []);
});

test('a prompt write into a closed stdin fails and the runtime closes cleanly', opts, async t => {
  const h = await environment(t);
  const dead = await h.launch({ args: ['--close-stdin-after=session/new'] });
  await pause(100);
  await assert.rejects(dead.runtime.prompt('cannot write'), /not accepting commands|stdio closed|EPIPE|closed/);
  await dead.runtime.close();
  const error = await dead.exit;
  assert.ok(error instanceof Error);
  assert.equal(dead.exits(), 1);
});
