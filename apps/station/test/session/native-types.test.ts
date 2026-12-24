// carries: packages/session/src/pi-extensions/subagents/* packages/session/src/pi-extensions/common.ts
// SA3 of Pi subagent v2 with a real Pi, opt-in like native.test.ts: PF_STATION_PI_TEST_REAL=1, PF_PI_EXTENSIONS_TEST_BINS
// (comma-separated; default PF_STATION_PI or `pi`). The model is a local OpenAI-compatible fixture server: no real key,
// no network. A custom type from <data root>/agents/*.md: its prompt, tools and (host default chain) model reach the child
// Pi; the Agent tool lists it; a chain model that is gone falls back to the parent's model and the result says so.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

type Wire = Record<string, any>;

const agentExtension = fileURLToPath(new URL('../../../../packages/session/src/pi-extensions/subagents/index.ts', import.meta.url));
const real = process.env.PF_STATION_PI_TEST_REAL === '1';
const bins = (process.env.PF_PI_EXTENSIONS_TEST_BINS || process.env.PF_STATION_PI || 'pi').split(',').map(bin => bin.trim()).filter(Boolean);
const subagentTools = ['Agent', 'steer_subagent', 'get_subagent_result'];

async function body(req: IncomingMessage): Promise<Wire> {
  let text = '';
  for await (const chunk of req) text += chunk;
  return JSON.parse(text) as Wire;
}

function textOf(message: Wire | undefined): string {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) return message.content.map((part: Wire) => part?.text ?? '').join('');
  return '';
}

const toolsOf = (request: Wire) => ((request.tools ?? []) as Wire[]).map(tool => tool.function?.name as string);

/** Parent requests (they offer Agent) follow the prompt; a child answers with what it was given. */
function fixtureServer(requests: Wire[]) {
  let calls = 0;
  return createServer(async (req, res) => {
    const request = await body(req);
    requests.push(request);
    const messages = request.messages as Wire[];
    const last = messages[messages.length - 1];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: Wire, finish: string | null = null) => res.write(`data: ${JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: request.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`);
    const say = (text: string) => {
      chunk({ role: 'assistant', content: text });
      chunk({}, 'stop');
      res.end('data: [DONE]\n\n');
    };
    const call = (name: string, args: Wire) => {
      calls += 1;
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${calls}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
      chunk({}, 'tool_calls');
      res.end('data: [DONE]\n\n');
    };
    if (!toolsOf(request).includes('Agent')) return say(`child on ${request.model} with ${toolsOf(request).sort().join(',')}`);
    if (last?.role === 'tool') return say(`tool said: ${textOf(last).slice(0, 600)}`);
    const prompt = textOf(messages.findLast(message => message.role === 'user'));
    if (prompt === 'sa3 type') return call('Agent', { description: 'review', prompt: 'child type', subagent_type: 'reviewer', run_in_background: false });
    if (prompt === 'sa3 unknown') return call('Agent', { description: 'x', prompt: 'child type', subagent_type: 'nobody', run_in_background: false });
    return say('hello');
  });
}

