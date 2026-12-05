// carries: apps/workstation/service/import-v02-sessions.ts
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { claude } from '../adapters/fixtures/claude-adapter.ts';
import { pi } from '../adapters/pi.ts';
import type { Adapter, Runtime } from '../adapters/types.ts';
import { claudeProjectDir, importV02Sessions, issueImportToken } from '../import-v02-sessions.ts';
import { SessionStore } from '../store.ts';

// The real harnesses continue an imported v0.2 session: a conversation recorded by Pi or Claude in an old cwd under one
// HOME is imported into a new workspace under another HOME, and its next prompt reaches the model with the old turns.

type Wire = Record<string, unknown>;
const importId = createHash('sha256').update('native import').digest('hex');

async function until<T>(find: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const found = find();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error('Timed out waiting for an event');
    await delay(20);
  }
}

async function body(req: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function text(message: Wire): string {
  const content = message.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content as Wire[] : [];
  return blocks.filter(block => block.type === 'text' && typeof block.text === 'string' && !block.text.startsWith('<system-reminder>'))
    .map(block => block.text).join('');
}

/** Sets `env` for the test and puts the old values back after it. */
function environment(t: TestContext, env: Record<string, string | undefined>) {
  const old = Object.keys(env).map(key => [key, process.env[key]] as const);
  const set = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  set(env);
  t.after(() => set(Object.fromEntries(old)));
  return set;
}

async function listen(t: TestContext, handle: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  });
  return (server.address() as AddressInfo).port;
}

/** A conversation of two prompts recorded by `adapter` as session `id` in `cwd`; its runtime stays in `stateDir`. */
async function record(adapter: Adapter, id: string, cwd: string, stateDir: string, prompts: string[], settled: string) {
  const events: Wire[] = [];
  const exited = Promise.withResolvers<void>();
  const runtime: Runtime = await adapter.start({ id, cwd, stateDir, access: undefined, onEvent: event => events.push(event), onExit: () => exited.resolve() });
  for (const prompt of prompts) {
    const from = events.length;
    await runtime.prompt(prompt);
    await until(() => events.slice(from).find(event => event.type === settled));
  }
  runtime.close();
  await exited.promise;
}

/** Imports `transcript` through the routes into a fresh store; answers the store and the import's reply. */
async function importInto(t: TestContext, state: string, ws: string, harness: 'pi' | 'claude', transcript: string) {
  const store = new SessionStore(state);
  const { tokenFile } = issueImportToken({ state, importId, workspace: ws, station: { host: '127.0.0.1', port: 1, origin: new URL('http://station.test') } });
  const { token } = JSON.parse(await readFile(tokenFile, 'utf8'));
  const port = await listen(t, (req, res) => {
    void importV02Sessions(req, res, new URL(req.url!, 'http://station.test'), { state, store, initial: () => undefined, busy: () => false,
      stop: () => undefined, drop: id => store.remove(id) }).catch(error => res.writeHead(error.status ?? 500).end(JSON.stringify({ error: error.message, ...error.extra })));
  });
  const reply = await new Promise<Wire>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: `/api/import-v02/${importId}/sessions`, method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } }, async res => resolve(JSON.parse(await body(res))));
    req.on('error', reject);
    req.end(JSON.stringify({ harness, sourceKey: `${harness}.jsonl`, transcript }));
  });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return { store, sessionId: reply.sessionId as string, reply };
}

async function continueImported(adapter: Adapter, store: SessionStore, id: string, cwd: string, prompt: string, settled: string) {
  const events: Wire[] = [];
  const exited = Promise.withResolvers<void>();
  const runtime = await adapter.start({ id, cwd, stateDir: store.runtimeDir(id), access: undefined, onEvent: event => events.push(event), onExit: () => exited.resolve() });
  await runtime.prompt(prompt);
  await until(() => events.find(event => event.type === settled));
  runtime.close();
  await exited.promise;
}

