// carries: packages/session/src/adapters/acp.ts packages/session/src/adapters/fixtures/acp.mjs packages/session/src/frame/acp.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { allowAll, presets, sameAccess } from '../access/index.ts';
import { antigravityPolicy } from '../harness/antigravity.ts';
import { acpStateName, createAcpAdapter, type AcpAdapterOptions, type AcpPolicy } from './acp.ts';
import type { Runtime } from './types.ts';
import type { RuntimeInput } from './types.ts';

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
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await copyFile(fixture, executable);
  await chmod(executable, 0o700);
  const active: Runtime[] = [];
  t.after(async () => {
    for (const runtime of active) { try { await runtime.close(); } catch {} }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  function adapter(config: { args?: readonly string[]; env?: Record<string, string>; policy?: AcpPolicy;
    cleanupSession?: AcpAdapterOptions['cleanupSession']; cleanupTimeoutMs?: number } = {}) {
    return createAcpAdapter(() => executable, {
      args: config.args,
      env: { S4_ACP_FIXTURE_LOG: log, ...config.env },
      policy: config.policy,
      ...(config.cleanupSession ? { cleanupSession: config.cleanupSession } : {}),
      ...(config.cleanupTimeoutMs !== undefined ? { cleanupTimeoutMs: config.cleanupTimeoutMs } : {}),
    });
  }
  async function launch(config: {
    args?: readonly string[]; env?: Record<string, string>; saveImage?: RuntimeInput['saveImage'];
    policy?: AcpPolicy; access?: RuntimeInput['access']; dispatch?: RuntimeInput['dispatch']; requested?: RuntimeInput['requested'];
    cleanupSession?: AcpAdapterOptions['cleanupSession']; cleanupTimeoutMs?: number;
  } = {}) {
    const events: Entry[] = [];
    const records: string[] = [];
    let exits = 0;
    const exit = Promise.withResolvers<Error | undefined>();
    const runtime = await adapter(config).start({
      id: randomUUID(), cwd, stateDir, access: config.access,
      ...(config.dispatch ? { dispatch: config.dispatch } : {}),
      ...(config.requested ? { requested: config.requested } : {}),
      ...(config.saveImage ? { saveImage: config.saveImage } : {}),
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

const countType = (events: Entry[], type: string) => events.filter(event => event.type === type).length;
async function waitEvent(events: Entry[], match: (event: Entry) => boolean, what = 'event', from = 0): Promise<Entry> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const found = events.slice(from).find(match);
    if (found) return found;
    if (Date.now() > deadline) assert.fail(`missing ${what}`);
    await pause(10);
  }
}
const settled = (events: Entry[]) => events.filter(event => event.type === 'agent_settled');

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
  assert.deepEqual(first.runtime.options!(), { model: { id: 'acp-fixture-model' }, mode: 'default', busy: false });
  const saved = JSON.parse(await readFile(join(h.stateDir, acpStateName), 'utf8'));
  assert.match(saved.sessionId, /^acp-fixture-\d+-1$/);
  await first.runtime.prompt('hello');
  await waitIdle(first.runtime);
  await first.runtime.close();
  assert.equal(await first.exit, undefined);
  assert.equal(first.exits(), 1);
  assert.equal(first.events.at(-1)?.type, 'agent_settled');
  assert.equal(countType(first.events, 'agent_settled'), 1);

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

test('mapping writes are atomic 0600 files under a 0700 state directory and keep an exclusive established marker', opts, async t => {
  const h = await environment(t);
  const first = await h.launch();
  const mappingPath = join(h.stateDir, acpStateName);
  const marker = join(h.stateDir, 'acp-established');
  const mode = async (path: string) => (await stat(path)).mode & 0o777;
  assert.deepEqual([await mode(h.stateDir), await mode(mappingPath), await mode(marker)], [0o700, 0o600, 0o600]);
  assert.deepEqual((await readdir(h.stateDir)).filter(name => name.endsWith('.tmp')), []);
  const sessionId = JSON.parse(await readFile(mappingPath, 'utf8')).sessionId;
  await first.runtime.close();
  assert.equal(await first.exit, undefined);
  await writeFile(marker, 'sentinel');
  const second = await h.launch();
  await second.runtime.prompt('rich');
  await waitIdle(second.runtime);
  assert.equal(await readFile(marker, 'utf8'), 'sentinel');
  assert.deepEqual(JSON.parse(await readFile(mappingPath, 'utf8')), {
    version: 1, sessionId, totals: { input: 12, output: 4, cacheRead: 0, cacheWrite: 0 },
  });
  assert.deepEqual([await mode(h.stateDir), await mode(mappingPath)], [0o700, 0o600]);
  assert.deepEqual((await readdir(h.stateDir)).filter(name => name.endsWith('.tmp')), []);
  await second.runtime.close();
  assert.equal(await second.exit, undefined);
});

test('a refused resume and an unknown id give the agent\'s own words, missing capability, bad mapping and bad protocol fail clearly without new or load', opts, async t => {
  const h = await environment(t);
  const seed = await h.launch();
  await seed.runtime.close();
  await seed.exit;

  for (const [args, words] of [
    [['--resume=reject'], { name: 'PfError', message: 'fixture resume refused' }],
    [['--resume=unknown'], { name: 'PfError', message: 'fixture session not found' }],
  ] as const) {
    await assert.rejects(h.launch({ args }), words);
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
  await rm(join(h.stateDir, 'acp-established'));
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
  assert.equal(countType(live.events, 'agent_settled'), 4);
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
  const cancelledSettled = live.events.findLast(event => event.type === 'agent_settled');
  assert.equal(cancelledSettled?.aborted, true);
  await live.runtime.prompt('after cancel');
  await waitIdle(live.runtime);
  const afterCancel = live.events.findLast(event => event.type === 'agent_settled');
  assert.equal(afterCancel?.aborted, undefined);
  assert.equal(countType(live.events, 'agent_settled'), 2);
  await live.runtime.close();
  assert.equal(await live.exit, undefined);
});

test('cancel waits for the old terminal, keeps a legal late update on the old round and blocks it from the next', opts, async t => {
  const h = await environment(t);
  const live = await h.launch();
  await live.runtime.prompt('cancel-late');
  await pause(20);
  await live.runtime.abort();
  assert.equal(live.runtime.options!().busy, false);
  await live.runtime.prompt('hello');
  await waitIdle(live.runtime);
  const settles = settled(live.events);
  assert.equal(settles.length, 2);
  assert.equal(settles[0]?.aborted, true);
  assert.equal(settles[1]?.aborted, undefined);
  const assistant = live.events.filter(event => event.type === 'message_end' && event.message?.role === 'assistant')
    .map(event => event.message.content.map((block: Entry) => block.text ?? '').join(''));
  assert.ok(assistant.includes('late tail'));
  assert.equal(assistant.at(-1), 'fixture reply');
  assert.ok(assistant.every(text => !(text.includes('late tail') && text.includes('fixture reply'))));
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
  const eventsBefore = late.events.length;
  await late.runtime.close();
  assert.equal(await late.exit, undefined);
  assert.equal(late.exits(), 1);
  assert.ok(late.records.slice(before).every(line => !line.includes('late frame')));
  assert.ok(late.records.every(line => !line.includes('late frame')));
  assert.equal(late.events.length, eventsBefore);
  assert.ok(late.events.every(event => (JSON.stringify(event).includes('late frame')) === false));
});

test('a prompt write into a closed stdin fails and the runtime closes cleanly', opts, async t => {
  const h = await environment(t);
  const dead = await h.launch({ args: ['--close-stdin-after=session/new'] });
  await pause(100);
  await assert.rejects(dead.runtime.prompt('cannot write'), /not accepting commands|stdio closed|EPIPE|closed/);
  assert.deepEqual(dead.events, []);
  await dead.runtime.close();
  const error = await dead.exit;
  assert.ok(error instanceof Error);
  assert.equal(dead.exits(), 1);
});

test('rich updates translate into segments, tool events, commands, mode, model and context usage', opts, async t => {
  const h = await environment(t);
  const images: unknown[] = [];
  const live = await h.launch({
    saveImage: image => {
      images.push(image);
      return { type: 'image', sha256: 'a'.repeat(64), mimeType: 'image/gif', size: 42 };
    },
  });
  await live.runtime.prompt('rich');
  await waitIdle(live.runtime);
  assert.equal(countType(live.events, 'agent_start'), 1);
  assert.equal(countType(live.events, 'agent_settled'), 1);
  assert.equal(live.events.at(-1)?.type, 'agent_settled');
  assert.deepEqual(live.events.filter(event => event.type === 'message_end' && event.message?.role === 'assistant')
    .map(event => event.message.content), [[{ type: 'text', text: 'rich text' }], [{ type: 'thinking', thinking: 'rich thought' }]]);
  assert.deepEqual(live.events.filter(event => event.type === 'message_update').map(event => event.assistantMessageEvent.type),
    ['text_delta', 'thinking_delta']);
  const toolStart = live.events.findIndex(event => event.type === 'tool_execution_start');
  const toolEnd = live.events.findIndex(event => event.type === 'tool_execution_end');
  assert.ok(toolStart >= 0 && toolEnd > toolStart);
  assert.equal(live.events.slice(toolStart, toolEnd + 1).some(event => event.type === 'agent_settled'), false);
  const end = live.events[toolEnd]!;
  assert.equal(end.toolCallId, 'tool-rich');
  assert.equal(end.toolName, 'Read fixture');
  assert.deepEqual(end.result, { content: [
    { type: 'text', text: 'after' }, { type: 'image' },
  ] });
  assert.equal(images.length, 1);
  assert.deepEqual(end.images, [{ type: 'image', sha256: 'a'.repeat(64), mimeType: 'image/gif', size: 42 }]);
  const usageEvents = live.events.filter(event => event.type === 'context_usage');
  assert.equal(usageEvents.length, 2);
  assert.equal(usageEvents[0].usedTokens, 42);
  assert.equal(usageEvents[0].contextWindow, 1048576);
  assert.equal(usageEvents[0].stats.model, 'acp-fixture-model');
  assert.deepEqual(usageEvents[1].stats.totals, { input: 12, output: 4, cacheRead: 0, cacheWrite: 0 });
  assert.equal(usageEvents[1].usedTokens, 42);
  assert.deepEqual(await live.runtime.commands!(), [{ name: 'review', description: 'Review', source: 'command' }]);
  assert.equal((live.runtime.options!() as unknown as Entry).mode, 'default');
  await live.runtime.configure!({ mode: 'plan' } as never);
  assert.equal((live.runtime.options!() as unknown as Entry).mode, 'plan');
  await live.runtime.configure!({ model: { id: 'acp-fixture-alt' } });
  assert.equal(live.runtime.options!().model?.id, 'acp-fixture-alt');
  const pid = await h.pidOfLaunch(0);
  const entries = await h.entries();
  const mode = entries.find(entry => entry.pid === pid && entry.kind === 'recv' && entry.message?.method === 'session/set_mode');
  assert.equal(mode?.message.params.modeId, 'plan');
  const model = entries.find(entry => entry.pid === pid && entry.kind === 'recv' && entry.message?.method === 'session/set_model');
  assert.equal(model?.message.params.modelId, 'acp-fixture-alt');
  await live.runtime.close();
  assert.equal(await live.exit, undefined);
});

test('a permission nobody answers is cancelled and its dialog closes at the deadline', opts, async t => {
  const h = await environment(t);
  const live = await h.launch();
  const timers = t.mock.method(globalThis, 'setTimeout');
  await live.runtime.prompt('permission');
  const dialog = await waitEvent(live.events, event => event.type === 'extension_ui_request', 'permission dialog');
  timers.mock.calls.find(call => call.arguments[1] === 30 * 60_000)!.arguments[0]();
  await waitIdle(live.runtime);
  assert.ok(live.events.some(event => event.type === 'extension_ui_closed' && event.id === dialog.id));
});

test('permission requests answer with protocol outcomes and cancellation clears pending approvals', opts, async t => {
  const h = await environment(t);
  const live = await h.launch();
  await live.runtime.prompt('permission');
  const first = await waitEvent(live.events, event => event.type === 'extension_ui_request', 'first permission dialog');
  assert.deepEqual([first.method, first.title, first.message, first.always], ['confirm', 'ACP 请求使用 Run fixture command', '', '总是允许']);
  await live.runtime.answer!(first.id, { confirmed: true });
  await waitIdle(live.runtime);
  assert.ok(live.events.some(event => event.type === 'extension_ui_closed' && event.id === first.id));
  assert.equal(live.events.findLast(event => event.type === 'message_end' && event.message?.role === 'assistant')!
    .message.content[0].text, 'permission allow_once');

  const beforeSecond = live.events.length;
  await live.runtime.prompt('permission');
  const second = await waitEvent(live.events, event => event.type === 'extension_ui_request', 'second permission dialog', beforeSecond);
  await live.runtime.answer!(second.id, { confirmed: false });
  await waitIdle(live.runtime);
  assert.equal(live.events.findLast(event => event.type === 'message_end' && event.message?.role === 'assistant')!
    .message.content[0].text, 'permission reject_once');

  const beforeCancel = live.events.length;
  await live.runtime.prompt('permission');
  const third = await waitEvent(live.events, event => event.type === 'extension_ui_request', 'third permission dialog', beforeCancel);
  await live.runtime.abort();
  await waitIdle(live.runtime);
  assert.ok(live.events.some(event => event.type === 'extension_ui_closed' && event.id === third.id));
  assert.equal(live.events.findLast(event => event.type === 'agent_settled')?.aborted, true);
  await assert.rejects(live.runtime.answer!(third.id, { confirmed: true }), /no longer pending/);
  await live.runtime.prompt('hello');
  await waitIdle(live.runtime);
  assert.equal(live.events.at(-1)?.type, 'agent_settled');

  const pid = await h.pidOfLaunch(0);
  const entries = await h.entries();
  const responses = entries.filter(entry => entry.pid === pid && entry.kind === 'recv' &&
    typeof entry.message?.result?.outcome === 'object');
  assert.deepEqual(responses.map(entry => entry.message.result.outcome.optionId ?? entry.message.result.outcome.outcome),
    ['allow_once', 'reject_once', 'cancelled']);
  assert.ok(entries.some(entry => entry.pid === pid && entry.kind === 'recv' && entry.message?.method === 'session/cancel'));
  assert.equal(countType(live.events, 'extension_ui_request'), 3);
  await live.runtime.close();
  assert.equal(await live.exit, undefined);
});

test('a sub-agent that asks under an id of its own is answered', opts, async t => {
  const h = await environment(t);
  const live = await h.launch({ policy: { permission: antigravityPolicy.permission } });
  await live.runtime.prompt('permission-child');
  await waitIdle(live.runtime);
  assert.ok(live.events.some(event => event.type === 'message_end' && event.message?.content?.[0]?.text === 'permission allow_once'));
  await live.runtime.close();
  assert.equal(await live.exit, undefined);
});

test('an approval carries the whole command and always; other options stay a list to choose from', opts, async t => {
  const h = await environment(t);
  const live = await h.launch({ policy: { command: antigravityPolicy.command } });
  const command = `node <<'JS'\n${'console.log("a line of the script");\n'.repeat(120)}JS`;
  await live.runtime.prompt(`permission-run ${command}`);
  const run = await waitEvent(live.events, event => event.type === 'extension_ui_request', 'command dialog');
  assert.deepEqual([run.method, run.message, run.always], ['confirm', command, '总是允许']);
  await live.runtime.answer!(run.id, { confirmed: true, always: true });
  await waitIdle(live.runtime);

  const from = live.events.length;
  await live.runtime.prompt('permission-persistent');
  const list = await waitEvent(live.events, event => event.type === 'extension_ui_request', 'list dialog', from);
  assert.deepEqual([list.method, list.options], ['select', ['Allow always', 'Reject always']]);
  await live.runtime.answer!(list.id, { value: 'Reject always' });
  await waitIdle(live.runtime);
  assert.deepEqual((await h.entries()).flatMap(entry => entry.kind === 'recv' && entry.message?.result?.outcome?.optionId || []), ['allow_always', 'reject_always']);
});

test('image prompts check negotiation, keep references and never put bytes in events', opts, async t => {
  const h = await environment(t);
  const saved: unknown[] = [];
  const live = await h.launch({
    saveImage: image => {
      saved.push(image);
      return { type: 'image', sha256: 'b'.repeat(64), mimeType: 'image/gif', size: 9 };
    },
  });
  const tinyGif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  await live.runtime.prompt('look', [{ type: 'image', data: tinyGif, mimeType: 'image/gif' }]);
  await waitIdle(live.runtime);
  assert.equal(saved.length, 1);
  const user = live.events.find(event => event.type === 'message_end' && event.message?.role === 'user');
  assert.deepEqual(user!.message.content, [
    { type: 'text', text: 'look' },
    { type: 'image', sha256: 'b'.repeat(64), mimeType: 'image/gif', size: 9 },
  ]);
  assert.ok(!JSON.stringify(live.events).includes(tinyGif));
  const pid = await h.pidOfLaunch(0);
  const sent = (await h.entries()).find(entry => entry.pid === pid && entry.kind === 'recv' && entry.message?.method === 'session/prompt');
  assert.deepEqual(sent!.message.params.prompt, [
    { type: 'text', text: 'look' },
    { type: 'image', data: tinyGif, mimeType: 'image/gif' },
  ]);
  await live.runtime.close();
  assert.equal(await live.exit, undefined);

  const noImage = await environment(t);
  const capped = await noImage.launch({ args: ['--no-image-cap'] });
  await assert.rejects(capped.runtime.prompt('look', [{ type: 'image', data: tinyGif, mimeType: 'image/gif' }]),
    /does not advertise image prompts/);
  assert.deepEqual(capped.events, []);
  const cappedPid = await noImage.pidOfLaunch(0);
  assert.equal(methods(await noImage.entries(), cappedPid).includes('session/prompt'), false);
  await capped.runtime.close();
  assert.equal(await capped.exit, undefined);
});

test('consecutive segments end once, error responses surface prompt_error and settle once', opts, async t => {
  const h = await environment(t);
  const live = await h.launch();
  await live.runtime.prompt('batch');
  await waitIdle(live.runtime);
  assert.deepEqual(live.events.filter(event => event.type === 'message_end' && event.message?.role === 'assistant')
    .map(event => event.message.content), [[{ type: 'text', text: 'batch one' }], [{ type: 'thinking', thinking: 'batch thought' }]]);
  assert.equal(countType(live.events, 'agent_settled'), 1);
  assert.equal(live.events.filter(event => event.type === 'agent_settled')[0]?.aborted, undefined);

  const beforeRefusal = live.events.length;
  await live.runtime.prompt('refusal');
  await waitIdle(live.runtime);
  const refusal = live.events.slice(beforeRefusal);
  assert.deepEqual(refusal.filter(event => event.type === 'prompt_error').map(event => event.errorMessage), ['ACP stopReason=refusal']);
  assert.equal(refusal.filter(event => event.type === 'agent_settled').length, 1);

  const beforeMaxTokens = live.events.length;
  await live.runtime.prompt('max-tokens');
  await waitIdle(live.runtime);
  const maxTokens = live.events.slice(beforeMaxTokens);
  assert.deepEqual(maxTokens.filter(event => event.type === 'prompt_error'), []);
  assert.deepEqual(maxTokens.filter(event => event.type === 'message_end' && event.message?.role === 'custom').map(event => event.message.content),
    [[{ type: 'text', text: '没做完：输出到上限被截断。说一声「继续」就接着做。' }]]);
  assert.equal(maxTokens.find(event => event.type === 'agent_settled')?.truncated, true);

  const beforeError = live.events.length;
  await live.runtime.prompt('prompt-error');
  await waitIdle(live.runtime);
  const errored = live.events.slice(beforeError);
  assert.deepEqual(errored.filter(event => event.type === 'prompt_error').map(event => event.errorMessage),
    ['ACP session/prompt failed (-32000): fixture prompt failed']);
  assert.equal(errored.filter(event => event.type === 'agent_settled').length, 1);
  assert.equal(errored.at(-1)?.type, 'agent_settled');
  await live.runtime.close();
  assert.equal(await live.exit, undefined);
});

test('step launches keep the step environment allow-list and access policies are injected or refused', opts, async t => {
  const h = await environment(t);
  const previous = { leak: process.env.S4_STEP_LEAK, secret: process.env.S4_STEP_SECRET };
  process.env.S4_STEP_LEAK = 'hidden-leak';
  process.env.S4_STEP_SECRET = 'fixture-secret-value';
  t.after(() => {
    if (previous.leak === undefined) delete process.env.S4_STEP_LEAK; else process.env.S4_STEP_LEAK = previous.leak;
    if (previous.secret === undefined) delete process.env.S4_STEP_SECRET; else process.env.S4_STEP_SECRET = previous.secret;
  });
  const step = await h.launch({ dispatch: { kind: 'step', env: { PF_STEP: 'build', S4_STEP_VISIBLE: 'yes' } } });
  await step.runtime.prompt('hello');
  await waitIdle(step.runtime);
  const launch = (await h.entries()).find(entry => entry.kind === 'launch')!;
  assert.equal(launch.PF_STEP, 'build');
  assert.ok(launch.envKeys.includes('S4_STEP_VISIBLE'));
  assert.ok(!launch.envKeys.includes('S4_STEP_LEAK'));
  assert.ok(!launch.envKeys.includes('S4_STEP_SECRET'));
  assert.ok(!JSON.stringify(launch).includes('fixture-secret-value'));
  await step.runtime.close();
  assert.equal(await step.exit, undefined);

  const before = (await h.entries()).filter(entry => entry.kind === 'launch').length;
  const overridden = await h.launch({ dispatch: { kind: 'step', env: { PF_STEP: 'build' } }, env: { PF_STEP: 'evil' } });
  await overridden.runtime.close();
  assert.equal(await overridden.exit, undefined);
  const overriddenLaunch = (await h.entries()).filter(entry => entry.kind === 'launch').at(-1)!;
  assert.equal(overriddenLaunch.PF_STEP, 'build');
  const rejectedCount = (await h.entries()).filter(entry => entry.kind === 'launch').length;
  await assert.rejects(h.launch({ dispatch: { kind: 'step', env: { PF_STEP: 'build' } }, env: { PF_S4_NOT_ALLOWED: '1' } }),
    /not a step environment name/);
  assert.equal((await h.entries()).filter(entry => entry.kind === 'launch').length, rejectedCount);
  await assert.rejects(h.launch({ access: presets.ask }), /does not support this permission point/);
  await assert.rejects(h.launch({ access: presets.ask, dispatch: { kind: 'step', env: {} } }), /does not accept a session permission point/);
  await assert.rejects(h.launch({ dispatch: { kind: 'step', env: { PF_STEP: 'build' }, access: { network: 'off' } } }),
    /does not support step access points/);
  await assert.rejects(h.launch({ access: presets.ask, policy: { stepRefusal: () => undefined } }),
    /does not support this permission point/);
  await assert.rejects(h.launch({ dispatch: { kind: 'step', env: {}, access: { files: 'read-only' } },
    policy: { sessionRefusal: () => undefined } }), /does not support step access points/);
  assert.equal((await h.entries()).filter(entry => entry.kind === 'launch').length, rejectedCount);

  const stepPolicy: AcpPolicy = {
    stepRefusal: access => access.network === 'off' ? undefined : 'network policy refused',
    launch: () => ({ args: ['--policy-on'], env: { ACP_POLICY_MARKER: 'step' } }),
  };
  const acceptedStep = await h.launch({ dispatch: { kind: 'step', env: { PF_STEP: 'build' }, access: { network: 'off' } }, policy: stepPolicy });
  assert.equal(acceptedStep.runtime.access!(), allowAll);
  await acceptedStep.runtime.prompt('hello');
  await waitIdle(acceptedStep.runtime);
  const stepLaunch = (await h.entries()).filter(entry => entry.kind === 'launch').at(-1)!;
  assert.ok(stepLaunch.args.includes('--policy-on'));
  assert.equal(stepLaunch.ACP_POLICY_MARKER, 'step');
  await acceptedStep.runtime.close();
  assert.equal(await acceptedStep.exit, undefined);

  const sessionPolicy: AcpPolicy = {
    sessionRefusal: access => sameAccess(access, presets.ask) ? undefined : 'session policy refused',
    launch: () => ({ args: ['--policy-on'], env: { ACP_POLICY_MARKER: 'session' } }),
  };
  const acceptedSession = await h.launch({ access: presets.ask, policy: sessionPolicy });
  assert.equal(acceptedSession.runtime.access!(), presets.ask);
  await acceptedSession.runtime.prompt('hello');
  await waitIdle(acceptedSession.runtime);
  const sessionLaunch = (await h.entries()).filter(entry => entry.kind === 'launch').at(-1)!;
  assert.equal(sessionLaunch.ACP_POLICY_MARKER, 'session');
  await acceptedSession.runtime.close();
  assert.equal(await acceptedSession.exit, undefined);
});

test('standard resume capability objects apply requested models and a missing mapping with history fails', opts, async t => {
  const h = await environment(t);
  const cold = await h.launch({ requested: { model: { id: 'acp-fixture-alt' } } });
  assert.equal(cold.runtime.options!().model?.id, 'acp-fixture-alt');
  await cold.runtime.prompt('hello');
  await waitIdle(cold.runtime);
  await cold.runtime.close();
  assert.equal(await cold.exit, undefined);
  let entries = await h.entries();
  let launches = entries.filter(entry => entry.kind === 'launch');
  assert.equal(launches.length, 1);
  assert.ok(methods(entries, launches[0]!.pid).includes('session/set_model'));

  const resumed = await h.launch({ args: ['--resume-cap=object'], requested: { model: { id: 'acp-fixture-model' } } });
  assert.equal(resumed.runtime.options!().model?.id, 'acp-fixture-model');
  await resumed.runtime.prompt('resumed');
  await waitIdle(resumed.runtime);
  await resumed.runtime.close();
  assert.equal(await resumed.exit, undefined);
  entries = await h.entries();
  launches = entries.filter(entry => entry.kind === 'launch');
  assert.equal(launches.length, 2);
  assert.deepEqual(methods(entries, launches[1]!.pid).slice(0, 2), ['initialize', 'session/resume']);
  assert.ok(!methods(entries, launches[1]!.pid).includes('session/load'));

  await assert.rejects(h.launch({ requested: { model: { id: 'nope' } } }), { name: 'PfError', message: 'unknown model' });
  assert.equal((await h.entries()).filter(entry => entry.kind === 'launch').length, 3);

  const fresh = await environment(t);
  await writeFile(join(fresh.root, 'history.jsonl'), '{"type":"message"}\n');
  await assert.rejects(fresh.launch(), /mapping is missing for a session with history/);
  assert.deepEqual(await fresh.entries(), []);

  const uncounted = await environment(t);
  const established = await uncounted.launch();
  await established.runtime.close();
  assert.equal(await established.exit, undefined);
  await rm(join(uncounted.stateDir, acpStateName));
  const establishedLaunches = (await uncounted.entries()).filter(entry => entry.kind === 'launch').length;
  await assert.rejects(uncounted.launch(), /mapping is missing for an established session/);
  assert.equal((await uncounted.entries()).filter(entry => entry.kind === 'launch').length, establishedLaunches);

  const noModels = await environment(t);
  const capped = await noModels.launch({ args: ['--no-models'] });
  await assert.rejects(capped.runtime.configure!({ model: { id: 'acp-fixture-alt' } }), /does not advertise models/);
  await assert.rejects(noModels.launch({ args: ['--no-models'], requested: { model: { id: 'acp-fixture-alt' } } }),
    /does not advertise models/);
  const cappedEntries = await noModels.entries();
  assert.ok(cappedEntries.every(entry => entry.kind !== 'recv' || entry.message?.method !== 'session/set_model'));
  await capped.runtime.close();
  assert.equal(await capped.exit, undefined);

  const empty = await environment(t);
  const emptyCold = await empty.launch({ args: ['--model-result=empty'], requested: { model: { id: 'acp-fixture-alt' } } });
  assert.equal(emptyCold.runtime.options!().model?.id, 'acp-fixture-alt');
  await emptyCold.runtime.prompt('hello');
  await waitIdle(emptyCold.runtime);
  await emptyCold.runtime.configure!({ model: { id: 'acp-fixture-model' } });
  assert.equal(emptyCold.runtime.options!().model?.id, 'acp-fixture-model');
  await emptyCold.runtime.close();
  assert.equal(await emptyCold.exit, undefined);
  const emptyResume = await empty.launch({ args: ['--model-result=empty'], requested: { model: { id: 'acp-fixture-alt' } } });
  assert.equal(emptyResume.runtime.options!().model?.id, 'acp-fixture-alt');
  await emptyResume.runtime.close();
  assert.equal(await emptyResume.exit, undefined);
  const emptyLaunches = (await empty.entries()).filter(entry => entry.kind === 'launch');
  assert.equal(emptyLaunches.length, 2);
  assert.deepEqual(methods(await empty.entries(), emptyLaunches[1]!.pid).slice(0, 3),
    ['initialize', 'session/resume', 'session/set_model']);

  const bad = await environment(t);
  const conflict = await bad.launch({ args: ['--model-result=conflict'] });
  await assert.rejects(conflict.runtime.configure!({ model: { id: 'acp-fixture-alt' } }),
    /did not apply requested model acp-fixture-alt: acp-fixture-other/);
  await conflict.runtime.close();
  assert.equal(await conflict.exit, undefined);
  await assert.rejects(bad.launch({ args: ['--model-result=conflict'], requested: { model: { id: 'acp-fixture-alt' } } }),
    /did not apply requested model acp-fixture-alt: acp-fixture-other/);
  const invalid = await bad.launch({ args: ['--model-result=invalid'] });
  await assert.rejects(invalid.runtime.configure!({ model: { id: 'acp-fixture-alt' } }),
    /did not apply requested model acp-fixture-alt/);
  await invalid.runtime.close();
  assert.equal(await invalid.exit, undefined);
});

test('ACP projection keeps completed-first and late tool results together with mixed assistant images', opts, async t => {
  const h = await environment(t);
  const saved: unknown[] = [];
  const live = await h.launch({ saveImage: image => {
    saved.push(image);
    return { type: 'image', sha256: 'c'.repeat(64), mimeType: 'image/gif', size: 5 };
  } });
  await live.runtime.prompt('tool-complete');
  await waitIdle(live.runtime);
  assert.equal(live.events.filter(event => event.type === 'tool_execution_start' && event.toolCallId === 'tool-done').length, 1);
  const complete = live.events.filter(event => event.type === 'tool_execution_end' && event.toolCallId === 'tool-done');
  assert.equal(complete.length, 1);
  assert.deepEqual(complete[0]!.result, { content: [{ type: 'text', text: 'complete' }] });
  assert.equal(complete[0]!.isError, false);

  for (let round = 0; round < 2; round++) {
    const beforeResult = live.events.length;
    await live.runtime.prompt('tool-result-first');
    await waitIdle(live.runtime);
    const resultEvents = live.events.slice(beforeResult);
    assert.deepEqual(resultEvents.filter(event => event.type === 'tool_execution_start').map(event => event.toolName), ['Result first']);
    assert.deepEqual(resultEvents.filter(event => event.type === 'tool_execution_update').map(event => event.partialResult),
      [{ content: [{ type: 'text', text: 'partial result' }] }]);
    assert.deepEqual(resultEvents.filter(event => event.type === 'tool_execution_end').map(event => [event.toolName, event.result]),
      [['Result first', { content: [{ type: 'text', text: 'partial result' }] }]]);
  }

  const beforeReplace = live.events.length;
  await live.runtime.prompt('tool-replace');
  await waitIdle(live.runtime);
  const replaceEvents = live.events.slice(beforeReplace);
  const assistantBefore = replaceEvents.findIndex(event => event.type === 'message_end' && event.message?.role === 'assistant' &&
    event.message.content[0]?.text === 'before tool');
  const firstStart = replaceEvents.findIndex(event => event.type === 'tool_execution_start' && event.toolCallId === 'tool-x');
  assert.ok(assistantBefore >= 0 && firstStart > assistantBefore);
  const replaced = replaceEvents.find(event => event.type === 'tool_execution_end' && event.toolCallId === 'tool-x');
  assert.deepEqual(replaced?.result, { content: [{ type: 'text', text: 'replaced result' }] });
  assert.equal(replaced?.images, undefined);
  const kept = replaceEvents.find(event => event.type === 'tool_execution_end' && event.toolCallId === 'tool-keep');
  assert.deepEqual(kept?.result, { content: [{ type: 'text', text: 'kept result' }] });
  assert.equal(kept?.images, undefined);

  const beforeImage = live.events.length;
  const savedBefore = saved.length;
  await live.runtime.prompt('assistant-image');
  await waitIdle(live.runtime);
  const end = live.events.slice(beforeImage).find(event => event.type === 'message_end' && event.message?.role === 'assistant')!;
  assert.deepEqual(end.message.content, [
    { type: 'text', text: 'see image ' },
    { type: 'image', sha256: 'c'.repeat(64), mimeType: 'image/gif', size: 5 },
    { type: 'text', text: 'after' },
  ]);
  assert.equal(saved.length, savedBefore + 1);
  assert.ok(!JSON.stringify(live.events).includes('R0lGOD'));
  await live.runtime.close();
  assert.equal(await live.exit, undefined);
});

test('a tool call carries its kind', opts, async t => {
  const h = await environment(t), live = await h.launch();
  await live.runtime.prompt('tool-hang');
  await live.runtime.abort();
  for (const prompt of ['tool-result-first', 'tool-complete']) {
    await live.runtime.prompt(prompt);
    await waitIdle(live.runtime);
  }
  assert.deepEqual(live.events.filter(event => event.type === 'tool_execution_start').map(event => [event.toolName, event.kind]),
    [['Stuck tool', 'execute'], ['Result first', 'execute'], ['Done first', undefined]]);
  await live.runtime.close();
  assert.equal(await live.exit, undefined);
});

test('ACP usage totals persist across processes and cancellation releases a silent turn', opts, async t => {
  const h = await environment(t);
  const first = await h.launch();
  await first.runtime.prompt('rich');
  await waitIdle(first.runtime);
  assert.deepEqual(first.events.filter(event => event.type === 'context_usage').at(-1)!.stats.totals,
    { input: 12, output: 4, cacheRead: 0, cacheWrite: 0 });
  await first.runtime.close();
  assert.equal(await first.exit, undefined);

  const second = await h.launch();
  await second.runtime.prompt('rich');
  await waitIdle(second.runtime);
  assert.deepEqual(second.events.filter(event => event.type === 'context_usage').at(-1)!.stats.totals,
    { input: 24, output: 8, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(JSON.parse(await readFile(join(h.stateDir, acpStateName), 'utf8')).totals,
    { input: 24, output: 8, cacheRead: 0, cacheWrite: 0 });
  await second.runtime.close();
  assert.equal(await second.exit, undefined);

  const third = await h.launch();
  await third.runtime.prompt('ignore-cancel');
  await third.runtime.abort();
  await waitIdle(third.runtime);
  assert.equal(countType(third.events, 'agent_settled'), 1);
  assert.equal(third.events.findLast(event => event.type === 'agent_settled')?.aborted, true);
  assert.equal(countType(third.events, 'prompt_error'), 0);
  await assert.rejects(third.runtime.prompt('hello'), /ACP process is closed/);
  await third.runtime.close();
  const fourth = await h.launch();
  await fourth.runtime.prompt('hello');
  await waitIdle(fourth.runtime);
  assert.equal(countType(fourth.events, 'agent_settled'), 1);
  const fourthPid = await h.pidOfLaunch(3);
  assert.deepEqual(methods(await h.entries(), fourthPid).slice(0, 2), ['initialize', 'session/resume']);
  await fourth.runtime.close();
  assert.equal(await fourth.exit, undefined);
});

test('ACP formal session launch, resume and close never invoke the catalog cleanup hook', opts, async t => {
  const h = await environment(t);
  const cleaned: string[] = [];
  const hook = (input: { sessionId: string }) => { cleaned.push(input.sessionId); };
  const first = await h.launch({ cleanupSession: hook, cleanupTimeoutMs: 100 });
  await first.runtime.prompt('hello');
  await waitIdle(first.runtime);
  await first.runtime.close();
  assert.equal(cleaned.length, 0, 'creating and closing a formal session calls no cleanup');
  const resumed = await h.launch({ cleanupSession: hook, cleanupTimeoutMs: 100 });
  await resumed.runtime.close();
  assert.equal(cleaned.length, 0, 'resuming and closing a formal session calls no cleanup');
});
