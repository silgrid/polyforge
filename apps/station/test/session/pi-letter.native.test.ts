// carries: packages/session/index.ts packages/session/src/adapters/pi.ts packages/session/src/pi-extensions/*
// A letter to a busy step with a real Pi, opt-in like pi.native.test.ts: PF_STATION_PI_TEST_REAL=1, PF_PI_EXTENSIONS_TEST_BIN
// (default `pi`). The model is a local OpenAI-compatible fixture server and HOME is a fresh directory: no account, no network.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createPiAdapter, sessions } from '@polyforge/session/service';
import { owner } from '../../src/services.ts';
import { claude } from './adapters.ts';

type Wire = Record<string, any>;

const binary = process.env.PF_PI_EXTENSIONS_TEST_BIN || 'pi';
const letter = 'LETTER: the review is back';

function textOf(message: Wire | undefined): string {
  if (typeof message?.content === 'string') return message.content;
  return Array.isArray(message?.content) ? message.content.map((part: Wire) => part?.text ?? '').join('') : '';
}

async function until(done: () => boolean, what: string) {
  for (const end = Date.now() + 20_000; !done(); await delay(20)) {
    if (Date.now() >= end) throw new Error(`Timed out waiting for ${what}`);
  }
}

test('a letter to a busy Pi step leaves its running command alone and is in the next model call, once', {
  skip: process.env.PF_STATION_PI_TEST_REAL !== '1', timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-pi-letter-'));
  const home = join(root, 'home'), cwd = join(root, 'work'), agentDir = join(home, '.pi', 'agent');
  const requests: Wire[] = [];
  const commands = ['touch started; while [ ! -e release ]; do sleep 0.1; done; echo first-finished', 'echo second-finished'];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const command = commands[requests.push(JSON.parse(body)) - 1];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: Wire, finish: string | null = null) => res.write(`data: ${JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'station-fixture',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`);
    if (command) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function',
        function: { name: 'bash', arguments: JSON.stringify({ command }) } }] });
      chunk({}, 'tool_calls');
    } else {
      chunk({ role: 'assistant', content: 'all done' });
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  const old = new Map(['HOME', 'XDG_CACHE_HOME', 'PI_TELEMETRY'].map(key => [key, process.env[key]]));
  let stop = () => {};
  t.after(async () => {
    stop();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  Object.assign(process.env, { HOME: home, XDG_CACHE_HOME: join(root, 'cache'), PI_TELEMETRY: '0' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await mkdir(cwd);
  await mkdir(agentDir, { recursive: true });
  // A step takes the account's models and credentials, not its defaults, so its model is named below.
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture-key', models: [{ id: 'station-fixture' }],
  } } }));

  const state = join(root, 'station');
  const service = sessions({ state, workspace: cwd, adapters: { pi: createPiAdapter(() => binary), claude } });
  const { id } = await service.start(owner, { harness: 'pi', cwd, requested: { model: { provider: 'fixture', id: 'station-fixture' } },
    profile: { kind: 'step', capsuleDir: cwd, stepAgent: { harnessRoot: state, operatorAgentDir: agentDir }, access: { files: 'workspace', network: 'open' }, env: { PF_STEP: 'build' } } });
  stop = () => void service.stop(owner, { id });
  const ends: Wire[] = [];
  let settled = false;
  service.subscribe(owner, { id }, event => {
    if (event.type === 'tool_execution_end') ends.push(event);
    if (event.type === 'prompt_done') settled = true;
  });
  await service.deliver(owner, { id, text: 'do the work' });
  await until(() => existsSync(join(cwd, 'started')), 'the first command');
  assert.ok((requests[0]!.tools as Wire[]).some(tool => tool.function.name === 'Agent'), 'the host extension is loaded');

  assert.equal(await service.deliver(owner, { id, text: letter }), 'queued');
  // Long enough for an interruption to show: the command holds until it is released.
  await delay(1_000);
  assert.equal(requests.length, 1);
  assert.equal(ends.length, 0);
  await writeFile(join(cwd, 'release'), '');
  await until(() => settled, 'the end of the run');

  const next = requests[1]!.messages as Wire[];
  assert.deepEqual(next.slice(-3).map(message => message.role), ['assistant', 'tool', 'user']);
  assert.equal(textOf(next.at(-2)).trim(), 'first-finished');
  assert.equal(textOf(next.at(-1)), letter);
  assert.equal(requests.length, 3);
  const last = requests[2]!.messages as Wire[];
  assert.equal(textOf(last.at(-1)).trim(), 'second-finished');
  assert.equal(last.filter(message => textOf(message).includes(letter)).length, 1);
  assert.deepEqual(ends.map(event => event.isError), [false, false]);
  const rows = service.history(owner, { id }).rows;
  assert.equal(rows.filter(row => row.kind === 'message' && row.message.text === letter).length, 1);
});
