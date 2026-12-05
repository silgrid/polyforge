import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { claude } from './fixtures/claude-adapter.ts';
import { claudeRewindPoint, listClaudeForkEntries } from './claude-fork.ts';
import type { Runtime } from './types.ts';

type Wire = Record<string, unknown>;

async function until<T>(find: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 60_000;
  while (true) {
    const result = find();
    if (result !== undefined) return result;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for a Claude event');
    await delay(20);
  }
}

async function readBody(req: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

// The text a message carries for the model, without Claude's injected <system-reminder> blocks.
function text(message: Wire): string {
  const content = message.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content as Wire[] : [];
  return blocks.filter(block => block.type === 'text' && typeof block.text === 'string' && !block.text.startsWith('<system-reminder>'))
    .map(block => block.text).join('');
}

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

// 「从此处编辑」 relies on the hidden --resume-session-at flag: Claude keeps the conversation up to the
// given chain entry, and the next prompt continues the same session file from there.
test('Claude CLI: a truncating resume continues the same native session from before an earlier prompt', {
  skip: process.env.PF_STATION_CLAUDE_TEST_REAL !== '1', timeout: 180_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'station-claude-rewind-')));
  const id = randomUUID();
  const cwd = join(root, 'worktree');
  const home = join(root, 'home');
  const stateDir = join(root, 'station', id, 'runtime');
  // Each request records the user and assistant texts the model is given.
  const contexts: string[][] = [];
  let countTokens = 0;
  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    if (req.url?.startsWith('/v1/messages/count_tokens')) countTokens++;
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages') || req.url.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"fixture"}}');
      return;
    }
    const body = JSON.parse(raw) as Wire;
    const context = (body.messages as Wire[]).filter(message => message.role === 'user' || message.role === 'assistant')
      .map(message => `${message.role}:${text(message)}`).filter(line => !line.endsWith(':'));
    contexts.push(context);
    reply(res, body.model, `答${context.at(-1)?.slice('user:'.length)}`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  // Claude reads the default ~/.claude of the station's HOME. Keep the caller's credentials and
  // Claude session variables away from the child: only the dummy key reaches the fixture.
  const saved = Object.entries(process.env).filter(([key]) => /^(?:ANTHROPIC_|CLAUDE_|CLAUDECODE$)/.test(key));
  for (const [key] of saved) delete process.env[key];
  const env: Record<string, string> = {
    HOME: home, XDG_CACHE_HOME: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config'),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: 'sk-ant-fixture-not-a-key',
    DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // Claude refuses bypassPermissions as root outside a declared sandbox; a root host sets IS_SANDBOX=1 the same way.
    ...(process.getuid?.() === 0 ? { IS_SANDBOX: '1' } : {}),
  };
  const replaced = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  let runtime: Runtime | undefined;
  t.after(async () => {
    runtime?.close();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    for (const [key, value] of replaced) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const [key, value] of saved) process.env[key] = value;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(cwd);
  await mkdir(stateDir, { recursive: true });

  const events: Wire[] = [];
  const exits: (Error | undefined)[] = [];
  let exited = Promise.withResolvers<void>();
  const start = (resumeAt?: string) => {
    exited = Promise.withResolvers<void>();
    return claude.start({ id, cwd, stateDir, access: undefined, ...(resumeAt ? { resumeAt } : {}), onEvent: event => events.push(event),
      onExit: error => { exits.push(error); exited.resolve(); } });
  };
  const ask = async (prompt: string) => {
    const from = events.length;
    const requests = contexts.length;
    await runtime!.prompt(prompt);
    assert.deepEqual(await until(() => events.slice(from).find(event => event.type === 'agent_settled')),
      { type: 'agent_settled', aborted: false });
    assert.equal(events.slice(from).some(event => event.type === 'prompt_error'), false);
    assert.equal(contexts.length, requests + 1, 'one model request per prompt');
    t.diagnostic(`${prompt} → ${JSON.stringify(contexts.at(-1))}`);
    return contexts.at(-1);
  };
  const stop = async () => {
    runtime!.close();
    await exited.promise;
    runtime = undefined;
    assert.deepEqual(exits.at(-1), undefined);
  };
  const source = { id, cwd, stateDir };
  const prompts = async () => (await listClaudeForkEntries(source)).map(entry => entry.content);
  const transcripts = async () => (await readdir(join(home, '.claude', 'projects'), { recursive: true }))
    .filter(name => name.endsWith('.jsonl'));

  assert.equal(await claude.available(), true);
  runtime = await start();
  await ask('一');
  // Each result asks for the summary breakdown (detail 'summary'): it arrives without a single count_tokens request.
  const breakdown = await until(() => events.find(event => event.type === 'context_usage' && Array.isArray((event.stats as Wire)?.categories)));
  t.diagnostic(`usage: ${JSON.stringify(breakdown)}`);
  assert.ok(((breakdown.stats as Wire).categories as Wire[]).some(row => row.kind === 'used'));
  assert.equal(countTokens, 0);
  await ask('二');
  assert.deepEqual(await ask('三'), ['user:一', 'assistant:答一', 'user:二', 'assistant:答二', 'user:三']);
  await stop();
  const files = await transcripts();
  assert.equal(files.length, 1);
  assert.match(files[0]!, new RegExp(`/${id}\\.jsonl$`));
  t.diagnostic(`transcript: ${files[0]}`);

  const entries = await listClaudeForkEntries(source);
  assert.deepEqual(entries.map(entry => entry.content), [[{ type: 'text', text: '一' }], [{ type: 'text', text: '二' }], [{ type: 'text', text: '三' }]]);
  const resumeAt = await claudeRewindPoint(source, entries[1]!.entryId);

  runtime = await start(resumeAt);
  assert.deepEqual(await ask('二改'), ['user:一', 'assistant:答一', 'user:二改']);
  await stop();
  assert.deepEqual(await prompts(), [[{ type: 'text', text: '一' }], [{ type: 'text', text: '二改' }]]);

  // A plain resume continues from the edited branch: the truncation is in the same native file.
  runtime = await start();
  assert.deepEqual(await ask('四'), ['user:一', 'assistant:答一', 'user:二改', 'assistant:答二改', 'user:四']);
  await stop();
  assert.deepEqual(await prompts(), [[{ type: 'text', text: '一' }], [{ type: 'text', text: '二改' }], [{ type: 'text', text: '四' }]]);
  assert.deepEqual(await transcripts(), files);
  assert.deepEqual(exits, [undefined, undefined, undefined]);
  const transcript = await readFile(join(home, '.claude', 'projects', files[0]!), 'utf8');
  const rows = transcript.trimEnd().split('\n').map(line => JSON.parse(line) as Wire);
  const user = (prompt: string) => rows.filter(row => row.type === 'user' && text(row.message as Wire) === prompt);
  // The edited prompt hangs off the resume point; the replaced turns stay in the file on their own branch.
  assert.deepEqual(user('二改').map(row => row.parentUuid), [resumeAt]);
  assert.deepEqual(user('二').map(row => row.parentUuid), [resumeAt]);
  assert.equal(user('三').length, 1);
  const evidence = process.env.PF_STATION_CLAUDE_TEST_RECORD;
  if (evidence) await writeFile(evidence, transcript);
});