test('Pi CLI: an imported v0.2 Pi session continues in the new workspace with its old turns', {
  skip: process.env.PF_STATION_PI_TEST_REAL !== '1', timeout: 60_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-import-pi-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const contexts: string[][] = [];
  const port = await listen(t, async (req, res) => {
    const request = JSON.parse(await body(req)) as Wire;
    contexts.push((request.messages as Wire[]).filter(message => message.role === 'user' || message.role === 'assistant')
      .map(message => `${message.role}:${text(message)}`));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'station-fixture',
      choices: [{ index: 0, delta: { role: 'assistant', content: `答 ${contexts.length}` }, finish_reason: 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  const homes = [join(root, 'v02-home'), join(root, 'v03-home')];
  for (const home of homes) {
    const agentDir = join(home, '.pi', 'agent');
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'fixture', defaultModel: 'station-fixture', defaultThinkingLevel: 'off', retry: { enabled: false } }));
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-key', models: [{ id: 'station-fixture' }] } } }));
  }
  const set = environment(t, { HOME: homes[0], XDG_CACHE_HOME: join(root, 'cache'), PI_TELEMETRY: '0' });
  const oldCwd = join(root, 'workspace');
  const oldState = join(root, 'v02-sessions');
  const ws = join(root, 'work', 'ws');
  await mkdir(oldCwd);
  await mkdir(oldState);
  await mkdir(ws, { recursive: true });
  await record(pi, randomUUID(), oldCwd, oldState, ['一', '二'], 'prompt_done');
  const [file] = (await readdir(oldState)).filter(name => name.endsWith('.jsonl'));
  const transcript = await readFile(join(oldState, file), 'utf8');

  set({ HOME: homes[1] });
  const { store, sessionId, reply } = await importInto(t, join(root, 'state'), ws, 'pi', transcript);
  assert.equal(reply.messages, 4);
  await continueImported(pi, store, sessionId, ws, '三', 'prompt_done');
  assert.deepEqual(contexts.at(-1), ['user:一', 'assistant:答 1', 'user:二', 'assistant:答 2', 'user:三']);
  // Pi wrote the new turn to the imported session file, the only one in its runtime directory.
  assert.deepEqual(await readdir(store.runtimeDir(sessionId)), [`${sessionId}.jsonl`]);
  assert.match(await readFile(join(store.runtimeDir(sessionId), `${sessionId}.jsonl`), 'utf8'), /三/);
});

// A minimal Anthropic Messages stream: one text block that ends the turn.
function reply(res: ServerResponse, model: unknown, answer: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type: string, data: Wire) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', { message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: answer } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  event('message_stop', {});
  res.end();
}

test('Claude CLI: an imported v0.2 Claude session resumes from the new workspace\'s project directory with its old turns', {
  skip: process.env.PF_STATION_CLAUDE_TEST_REAL !== '1', timeout: 180_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-import-claude-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const contexts: string[][] = [];
  const port = await listen(t, async (req, res) => {
    const raw = await body(req);
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages') || req.url.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"fixture"}}');
      return;
    }
    const request = JSON.parse(raw) as Wire;
    const context = (request.messages as Wire[]).filter(message => message.role === 'user' || message.role === 'assistant')
      .map(message => `${message.role}:${text(message)}`).filter(line => !line.endsWith(':'));
    contexts.push(context);
    reply(res, request.model, `答${context.at(-1)?.slice('user:'.length)}`);
  });
  const saved = Object.fromEntries(Object.keys(process.env).filter(key => /^(?:ANTHROPIC_|CLAUDE_|CLAUDECODE$)/.test(key)).map(key => [key, undefined]));
  environment(t, saved);
  const homes = [join(root, 'v02-home'), join(root, 'v03-home')];
  const set = environment(t, { HOME: homes[0], XDG_CACHE_HOME: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config'),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-ant-fixture-not-a-key',
    DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ...(process.getuid?.() === 0 ? { IS_SANDBOX: '1' } : {}) });
  const oldCwd = join(root, 'workspace');
  const oldId = randomUUID();
  const ws = join(root, 'work', 'ws');
  await mkdir(oldCwd);
  await mkdir(join(root, 'v02-sessions', oldId, 'runtime'), { recursive: true });
  await mkdir(ws, { recursive: true });
  assert.equal(await claude.available(), true);
  await record(claude, oldId, oldCwd, join(root, 'v02-sessions', oldId, 'runtime'), ['一', '二'], 'agent_settled');
  const transcript = await readFile(join(homes[0], '.claude', 'projects', claudeProjectDir(oldCwd), `${oldId}.jsonl`), 'utf8');

  set({ HOME: homes[1] });
  const { store, sessionId, reply: imported } = await importInto(t, join(root, 'state'), ws, 'claude', transcript);
  const file = join(homes[1], '.claude', 'projects', claudeProjectDir(ws), `${sessionId}.jsonl`);
  assert.equal(imported.claudeTranscript, file);
  assert.equal(imported.messages, 4);
  await continueImported(claude, store, sessionId, ws, '三', 'agent_settled');
  assert.deepEqual(contexts.at(-1), ['user:一', 'assistant:答一', 'user:二', 'assistant:答二', 'user:三']);
  // Claude resumed the imported file and wrote the new turn there, in the new cwd; no other transcript appeared.
  const files = (await readdir(join(homes[1], '.claude', 'projects'), { recursive: true })).filter(name => name.endsWith('.jsonl'));
  assert.deepEqual(files, [join(claudeProjectDir(ws), `${sessionId}.jsonl`)]);
  const frames = (await readFile(file, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line) as Wire);
  const third = frames.find(frame => frame.type === 'user' && text(frame.message as Wire) === '三');
  assert.deepEqual([third?.sessionId, third?.cwd], [sessionId, ws]);
});
