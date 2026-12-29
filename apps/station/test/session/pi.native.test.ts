// carries: packages/session/src/adapters/*.ts packages/session/src/pi-extensions/* packages/session/src/store.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { agentEvent } from '@polyforge/contract';
import { later } from '../../../../test/fixtures/teardown.ts';
import {
  createPiAdapter, listPiForkAnchors, rewindPiSession, createPiExtensions, policyReasons as reasons,
  normalizeAccess as normalize, presets, piBackgroundOutput, stopPiBackground, projectNotice, subagentProjection,
  SESSION_RULES, type PiExtensionStatus, type ImageAttachment, type Runtime,
} from '@polyforge/session/host';
import { pi } from './adapters.ts';
import { agentPromptEverywhere, type Sent } from './agent-prompt.ts';
import { extensionsRoot, piHome, processEnv, real, textOf, toolsOf, until, versionOf, type Reply, type Wire } from './real-pi.ts';

function untimed(event: ReturnType<typeof agentEvent>) {
  if (event?.type !== 'message') return event;
  const { timestamp, ...message } = event.message;
  assert.ok(Number.isSafeInteger(timestamp) && timestamp! > 0);
  return { ...event, message };
}

const degradedReason = (status: PiExtensionStatus) => status.state === 'degraded' ? status.reason : '';

async function stationHome(...args: Parameters<typeof piHome>) {
  const home = await piHome(...args);
  processEnv(args[0], home.env);
  return home;
}

const bundled = () => createPiExtensions({ root: extensionsRoot });

