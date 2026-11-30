import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { agentEvent } from '../../../client/src/shared/wire.ts';

// Pi stamps each native message; the rest of the projected event is compared exactly.
function untimed(event: ReturnType<typeof agentEvent>) {
  if (event?.type !== 'message') return event;
  const { timestamp, ...message } = event.message;
  assert.ok(Number.isSafeInteger(timestamp) && timestamp! > 0);
  return { ...event, message };
}
import { pi } from './pi.ts';
import type { ImageAttachment, Runtime } from './types.ts';

type Wire = Record<string, unknown>;

async function until<T>(find: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 5_000;
  while (true) {
    const result = find();
    if (result !== undefined) return result;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for a Pi event');
    await delay(10);
  }
}

test('Pi CLI RPC: streamed messages, image prompts, dialogs, abort, and native session resume', {
  skip: process.env.PF_STATION_PI_TEST_REAL !== '1', timeout: 30_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-pi-test-'));
  const cwd = join(root, 'worktree');
  // Pi reads the default ~/.pi/agent of the station's HOME.
  const agentDir = join(root, 'home', '.pi', 'agent');
  const stateDir = join(root, 'station', 'session');
  const extDir = join(agentDir, 'extensions');
  const env = { HOME: join(root, 'home'), XDG_CACHE_HOME: join(root, 'cache'), PI_TELEMETRY: '0' };
  const oldEnv = Object.entries(env).map(([key, value]) => {
    const previous = process.env[key];
    process.env[key] = value;
    return [key, previous] as const;
  });
  let runtime: Runtime | undefined;
  const requests: { path?: string; body: Wire }[] = [];
  const finishFirstReply = Promise.withResolvers<void>();
  const finishSteeredReply = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await readFileBody(req)) as Wire;
    requests.push({ path: req.url, body });
    const messages = body.messages as Wire[];
    const message = text(messages.findLast(message => message.role === 'user'));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: Wire, finish: string | null = null) => {
      res.write(`data: ${JSON.stringify({
        id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'station-fixture',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`);
    };
    chunk({ role: 'assistant', content: '你好\u2028Pi' });
    if (message === 'stop after first delta' || message === 'start after stop') return;
    if (message === 'queue test') {
      await finishFirstReply.promise;
      chunk({ tool_calls: [{ index: 0, id: 'fixture-read', type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: 'fixture.txt' }) },
      }] });
      chunk({}, 'tool_calls');
      res.end('data: [DONE]\n\n');
      return;
    }
    if (message === 'steer with image') await finishSteeredReply.promise;
    chunk({ content: ' RPC' });
    chunk({}, 'stop');
    res.end('data: [DONE]\n\n');
  });
  t.after(async () => {
    finishFirstReply.resolve();
    finishSteeredReply.resolve();
    runtime?.close();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    for (const [key, value] of oldEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await mkdir(cwd);
  await writeFile(join(cwd, 'fixture.txt'), 'fixture read result');
  await mkdir(extDir, { recursive: true });
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'fixture', defaultModel: 'station-fixture', defaultThinkingLevel: 'off',
    images: { autoResize: false }, retry: { enabled: false },
  }));
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture-key',
    models: [{ id: 'station-fixture', input: ['text', 'image'] }],
  } } }));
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
  const start = () => pi.start({ id, cwd, stateDir, onEvent: event => events.push(event), onExit: error => exits.push(error) });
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
    { type: 'message', message: { role: 'assistant', text: '你好\u2028Pi RPC' } },
  ]);
  assert.ok(wireEvents.some(event => event?.type === 'snapshot'));
  assert.ok(wireEvents.some(event => event?.type === 'delta' && event.text === '你好\u2028Pi'));
  assert.ok(events.findIndex(event => event.type === 'agent_end') < events.findIndex(event => event.type === 'agent_settled'));
  assert.ok(events.findIndex(event => event.type === 'agent_settled') < events.findIndex(event => event.type === 'prompt_done'));
  // Pi answers get_session_stats after the settled run with the model's context window.
  const usage = await until(() => events.find(event => event.type === 'context_usage'));
  assert.ok(typeof usage.contextWindow === 'number' && usage.contextWindow > 0, JSON.stringify(usage));
  assert.equal(requests[0]?.path, '/v1/chat/completions');
  assert.deepEqual((requests[0]?.body.tools as Wire[]).map(tool => (tool.function as Wire).name).sort(),
    ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write']);

  let from = events.length;
  const confirming = runtime.prompt('/fixture-confirm');
  const confirm = await eventAfter(from, 'extension_ui_request');
  assert.equal(agentEvent(confirm, id)?.type, 'dialog');
  await assert.rejects(runtime.answer!(String(confirm.id), { value: 'true' }), /Invalid/);
  await runtime.answer!(String(confirm.id), { confirmed: true, type: 'abort' });
  await confirming;
  assert.deepEqual(await eventAfter(from, 'extension_ui_closed'), { type: 'extension_ui_closed', id: confirm.id });
  assert.ok(events.slice(from).some(event => event.method === 'notify' && event.message === 'confirmed: true'));
  assert.ok(events.slice(from).some(event => event.type === 'prompt_done'));
  assert.equal(events.slice(from).some(event => event.type === 'agent_start'), false);
  await assert.rejects(runtime.answer!(String(confirm.id), { confirmed: true }), /no longer pending/);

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
    const providerUser = (requests.at(-1)?.body.messages as Wire[]).findLast(message => message.role === 'user');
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
  const steered = (await until(() => requests[firstQueuedRequest + 1])).body.messages as Wire[];
  assert.deepEqual(steered.slice(-3).map(message => message.role), ['assistant', 'tool', 'user']);
  assert.deepEqual(steered.at(-1)?.content, [{ type: 'text', text: 'steer with image' }, providerImage]);
  assert.equal(requests.length, firstQueuedRequest + 2);
  finishSteeredReply.resolve();
  const followed = (await until(() => requests[firstQueuedRequest + 2])).body.messages as Wire[];
  assert.deepEqual(followed.at(-1)?.content, [providerImage]);
  await eventAfter(from, 'prompt_done');
  const queuedEvents = events.slice(from);
  assert.equal(queuedEvents.filter(event => event.type === 'prompt_done').length, 1);
  const steeredMessage = queuedEvents.find(event => event.type === 'message_end' && text(event.message as Wire) === 'steer with image');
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
  const afterStop = requests.at(-1)?.body.messages as Wire[];
  assert.equal(text(afterStop.at(-1)), 'after stop');
  assert.ok(!afterStop.some(message => ['discard pending follow-up', 'queue after cancel'].includes(text(message))));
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
    const content = nativeUserMessages.find(message => text(message) === caption)?.content as Wire[] | undefined;
    assert.deepEqual(content?.filter(block => block.type === 'image'), [image]);
  }

  runtime = await start();
  assert.equal(requests.length, requestCount);
  from = events.length;
  await runtime.prompt('after resume');
  await eventAfter(from, 'prompt_done');
  const resumedMessages = requests.at(-1)?.body.messages as Wire[];
  assert.ok(resumedMessages.some(message => message.role === 'user' && text(message) === '第一条消息'));
  assert.ok(resumedMessages.some(message => message.role === 'assistant' && text(message) === '你好\u2028Pi RPC'));
  assert.ok(resumedMessages.some(message => message.role === 'user' && text(message) === 'after resume'));
  for (const caption of ['', '看这张图']) {
    const content = resumedMessages.find(message => message.role === 'user' && text(message) === caption)?.content as Wire[] | undefined;
    assert.deepEqual(content?.filter(block => block.type === 'image_url'), [providerImage]);
  }
  assert.deepEqual(await readdir(stateDir), nativeFiles);
  runtime.close();
  await until(() => exits.length === 2 ? exits : undefined);
  assert.deepEqual(exits, [undefined, undefined]);

  const evidence = process.env.PF_STATION_PI_TEST_RECORD;
  if (evidence) await writeFile(evidence, events.map(event => JSON.stringify(event)).join('\n') + '\n');
});

function text(message: Wire | undefined): string {
  const content = message?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map(block => block.text ?? '').join('') : '';
}

async function readFileBody(req: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}