class Rpc {
  readonly events: Wire[] = [];
  readonly child: ChildProcessWithoutNullStreams;
  stderr = '';
  private buffer = '';
  constructor(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(bin, args, { cwd, env, stdio: 'pipe' });
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (this.buffer + chunk).split('\n');
      this.buffer = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) this.events.push(JSON.parse(line) as Wire);
    });
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => { this.stderr += chunk; });
  }
  async until<T>(find: (events: Wire[]) => T | undefined, what: string, ms = 30_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = find(this.events);
      if (found !== undefined) return found;
      if (this.child.exitCode !== null) throw new Error(`Pi exited (${this.child.exitCode}) while waiting for ${what}: ${this.stderr.slice(-2000)}`);
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}; events: ${this.events.map(event => event.type).join(',')}`);
      await delay(20);
    }
  }
  async request(command: Wire): Promise<Wire> {
    const id = randomUUID();
    const from = this.events.length;
    this.child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    return this.until(events => events.slice(from).find(event => event.type === 'response' && event.id === id), `response to ${command.type}`);
  }
  async idle(): Promise<void> {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const state = await this.request({ type: 'get_state' });
      if (!state.data.isStreaming && !state.data.isCompacting && !state.data.pendingMessageCount) return;
      if (Date.now() > deadline) throw new Error(`Pi did not become idle: ${JSON.stringify(state.data)}`);
      await delay(50);
    }
  }
  async prompt(message: string): Promise<number> {
    await this.idle();
    const from = this.events.length;
    const response = await this.request({ type: 'prompt', message });
    assert.equal(response.success, true, JSON.stringify(response));
    await this.until(events => events.slice(from).find(event => event.type === 'agent_settled'), `settle ${message}`);
    return from;
  }
  toolEnds(name: string, from: number): Wire[] {
    return this.events.slice(from).filter(event => event.type === 'tool_execution_end' && event.toolName === name);
  }
  async close() {
    if (this.child.exitCode !== null) return;
    this.child.kill('SIGTERM');
    await Promise.race([once(this.child, 'close'), delay(5_000)]);
    if (this.child.exitCode === null) this.child.kill('SIGKILL');
  }
}

for (const bin of bins) {
  let version = 'unknown';
  if (real) {
    try { version = execFileSync(bin, ['--version'], { encoding: 'utf8', env: { ...process.env, PI_OFFLINE: '1' } }).trim(); } catch { /* reported by the test */ }
  }
  test(`Pi ${version} (${bin}): a custom type's prompt, tools and default-chain model take effect; a gone chain model falls back to the parent's`, {
    skip: !real, timeout: 180_000,
  }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'pi-extensions-sa3-'));
    const home = join(root, 'home');
    const agentDir = join(home, '.pi', 'agent');
    const data = join(agentDir, 'polyforge');
    const cwd = join(root, 'worktree');
    const stateDir = join(root, 'state');
    const requests: Wire[] = [];
    const server = fixtureServer(requests);
    let rpc: Rpc | undefined;
    t.after(async () => {
      await rpc?.close();
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    await mkdir(join(data, 'agents'), { recursive: true });
    await mkdir(cwd);
    await mkdir(stateDir);
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'fixture', defaultModel: 'station-fixture', defaultThinkingLevel: 'off', retry: { enabled: false },
    }));
    const provider = (models: string[]) => ({ baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture-key',
      models: models.map(id => ({ id, input: ['text'] })) });
    const modelsJson = (withTier: boolean) => JSON.stringify({ providers: {
      fixture: provider(['station-fixture', 'station-fixture-2']), ...(withTier ? { tiered: provider(['tier-model']) } : {}) } });
    await writeFile(join(agentDir, 'models.json'), modelsJson(true));
    // A custom type (the shared format, PROTOCOL.md §10), and the host's resolution of the default chain it names.
    await writeFile(join(data, 'agents', 'reviewer.md'), [
      '---', 'name: reviewer', 'description: Reviews a change for bugs', 'model: default', 'pi-tools: read, ls',
      'claude-tools: Read, Glob', '---', '', 'CANARY-REVIEWER: you review code.', '',
    ].join('\n'));
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: { default: { model: 'tiered/tier-model' } } }));

    const env = { PATH: process.env.PATH, HOME: home, XDG_CACHE_HOME: join(root, 'cache'), PI_TELEMETRY: '0' };
    rpc = new Rpc(bin, [
      '--mode', 'rpc', '--session-dir', stateDir, '--session-id', randomUUID(),
      '--offline', '--no-approve', '--no-mcp', '--no-prompt-templates',
      '--tools', ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', ...subagentTools].join(','),
      '-e', agentExtension,
    ], cwd, env);
    await rpc.idle();

    // 1. The type runs: its tools only, its prompt after Pi's own system prompt, the default chain's model; the parent offered it.
    let before = requests.length;
    let from = await rpc.prompt('sa3 type');
    const parent = requests.slice(before).find(request => toolsOf(request).includes('Agent'))!;
    const agentTool = (parent.tools as Wire[]).find(tool => tool.function.name === 'Agent')!.function;
    assert.match(agentTool.description, /- reviewer: Reviews a change for bugs/);
    assert.equal(agentTool.parameters.properties.subagent_type.enum, undefined);
    const [ran] = rpc.toolEnds('Agent', from);
    assert.equal(ran.isError, false, JSON.stringify(ran.result));
    assert.equal(textOf(ran.result), 'child on tier-model with ls,read');
    assert.equal(ran.result.details.subagentType, 'reviewer');
    const child = requests.slice(before).find(request => !toolsOf(request).includes('Agent'))!;
    assert.equal(child.model, 'tier-model');
    assert.deepEqual(toolsOf(child).sort(), ['ls', 'read']);
    const system = textOf((child.messages as Wire[]).find(message => message.role === 'system' || message.role === 'developer'));
    assert.match(system, /You are a subagent: another agent delegated one task to you[\s\S]*CANARY-REVIEWER: you review code\./);

    // 2. The chain model's provider is removed after this Pi started (its registry may still list it): the agent runs on the
    //    parent's model and the result says so, it does not fail.
    await writeFile(join(agentDir, 'models.json'), modelsJson(false));
    before = requests.length;
    from = await rpc.prompt('sa3 type');
    const [fellBack] = rpc.toolEnds('Agent', from);
    assert.equal(fellBack.isError, false, JSON.stringify(fellBack.result));
    // Which check caught it (the registry, or Pi's startup error and a relaunch) depends on whether Pi reloaded models.json.
    t.diagnostic(textOf(fellBack.result));
    assert.match(textOf(fellBack.result), /^child on station-fixture with ls,read\n\n\[The subagent model tiered\/tier-model( \(the host default chain, type reviewer\))? is not available in Pi .*; this agent runs on the parent session's model \(fixture\/station-fixture\) instead\.\]$/);
    assert.deepEqual([...new Set(requests.slice(before).filter(request => !toolsOf(request).includes('Agent')).map(request => request.model))], ['station-fixture']);

    // 2b. A chain model this Pi's registry does not list (a known provider, so Pi itself would only warn and send the
    //     unknown id): caught before the start, on the parent's model.
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: { default: { model: 'fixture/never-there' } } }));
    before = requests.length;
    from = await rpc.prompt('sa3 type');
    const [unlisted] = rpc.toolEnds('Agent', from);
    assert.match(textOf(unlisted.result), /^child on station-fixture with ls,read\n\n\[The subagent model fixture\/never-there \(the host default chain, type reviewer\) is not available in Pi \(it was removed\)/);
    assert.ok(!requests.slice(before).some(request => request.model === 'never-there'));

    // 3. An unknown type fails with the list.
    from = await rpc.prompt('sa3 unknown');
    const [unknown] = rpc.toolEnds('Agent', from);
    assert.equal(unknown.isError, true);
    assert.match(textOf(unknown.result), /unknown subagent_type "nobody"; available: general-purpose, explore, reviewer\./);
  });
}
