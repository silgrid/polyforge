// carries: apps/workstation/service/pi-extensions/session-rules/*
// The host's session rules (FILELINK2, owner 12-05): the session-rules extension puts the one text (rules.ts) into the
// system prompt's sections before every run of a native Pi session — the first, and again after a compaction. The real
// Pi part is opt-in (PF_STATION_PI_TEST_REAL=1, PF_PI_EXTENSIONS_TEST_BINS as in native.test.ts): a local
// OpenAI-compatible fixture records what the model would receive; no real key, no network.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import sessionRules from '../session-rules/index.ts';
import { SESSION_RULES, SESSION_RULES_SECTION } from '../session-rules/rules.ts';
import { fakePi } from './helpers.ts';

type Wire = Record<string, any>;

test('the extension adds the same rules as their own section before every run, the first and the one after a compaction', { timeout: 5_000 }, async () => {
  const fake = fakePi();
  sessionRules(fake.pi);
  // Nothing a page or the host would see: no tool, no handshake, no message.
  assert.deepEqual([...fake.tools.keys()], []);
  assert.deepEqual([...fake.handlers.keys()], ['before_agent_start']);
  await fake.emit('session_start', fake.ctx());
  assert.deepEqual([fake.notes, fake.messages, fake.entries], [[], [], []]);
  // Pi builds each run's prompt options anew from the session's base (a compaction leaves the base alone).
  const run = async () => {
    const event = { type: 'before_agent_start', messageType: 'user', prompt: 'hi', systemPrompt: 'base',
      systemPromptOptions: { sections: { preamble: 'You are Pi.' } as Record<string, string> } };
    for (const handler of fake.handlers.get('before_agent_start')!) assert.equal(await handler(event, fake.ctx()), undefined);
    return event.systemPromptOptions.sections;
  };
  const first = await run();
  const afterCompaction = await run();
  assert.deepEqual(first, { preamble: 'You are Pi.', [SESSION_RULES_SECTION]: SESSION_RULES });
  assert.deepEqual(afterCompaction, first);
  assert.match(SESSION_RULES, /outside the current workspace .* write its absolute path/s);
  // A run whose event carries no sections (no structured prompt) is left as it is.
  await fake.handlers.get('before_agent_start')![0]({ type: 'before_agent_start' }, fake.ctx());
});

const real = process.env.PF_STATION_PI_TEST_REAL === '1';
const bins = (process.env.PF_PI_EXTENSIONS_TEST_BINS || process.env.PF_STATION_PI || 'pi').split(',').map(bin => bin.trim()).filter(Boolean);
const extension = fileURLToPath(new URL('../session-rules/index.ts', import.meta.url));

/** The system text of a recorded model request: its system (or developer) messages, joined. */
function systemOf(request: Wire): string {
  return (request.messages as Wire[]).filter(message => message.role === 'system' || message.role === 'developer')
    .map(message => typeof message.content === 'string' ? message.content : (message.content as Wire[]).map(part => part.text ?? '').join(''))
    .join('\n');
}
const lastUser = (request: Wire): string => {
  const message = (request.messages as Wire[]).filter(item => item.role === 'user').at(-1);
  return typeof message?.content === 'string' ? message.content : (message?.content as Wire[] | undefined)?.map(part => part.text ?? '').join('') ?? '';
};

for (const bin of bins) {
  let version = 'unknown';
  if (real) {
    try { version = execFileSync(bin, ['--version'], { encoding: 'utf8', env: { ...process.env, PI_OFFLINE: '1' } }).trim(); } catch { /* reported by the test */ }
  }
  test(`Pi ${version} (${bin}): the rules reach the model in the system prompt on the first prompt and after /compact`, { skip: !real, timeout: 60_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'pi-session-rules-'));
    const home = join(root, 'home');
    const agentDir = join(home, '.pi', 'agent');
    const requests: Wire[] = [];
    const server = createServer(async (req, res) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      requests.push(JSON.parse(text) as Wire);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: Wire, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: 'fixture',
        object: 'chat.completion.chunk', created: 1, model: 'station-fixture', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      chunk({ role: 'assistant', content: 'noted' });
      chunk({}, 'stop');
      res.end('data: [DONE]\n\n');
    });
    const child: { process?: ReturnType<typeof spawn> } = {};
    t.after(async () => {
      child.process?.kill('SIGKILL');
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    await mkdir(agentDir, { recursive: true });
    await mkdir(join(root, 'work'));
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'fixture', defaultModel: 'station-fixture', defaultThinkingLevel: 'off', retry: { enabled: false },
      // A compaction keeps (almost) nothing recent: the earlier prompts go into its summary.
      compaction: { keepRecentTokens: 1 } }));
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture-key',
      models: [{ id: 'station-fixture', input: ['text'] }] } } }));
    // The host's native launch (adapters/pi.ts) with this one extension.
    const pi = child.process = spawn(bin, ['--mode', 'rpc', '--session-dir', join(root, 'state'), '--session-id', randomUUID(),
      '--offline', '--no-approve', '--no-mcp', '--no-prompt-templates', '--tools', 'read,bash,grep,find,ls,edit,write', '-e', extension],
    { cwd: join(root, 'work'), env: { PATH: process.env.PATH, HOME: home, XDG_CACHE_HOME: join(root, 'cache'), PI_TELEMETRY: '0' }, stdio: 'pipe' });
    const events: Wire[] = [];
    let buffer = '';
    let stderr = '';
    pi.stdout!.setEncoding('utf8').on('data', (text: string) => {
      const lines = (buffer + text).split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) events.push(JSON.parse(line) as Wire);
    });
    pi.stderr!.setEncoding('utf8').on('data', (text: string) => { stderr += text; });
    const until = async (find: () => Wire | undefined, what: string) => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const found = find();
        if (found) return found;
        if (pi.exitCode !== null) throw new Error(`Pi exited (${pi.exitCode}) waiting for ${what}: ${stderr.slice(-2000)}`);
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}: ${events.map(event => event.type).join(',')}`);
        await delay(20);
      }
    };
    const request = async (command: Wire) => {
      const id = randomUUID();
      pi.stdin!.write(`${JSON.stringify({ ...command, id })}\n`);
      const response = await until(() => events.find(event => event.type === 'response' && event.id === id), command.type);
      assert.equal(response.success, true, JSON.stringify(response));
      return response;
    };
    const prompt = async (message: string) => {
      const from = events.length;
      await request({ type: 'prompt', message });
      await until(() => events.slice(from).find(event => event.type === 'agent_settled'), `settle ${message}`);
      return until(() => requests.find(item => lastUser(item) === message), `the model request of ${message}`);
    };

    const first = await prompt('first prompt');
    assert.ok(systemOf(first).includes(SESSION_RULES), systemOf(first).slice(-1500));
    assert.ok(systemOf(first).includes(`<${SESSION_RULES_SECTION}>`));
    await prompt('second prompt');
    await request({ type: 'compact' });
    const second = await prompt('after compaction');
    // The compaction summarized the first prompt away; the rules are still in the system prompt.
    assert.equal((second.messages as Wire[]).some(message => lastUser({ messages: [message] }) === 'first prompt'), false);
    assert.ok(systemOf(second).includes(SESSION_RULES), systemOf(second).slice(-1500));
  });
}