test('Pi CLI RPC: streamed messages, image prompts, dialogs, abort, and native session resume', {
  skip: !real, timeout: 30_000,
}, async t => {
  let runtime: Runtime | undefined;
  const finishFirstReply = Promise.withResolvers<void>();
  const finishSteeredReply = Promise.withResolvers<void>();
  const { cwd, agentDir, stateDir, requests } = await stationHome(t, async (body, { chunk, done }) => {
    const message = textOf((body.messages as Wire[]).findLast(message => message.role === 'user'));
    chunk({ role: 'assistant', content: '你好\u2028Pi' });
    if (message === 'stop after first delta' || message === 'start after stop') return;
    if (message === 'queue test') {
      await finishFirstReply.promise;
      chunk({ tool_calls: [{ index: 0, id: 'fixture-read', type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: 'fixture.txt' }) },
      }] });
      chunk({}, 'tool_calls');
      return done();
    }
    if (message === 'steer with image') await finishSteeredReply.promise;
    chunk({ content: ' RPC' });
    chunk({}, 'stop');
    done();
  }, { models: [{ id: 'station-fixture', input: ['text', 'image'] }], settings: { images: { autoResize: false } } });
  later(t, () => {
    finishFirstReply.resolve();
    finishSteeredReply.resolve();
    runtime?.close();
  });
  const extDir = join(agentDir, 'extensions');
  await writeFile(join(cwd, 'fixture.txt'), 'fixture read result');
  await mkdir(extDir);
  await writeFile(join(extDir, 'station-fixture.ts'), `export default function (pi) {
    pi.registerCommand('fixture-confirm', { handler: async (_args, ctx) => {
      const answer = await ctx.ui.confirm('Confirm fixture', 'Proceed?');
      ctx.ui.notify('confirmed: ' + answer);
    } });
    pi.registerCommand('fixture-timeout', { handler: async (_args, ctx) => {
      await ctx.ui.select('Fixture timeout', ['One'], { timeout: 150 });
    } });
    pi.registerCommand('fixture-input', { handler: async (_args, ctx) => {
      const answer = await ctx.ui.input('Fixture input');
      ctx.ui.notify('input: ' + answer);
    } });
    pi.on('input', async (event, ctx) => {
      if (event.text === 'handled delivery') {
        ctx.ui.notify('handled by input hook');
        return { action: 'handled' };
      }
      if (event.text === 'queue after cancel' || event.text === 'start after stop') {
        await ctx.ui.confirm('Delay input', 'Wait for stop');
      }
      return { action: 'continue' };
    });
  }`);

  const id = randomUUID();
  const events: Wire[] = [];
  const exits: (Error | undefined)[] = [];
  const start = () => pi.start({ id, cwd, stateDir, access: undefined, onEvent: event => events.push(event), onExit: error => exits.push(error) });
  const eventAfter = (from: number, type: string) => until(() => events.slice(from).find(event => event.type === type));
  assert.equal(await pi.available(), true);
  runtime = await start();
  assert.equal(requests.length, 0);
  assert.equal(events.some(event => event.type === 'agent_start'), false);

  await runtime.prompt('第一条消息');
  await eventAfter(0, 'prompt_done');
  const wireEvents = events.map(event => untimed(agentEvent(event, id)));
  assert.deepEqual(wireEvents.filter(event => event?.type === 'message'), [
    { type: 'message', message: { role: 'user', text: '第一条消息' } },
    { type: 'message', message: { role: 'assistant', text: '你好\u2028Pi RPC', model: 'station-fixture', provider: 'fixture' } },
  ]);
  assert.ok(wireEvents.some(event => event?.type === 'snapshot'));
  assert.ok(wireEvents.some(event => event?.type === 'delta' && event.text === '你好\u2028Pi'));
  assert.ok(events.findIndex(event => event.type === 'agent_end') < events.findIndex(event => event.type === 'agent_settled'));
  assert.ok(events.findIndex(event => event.type === 'agent_settled') < events.findIndex(event => event.type === 'prompt_done'));
  const usage = await until(() => events.find(event => event.type === 'context_usage'));
  assert.ok(typeof usage.contextWindow === 'number' && usage.contextWindow > 0, JSON.stringify(usage));
  t.diagnostic(`usage: ${JSON.stringify(usage)}`);
  assert.equal((usage.stats as Wire).model, 'fixture/station-fixture');
  assert.equal((usage.stats as Wire).autoCompact, usage.contextWindow - 16_384);
  assert.deepEqual(toolsOf(requests[0]).sort(),
    ['Agent', 'ask_question', 'bash', 'bg_output', 'bg_run', 'bg_status', 'bg_stop', 'edit', 'find', 'get_subagent_result', 'grep', 'ls', 'read', 'steer_subagent', 'write']);

  let from = events.length;
  const confirming = runtime.prompt('/fixture-confirm');
  const confirm = await eventAfter(from, 'extension_ui_request');
  assert.equal(agentEvent(confirm, id)?.type, 'dialog');
  await runtime.answer!(String(confirm.id), { confirmed: true });
  await confirming;
  assert.deepEqual(await eventAfter(from, 'extension_ui_closed'), { type: 'extension_ui_closed', id: confirm.id });
  assert.ok(events.slice(from).some(event => event.method === 'notify' && event.message === 'confirmed: true'));
  assert.ok(events.slice(from).some(event => event.type === 'prompt_done'));
  assert.equal(events.slice(from).some(event => event.type === 'agent_start'), false);

  from = events.length;
  const timingOut = runtime.prompt('/fixture-timeout');
  const timed = await eventAfter(from, 'extension_ui_request');
  assert.equal(typeof timed.expiresAt, 'number');
  await timingOut;
  assert.deepEqual(await eventAfter(from, 'extension_ui_closed'), { type: 'extension_ui_closed', id: timed.id });

  from = events.length;
  const awaiting = runtime.prompt('/fixture-input');
  const input = await eventAfter(from, 'extension_ui_request');
  await runtime.abort();
  await awaiting;
  assert.deepEqual(await eventAfter(from, 'extension_ui_closed'), { type: 'extension_ui_closed', id: input.id });
  assert.deepEqual(await eventAfter(from, 'prompt_done'), { type: 'prompt_done', aborted: true });

  from = events.length;
  const startingLate = runtime.prompt('start after stop');
  await eventAfter(from, 'extension_ui_request');
  assert.equal(events.slice(from).some(event => event.type === 'agent_start'), false);
  await Promise.all([runtime.abort(), startingLate]);
  assert.deepEqual(await eventAfter(from, 'agent_settled'), { type: 'agent_settled', aborted: true });
  assert.deepEqual(await eventAfter(from, 'prompt_done'), { type: 'prompt_done', aborted: true });

  const image: ImageAttachment = {
    type: 'image', mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  };
  const providerImage = { type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data}` } };
  for (const caption of ['', '看这张图']) {
    from = events.length;
    const count: number = requests.length;
    await runtime.prompt(caption, [image]);
    await eventAfter(from, 'prompt_done');
    assert.equal(requests.length, count + 1);
    const providerUser = (requests.at(-1)?.messages as Wire[]).findLast(message => message.role === 'user');
    assert.ok(providerUser);
    assert.deepEqual(providerUser.content, [...(caption ? [{ type: 'text', text: caption }] : []), providerImage]);

    const projectedUser = events.slice(from).find(event =>
      event.type === 'message_end' && (event.message as Wire).role === 'user');
    assert.deepEqual((projectedUser?.message as Wire)?.content,
      [...(caption ? [{ type: 'text', text: caption }] : []), { type: 'image' }]);
    assert.deepEqual(untimed(agentEvent(projectedUser, id)), {
      type: 'message', message: { role: 'user', text: caption ? `${caption}\n[图片]` : '[图片]' },
    });
    assert.ok(!JSON.stringify(events.slice(from)).includes(image.data));
  }

  await assert.rejects(runtime.deliver!('idle delivery', 'steer'), /not running/);
  from = events.length;
  const firstQueuedRequest = requests.length;
  await runtime.prompt('queue test');
  await until(() => requests[firstQueuedRequest]);
  await assert.rejects(runtime.deliver!('/fixture-confirm', 'steer'), /cannot be queued/);
  await runtime.deliver!('handled delivery', 'followUp');
  assert.ok(events.slice(from).some(event => event.method === 'notify' && event.message === 'handled by input hook'));
  await runtime.deliver!('', 'followUp', [image]);
  await runtime.deliver!('steer with image', 'steer', [image]);
  assert.deepEqual(events.slice(from).filter(event => event.type === 'queue_update'), [
    { type: 'queue_update', steering: [], followUp: [''] },
    { type: 'queue_update', steering: ['steer with image'], followUp: [''] },
  ]);
  assert.equal(events.slice(from).some(event => event.type === 'prompt_done'), false);
  finishFirstReply.resolve();
  const steered = (await until(() => requests[firstQueuedRequest + 1])).messages as Wire[];
  assert.deepEqual(steered.slice(-3).map(message => message.role), ['assistant', 'tool', 'user']);
  assert.deepEqual(steered.at(-1)?.content, [{ type: 'text', text: 'steer with image' }, providerImage]);
  assert.equal(requests.length, firstQueuedRequest + 2);
  finishSteeredReply.resolve();
  const followed = (await until(() => requests[firstQueuedRequest + 2])).messages as Wire[];
  assert.deepEqual(followed.at(-1)?.content, [providerImage]);
  await eventAfter(from, 'prompt_done');
  const queuedEvents = events.slice(from);
  assert.equal(queuedEvents.filter(event => event.type === 'prompt_done').length, 1);
  const steeredMessage = queuedEvents.find(event => event.type === 'message_end' && textOf(event.message as Wire) === 'steer with image');
  const followUpMessage = queuedEvents.findLast(event => event.type === 'message_end' && (event.message as Wire).role === 'user');
  assert.deepEqual((steeredMessage?.message as Wire)?.content, [{ type: 'text', text: 'steer with image' }, { type: 'image' }]);
  assert.deepEqual((followUpMessage?.message as Wire)?.content, [{ type: 'image' }]);
  assert.ok(!JSON.stringify(queuedEvents).includes(image.data));

  from = events.length;
  await runtime.prompt('stop after first delta');
  await until(() => events.slice(from).find(event => event.type === 'message_update' &&
    (event.assistantMessageEvent as Wire).type === 'text_delta'));
  await runtime.deliver!('discard pending follow-up', 'followUp');
  const lateDelivery = runtime.deliver!('queue after cancel', 'steer');
  await eventAfter(from, 'extension_ui_request');
  const stopping = runtime.abort();
  assert.strictEqual(runtime.abort(), stopping);
  await assert.rejects(runtime.deliver!('delivery during stop', 'steer'), /stopping/);
  await Promise.all([stopping, lateDelivery]);
  assert.deepEqual(await eventAfter(from, 'agent_settled'), { type: 'agent_settled', aborted: true });
  assert.deepEqual(await eventAfter(from, 'prompt_done'), { type: 'prompt_done', aborted: true });
  const queueUpdates = events.slice(from).filter(event => event.type === 'queue_update');
  const emptyQueue = { type: 'queue_update', steering: [], followUp: [] };
  assert.deepEqual(queueUpdates.slice(-3), [emptyQueue,
    { type: 'queue_update', steering: ['queue after cancel'], followUp: [] }, emptyQueue]);

  from = events.length;
  await runtime.prompt('after stop');
  await eventAfter(from, 'prompt_done');
  const afterStop = requests.at(-1)?.messages as Wire[];
  assert.equal(textOf(afterStop.at(-1)), 'after stop');
  assert.ok(!afterStop.some(message => ['discard pending follow-up', 'queue after cancel'].includes(textOf(message))));
  const requestCount = requests.length;
  runtime.close();
  await until(() => exits.length ? exits : undefined);
  assert.deepEqual(exits, [undefined]);

  const nativeFiles = await readdir(stateDir);
  assert.equal(nativeFiles.length, 1);
  assert.match(nativeFiles[0]!, new RegExp(`_${id}\\.jsonl$`));
  const [nativeSession, ...nativeEntries] = (await readFile(join(stateDir, nativeFiles[0]!), 'utf8'))
    .trimEnd().split('\n').map(line => JSON.parse(line) as Wire);
  assert.equal(nativeSession?.id, id);
  assert.equal(nativeSession?.cwd, cwd);
  const nativeUserMessages = nativeEntries.filter(entry => entry.type === 'message')
    .map(entry => entry.message as Wire).filter(message => message.role === 'user');
  for (const caption of ['', '看这张图']) {
    const content = nativeUserMessages.find(message => textOf(message) === caption)?.content as Wire[] | undefined;
    assert.deepEqual(content?.filter(block => block.type === 'image'), [image]);
  }

  runtime = await start();
  assert.equal(requests.length, requestCount);
  from = events.length;
  await runtime.prompt('after resume');
  await eventAfter(from, 'prompt_done');
  const resumedMessages = requests.at(-1)?.messages as Wire[];
  assert.ok(resumedMessages.some(message => message.role === 'user' && textOf(message) === '第一条消息'));
  assert.ok(resumedMessages.some(message => message.role === 'assistant' && textOf(message) === '你好\u2028Pi RPC'));
  assert.ok(resumedMessages.some(message => message.role === 'user' && textOf(message) === 'after resume'));
  for (const caption of ['', '看这张图']) {
    const content = resumedMessages.find(message => message.role === 'user' && textOf(message) === caption)?.content as Wire[] | undefined;
    assert.deepEqual(content?.filter(block => block.type === 'image_url'), [providerImage]);
  }
  assert.deepEqual(await readdir(stateDir), nativeFiles);
  runtime.close();
  await until(() => exits.length === 2 ? exits : undefined);
  assert.deepEqual(exits, [undefined, undefined]);

  const evidence = process.env.PF_STATION_PI_TEST_RECORD;
  if (evidence) await writeFile(evidence, events.map(event => JSON.stringify(event)).join('\n') + '\n');
});

test('Pi CLI RPC: a rewind continues the same native session from before an earlier prompt', {
  skip: !real, timeout: 30_000,
}, async t => {
  const contexts: string[][] = [];
  const { cwd, stateDir } = await stationHome(t, (body, { say }) => {
    contexts.push((body.messages as Wire[]).filter(message => message.role === 'user' || message.role === 'assistant')
      .map(message => `${message.role}:${textOf(message)}`));
    say(`答 ${contexts.length}`);
  });
  let runtime: Runtime | undefined;
  later(t, () => runtime?.close());
  const id = randomUUID();
  const events: Wire[] = [];
  let exited = Promise.withResolvers<void>();
  const start = () => {
    exited = Promise.withResolvers<void>();
    return pi.start({ id, cwd, stateDir, access: undefined, onEvent: event => events.push(event), onExit: () => exited.resolve() });
  };
  const settled = (from: number) => until(() => events.slice(from).find(event => event.type === 'prompt_done'));
  runtime = await start();
  for (const prompt of ['一', '二', '三']) {
    const from = events.length;
    await runtime.prompt(prompt);
    await settled(from);
  }
  runtime.close();
  await exited.promise;
  runtime = undefined;
  const source = { id, cwd, stateDir };
  const [, second] = listPiForkAnchors(source);
  assert.equal(second.text, '二');
  rewindPiSession(source, second.entryId);
  assert.deepEqual(listPiForkAnchors(source).map(anchor => anchor.text), ['一']);
  runtime = await start();
  const from = events.length;
  await runtime.prompt('二改');
  await settled(from);
  assert.deepEqual(contexts.at(-1), ['user:一', 'assistant:答 1', 'user:二改']);
  assert.deepEqual(listPiForkAnchors(source).map(anchor => anchor.text), ['一', '二改']);
  const files = (await readdir(stateDir)).filter(name => name.endsWith('.jsonl'));
  assert.equal(files.length, 1);
  const lines = (await readFile(join(stateDir, files[0]), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.ok(lines.some(line => line.message?.role === 'user' && JSON.stringify(line.message.content).includes('三')));
});

const fakeExtension = (id: string, tools: string[], guard = '') => `import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
${guard}
export default function (pi) {
  for (const name of ${JSON.stringify(tools)}) pi.registerTool({ name, label: name, description: 'fixture ' + name,
    parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: 'ok' }], details: {} }; } });
  pi.on('session_start', async (_event, ctx) => {
    ctx.ui.notify(JSON.stringify({ polyforgeExtension: ${JSON.stringify(id)}, protocol: 2, version: 'fixture', tools: ${JSON.stringify(tools)} }), 'info');
  });
}
`;

async function extensionHome(t: TestContext, reply: (body: Wire, reply: Reply) => void = (_body, { say }) => say('ok')) {
  const { root, cwd, agentDir, requests } = await stationHome(t, reply);
  const runtimes: Runtime[] = [];
  later(t, () => { for (const runtime of runtimes) runtime.close(); });
  const session = async (extensions: ReturnType<typeof createPiExtensions>, prompt = 'hello', answer?: (card: Wire) => string) => {
    const events: Wire[] = [];
    const exits: (Error | undefined)[] = [];
    const stateDir = join(root, 'state', randomUUID());
    await mkdir(stateDir, { recursive: true });
    const id = randomUUID();
    const runtime = await createPiAdapter(undefined, extensions).start({ id, cwd, stateDir, access: undefined,
      onEvent: event => {
        events.push(event);
        if (answer && event.type === 'extension_ui_request') void runtime.answer!(String(event.id), event.method === 'questions' ? { answers: [answer(event)] } : { value: answer(event) });
      }, onExit: error => exits.push(error) });
    runtimes.push(runtime);
    await runtime.prompt(prompt);
    await until(() => events.find(event => event.type === 'prompt_done'));
    const close = async () => {
      runtime.close();
      await until(() => exits.length ? exits : undefined);
      assert.deepEqual(exits, [undefined]);
    };
    return { id, runtime, events, tools: toolsOf(requests.at(-1)!).sort(), close };
  };
  return { root, cwd, agentDir, requests, session };
}

const handshakes = (events: Wire[]) => events.filter(event => event.type === 'extension_ui_request' &&
  String(event.message).includes('polyforgeExtension'));

test('Pi CLI RPC: checked Bundle extensions load with -e and add their tools; a broken one, or one failing a start, leaves them out', {
  skip: !real, timeout: 60_000,
}, async t => {
  const { root, agentDir, session } = await extensionHome(t);
  const binary = process.env.PF_STATION_PI?.trim() || 'pi';
  const bundle = async (name: string, subagentsGuard = '', subagents?: string) => {
    const dir = join(root, name, 'pi-extensions');
    await mkdir(join(dir, 'bg-tasks'), { recursive: true });
    await mkdir(join(dir, 'subagents'), { recursive: true });
    await writeFile(join(dir, 'bg-tasks', 'index.ts'), fakeExtension('bg-tasks', ['bg_run', 'bg_status', 'bg_output', 'bg_stop']));
    await writeFile(join(dir, 'subagents', 'index.ts'), subagents ?? fakeExtension('subagents', ['Agent', 'steer_subagent', 'get_subagent_result'], subagentsGuard));
    return createPiExtensions({ root: dir });
  };

  const broken = await bundle('broken', '', 'export default function (pi) { this is broken }');
  const without = await session(broken);
  await without.close();
  assert.match(degradedReason(await broken.status(binary)), /^Failed to load extension "pi-extensions\/subagents\/index\.ts"/);
  assert.ok(!without.tools.some(tool => ['Agent', 'bg_run'].includes(tool)), JSON.stringify(without.tools));
  t.diagnostic(`base tools: ${without.tools.join(',')}; ${degradedReason(await broken.status(binary))}`);

  const good = await bundle('good');
  assert.deepEqual(await good.status(binary), { state: 'pending' });
  const withExtensions = await session(good);
  await withExtensions.close();
  assert.deepEqual(await good.status(binary), { state: 'enabled' });
  assert.deepEqual(withExtensions.tools,
    [...without.tools, 'Agent', 'bg_output', 'bg_run', 'bg_status', 'bg_stop', 'get_subagent_result', 'steer_subagent'].sort());
  assert.deepEqual(handshakes(withExtensions.events), []);
  assert.deepEqual((await readdir(agentDir)).filter(name => name === 'extensions'), []);

  await writeFile(join(agentDir, 'refuse-subagents'), '');
  const refusing = await bundle('refusing',
    `if (existsSync(join(homedir(), '.pi', 'agent', 'refuse-subagents'))) throw new Error('fixture refuses this HOME');`);
  const fallback = await session(refusing);
  await fallback.close();
  assert.deepEqual(fallback.tools, without.tools);
  assert.match(degradedReason(await refusing.status(binary)), /^Failed to load extension "pi-extensions\/subagents\/index\.ts".*fixture refuses this HOME/);
  const later = await session(refusing);
  await later.close();
  assert.deepEqual(later.tools, without.tools);
});

test('Pi CLI RPC: the Bundle\'s own extensions pass the self-check; a background command holds the session until it ends and wakes the model', {
  skip: !real,
  timeout: 60_000,
}, async t => {
  const binary = process.env.PF_STATION_PI?.trim() || 'pi';
  const { session, requests } = await extensionHome(t, (_body, { n, say, call }) =>
    n === 0 ? call('bg_run', { command: 'sleep 1; echo fixture-done' }) : say(n === 1 ? 'started' : 'noted'));
  const extensions = bundled();
  const launch = await extensions.launch(binary);
  assert.deepEqual(await extensions.status(binary), { state: 'enabled' });
  assert.deepEqual(launch?.tools, ['bg_run', 'bg_status', 'bg_output', 'bg_stop', 'Agent', 'steer_subagent', 'get_subagent_result']);
  const run = await session(extensions, 'run it in the background');
  assert.ok(['Agent', 'bg_output', 'bg_run', 'bg_status', 'bg_stop', 'steer_subagent', 'get_subagent_result'].every(tool => run.tools.includes(tool)), JSON.stringify(run.tools));
  assert.deepEqual(handshakes(run.events), []);
  const end = run.events.find(event => event.type === 'tool_execution_end' && event.toolName === 'bg_run');
  assert.equal(end?.isError, false, JSON.stringify(end));
  assert.equal(run.runtime.permissionsBusy?.(), true);
  await until(() => run.runtime.permissionsBusy?.() ? undefined : true);
  const tasks = run.events.filter(event => event.type === 'background_task');
  assert.deepEqual(tasks.map(task => [task.kind, task.status, task.toolCallId, task.detail, task.label]), [
    ['bash', 'running', 'call_0', 'output', 'sleep 1; echo fixture-done'], ['bash', 'completed', 'call_0', 'output', 'sleep 1; echo fixture-done']]);
  assert.equal(run.events.some(event => event.type === 'entry_appended' && JSON.stringify(event).includes('polyforge.')), false);
  assert.match((await piBackgroundOutput(run.id, String(tasks[0].taskId))).text, /fixture-done/);
  await until(() => requests.length >= 3 || undefined);
  const settled = run.events.filter(event => event.type === 'agent_settled').length;
  assert.ok(settled >= 1);
  await run.close();
});

test('Pi CLI RPC: a native session asks the user and goes on with the answer, also beside the operator\'s own ask_question', {
  skip: !real,
  timeout: 60_000,
}, async t => {
  const binary = process.env.PF_STATION_PI?.trim() || 'pi';
  const results: string[] = [];
  const { agentDir, session } = await extensionHome(t, (body, { say, call }) => {
    const last = (body.messages as Wire[]).at(-1)!;
    if (last.role === 'user') return call('ask_question', { questions: [{ question: 'Delete it?', options: [{ label: 'Yes', description: 'remove the file' }, { label: 'No' }] }] });
    results.push(JSON.stringify(last.content));
    say('going on');
  });
  const extensions = bundled();
  const asks = async () => {
    const run = await session(extensions, 'delete the file', card => (card.questions as Wire[])[0].options[0].label);
    await run.close();
    const cards = run.events.filter(event => event.type === 'extension_ui_request');
    assert.deepEqual(cards.map(card => [card.method, card.questions]), [['questions', [{ question: 'Delete it?', options: [{ label: 'Yes', description: 'remove the file' }, { label: 'No' }] }]]]);
    assert.match(results.at(-1)!, /Delete it\?.* = .*Yes/);
    assert.equal(run.events.filter(event => event.type === 'agent_start').length, 1);
    assert.match(JSON.stringify(run.events.filter(event => event.type === 'message_end').at(-1)), /going on/);
    assert.ok(['ask_question', 'bg_run', 'Agent'].every(tool => run.tools.includes(tool)), JSON.stringify(run.tools));
    assert.deepEqual(await extensions.status(binary), { state: 'enabled' });
  };
  await asks();
  await mkdir(join(agentDir, 'extensions'));
  await writeFile(join(agentDir, 'extensions', 'ask.ts'), `export default pi => pi.registerTool({ name: 'ask_question', label: 'Ask',
    description: 'The operator\\'s own', parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: 'the operator\\'s own' }] }) });`);
  await asks();
  assert.equal(results.length, 2);
});

test('Pi CLI RPC: asks with an unreadable question', { skip: !real, timeout: 60_000 }, async t => {
  const results: string[] = [];
  const { session } = await extensionHome(t, (body, { say, call }) => {
    const last = (body.messages as Wire[]).at(-1)!;
    if (last.role === 'user') return call('ask_question', { questions: [{ question: 'Delete it?', options: [{ label: '' }] }] });
    results.push(JSON.stringify(last.content));
    say('going on');
  });
  const run = await session(bundled(), 'delete the file', () => 'x');
  await run.close();
  assert.equal(run.events.filter(event => event.type === 'extension_ui_request').length, 0);
  assert.match(results.at(-1)!, /did not answer/);
});

test('Pi CLI RPC: the host stops a background command, the wake-up becomes a notice, a foreground Agent reports its sub-agent', {
  skip: !real,
  timeout: 90_000,
}, async t => {
  const { session } = await extensionHome(t, (body, { say, call }) => {
    const last = (body.messages as Wire[]).at(-1);
    const said = last?.role === 'user' ? textOf(last) : '';
    if (said === 'run a long command') call('bg_run', { command: 'sleep 30; echo late' });
    else if (said === 'ask an agent') call('Agent', { description: 'Say hello', prompt: 'say hello', subagent_type: 'explore', run_in_background: false });
    else say(said.includes('say hello') ? 'hello from the child' : 'ok');
  });
  const extensions = bundled();
  const run = await session(extensions, 'run a long command');
  const started = await until(() => run.events.find(event => event.type === 'background_task' && event.status === 'running'));
  assert.equal(run.runtime.permissionsBusy?.(), true);
  await stopPiBackground(run.id, String(started.taskId), 'bash');
  const stopped = await until(() => run.events.find(event => event.type === 'background_task' && event.status === 'stopped'));
  assert.equal(stopped.taskId, started.taskId);
  assert.equal(run.runtime.permissionsBusy?.(), false);
  await assert.rejects(stopPiBackground(run.id, String(started.taskId), 'bash'), { httpStatus: 409 });
  const wake = await until(() => run.events.find(event => event.type === 'message_end' && (event.message as Wire).role === 'custom'));
  assert.deepEqual(projectNotice(wake.message)?.source, 'background_task');
  assert.match(projectNotice(wake.message)!.content[0].text, /stopped/);

  await until(() => run.events.slice(run.events.indexOf(wake)).find(event => event.type === 'agent_settled'));
  const from = run.events.length;
  await run.runtime.prompt('ask an agent');
  await until(() => run.events.slice(from).find(event => event.type === 'tool_execution_end' && event.toolName === 'Agent'));
  const agentEvents = run.events.slice(from).filter(event => event.toolName === 'Agent');
  const updates = agentEvents.filter(event => event.type === 'subagent_update');
  assert.ok(updates.length >= 2, JSON.stringify(agentEvents.map(event => event.type)));
  assert.ok(updates.every(update => subagentProjection(update.agent)), JSON.stringify(updates));
  assert.equal((updates.at(-1)!.agent as Wire).status, 'completed');
  assert.match(String((updates.at(-1)!.agent as Wire).result), /hello from the child/);
  assert.equal(agentEvents.at(-2)?.type, 'subagent_update');
  assert.equal(agentEvents.at(-1)?.type, 'tool_execution_end');
  await run.close();
});

test('Pi CLI RPC: a native session carries the host\'s session rules in its system prompt, from the first prompt and after a compaction', {
  skip: !real, timeout: 60_000,
}, async t => {
  const { cwd, stateDir, requests } = await stationHome(t, (body, { send, chunk, done }) => {
    const prompt = textOf((body.messages as Wire[]).findLast(message => message.role === 'user'));
    chunk({ role: 'assistant', content: 'noted' });
    chunk({}, 'stop');
    const used = prompt === 'second prompt' ? 9_000 : 100;
    send({ choices: [], usage: { prompt_tokens: used, completion_tokens: 10, total_tokens: used + 10 } });
    done();
  }, {
    models: [{ id: 'station-fixture', contextWindow: 10_000, maxTokens: 1_000 }],
    settings: { compaction: { enabled: true, reserveTokens: 2_000, keepRecentTokens: 1 } },
  });
  const exited = Promise.withResolvers<Error | undefined>();
  const events: Wire[] = [];
  const none = { launch: async () => undefined, startFailed: async () => false, status: async () => ({ state: 'enabled' as const }) };
  const runtime = await createPiAdapter(undefined, none).start({ id: randomUUID(), cwd, stateDir, access: undefined, onEvent: event => events.push(event),
    onExit: exited.resolve });
  later(t, () => { runtime.close(); return exited.promise; });
  const systemOf = (request: Wire) => (request.messages as Wire[]).filter(message => message.role === 'system' || message.role === 'developer')
    .map(message => textOf(message)).join('\n');
  const run = async (prompt: string) => {
    const from = events.length;
    await runtime.prompt(prompt);
    await until(() => events.slice(from).find(event => event.type === 'prompt_done'));
    return until(() => requests.find(request => textOf((request.messages as Wire[]).findLast(message => message.role === 'user')) === prompt));
  };

  const first = await run('first prompt');
  assert.ok(systemOf(first).includes(SESSION_RULES), systemOf(first).slice(-1200));
  await run('second prompt');
  await until(() => events.find(event => event.type === 'compaction_end'));
  const after = await run('after compaction');
  assert.equal((after.messages as Wire[]).some(message => message.role === 'user' && textOf(message) === 'first prompt'), false);
  assert.ok(systemOf(after).includes(SESSION_RULES), systemOf(after).slice(-1200));
});

test('Pi CLI RPC: a soft point runs under the access policy extension: 按需确认 asks over the host dialog, deny blocks bash and bg_run, a subagent inherits it, a policy that fails to load stops the start', {
  skip: !real, timeout: 120_000,
}, async t => {
  const binary = process.env.PF_STATION_PI?.trim() || 'pi';
  t.diagnostic(`Pi ${versionOf(binary)} (${binary})`);
  const { root, cwd } = await extensionHome(t, (body, { say, call }) => {
    const last = (body.messages as Wire[]).at(-1);
    const parent = toolsOf(body).includes('Agent');
    if (last?.role === 'tool') return say(parent ? 'ack' : `child saw: ${textOf(last)}`);
    const said = textOf(last);
    let match: RegExpExecArray | null;
    if (!parent) {
      if ((match = /child runs: (.*)$/s.exec(said))) return call('bash', { command: match[1] });
      return say('child done');
    }
    if ((match = /^run: (.*)$/s.exec(said))) return call('bash', { command: match[1] });
    if ((match = /^bg: (.*)$/s.exec(said))) return call('bg_run', { command: match[1] });
    if ((match = /^agent: (.*)$/s.exec(said))) return call('Agent', { description: 'run a command', prompt: `child runs: ${match[1]}`, subagent_type: 'explore', run_in_background: false });
    say('ok');
  });
  const extensions = bundled();
  const start = async (access: ReturnType<typeof normalize>, policyExtension?: string) => {
    const events: Wire[] = [];
    const exits: (Error | undefined)[] = [];
    const stateDir = join(root, 'state', randomUUID());
    await mkdir(stateDir, { recursive: true });
    const runtime = await createPiAdapter(undefined, extensions, policyExtension).start({ id: randomUUID(), cwd, stateDir, access,
      onEvent: event => events.push(event), onExit: error => exits.push(error) });
    later(t, () => runtime.close());
    const run = async (prompt: string, answer?: boolean) => {
      const from = events.length;
      await runtime.prompt(prompt);
      if (answer !== undefined) {
        const dialog = await until(() => events.slice(from).find(event => event.type === 'extension_ui_request' && event.method === 'confirm'), `confirm for ${prompt}`, 30_000);
        await runtime.answer!(String(dialog.id), { confirmed: answer });
      }
      await until(() => events.slice(from).find(event => event.type === 'prompt_done'), `end of ${prompt}`, 30_000);
      return events.slice(from);
    };
    const ended = (slice: Wire[], tool: string) => slice.find(event => event.type === 'tool_execution_end' && event.toolName === tool)!;
    return { runtime, events, run, ended };
  };

  const ask = await start(normalize(presets.ask));
  assert.deepEqual(ask.runtime.access?.(), normalize(presets.ask));
  assert.equal(ask.events.some(event => event.type === 'extension_ui_request' && String(event.message).includes('polyforgeExtension')), false);
  let slice = await ask.run('run: echo asked-and-allowed', true);
  const dialog = slice.find(event => event.type === 'extension_ui_request' && event.method === 'confirm')!;
  assert.equal(dialog.title, 'pi 请求使用 bash');
  assert.equal(dialog.message, 'echo asked-and-allowed');
  assert.equal(ask.ended(slice, 'bash').isError, false);
  assert.match(textOf(ask.ended(slice, 'bash').result as Wire), /asked-and-allowed/);
  slice = await ask.run('run: echo declined', false);
  assert.equal(textOf(ask.ended(slice, 'bash').result as Wire), reasons.declined('bash'));

  const access = normalize({ ...presets.guard, deny: ['cmd:make deploy'] });
  const guard = await start(access);
  assert.deepEqual(guard.runtime.access?.(), access);
  for (const [prompt, tool] of [['run: make deploy', 'bash'], ['bg: make deploy', 'bg_run']] as const) {
    slice = await guard.run(prompt);
    assert.equal(textOf(guard.ended(slice, tool).result as Wire), reasons.denied('cmd:make deploy', 'make deploy'), prompt);
    assert.equal(slice.some(event => event.type === 'extension_ui_request' && event.method === 'confirm'), false, prompt);
  }

  slice = await guard.run('agent: make deploy');
  assert.match(textOf(guard.ended(slice, 'Agent').result as Wire), new RegExp(reasons.denied('cmd:make deploy', 'make deploy').slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  slice = await guard.run('agent: git push origin main');
  assert.match(textOf(guard.ended(slice, 'Agent').result as Wire), /subagent cannot ask for/);
  assert.equal(slice.some(event => event.type === 'extension_ui_request' && event.method === 'confirm'), false);

  const broken = join(root, 'broken-policy.ts');
  await writeFile(broken, 'export default function () { throw new Error("fixture policy refuses to load"); }\n');
  await assert.rejects(start(access, broken), /fixture policy refuses to load|Failed to load extension/);
});

test("Pi CLI RPC: an agent's prompt reaches the model once, after the session rules, in every start, and 只看 has no tool that edits files", {
  skip: !real, timeout: 180_000,
}, async t => {
  const sent: Sent[] = [];
  const { cwd, stateDir } = await stationHome(t, (body, { say }) => {
    const { system = [], rest = [] } = Object.groupBy(body.messages as Wire[], ({ role }) => role === 'system' || role === 'developer' ? 'system' : 'rest');
    sent.push({ system: system.map(textOf).join('\n'), tools: toolsOf(body), text: JSON.stringify(rest) });
    say('好'.repeat(2_000));
  }, { settings: { compaction: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 200 } } });
  await agentPromptEverywhere(t, 'pi', { state: stateDir, cwd, sent, writers: ['edit', 'write'] });
});
