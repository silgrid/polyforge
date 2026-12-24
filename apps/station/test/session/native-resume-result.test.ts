// carries: packages/session/src/pi-extensions/subagents/* packages/session/src/pi-extensions/common.ts
// SA2 of Pi subagent v2 with a real Pi, opt-in like native.test.ts: PF_STATION_PI_TEST_REAL=1, PF_PI_EXTENSIONS_TEST_BINS
// (comma-separated; default PF_STATION_PI or `pi`). The model is a local OpenAI-compatible fixture server: no real key,
// no network. Covers get_subagent_result while running and after the end (and no second announcement), the
// subagent limit from <data root>/settings.json (enforced, and a change applies to the next spawn), and Agent{resume}
// continuing the child's history with the parent's current model.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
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

/**
 * The scripted model. A parent request offers the Agent tool and follows a script keyed by its prompt and its last
 * tool result; a child request offers only its profile's tools. `state.agent` is the id of the first background agent.
 */
function fixtureServer(requests: Wire[], state: { agent?: string; second?: string }) {
  let calls = 0;
  return createServer(async (req, res) => {
    const request = await body(req);
    requests.push(request);
    const messages = request.messages as Wire[];
    const last = messages[messages.length - 1];
    const tools = ((request.tools ?? []) as Wire[]).map(tool => tool.function?.name);
    const parent = tools.includes('Agent');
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
    if (!parent) {
      const prompt = textOf(messages.findLast(message => message.role === 'user'));
      if (prompt === 'child slow ALPHA') {
        await delay(2_500);
        return say('ALPHA noted');
      }
      if (prompt === 'child recall') {
        const seen = messages.some(message => textOf(message).includes('ALPHA'));
        return say(seen ? 'recalled ALPHA' : 'nothing to recall');
      }
      if (prompt === 'child pause') {
        await delay(1_500);
        return say('paused');
      }
      return say('child done');
    }
    const prompt = textOf(messages.findLast(message => message.role === 'user'));
    if (prompt.startsWith('Background agent')) return say('noted');
    if (last?.role === 'tool') {
      const result = textOf(last);
      // The `sa2 start` script: start, hit the limit, read it running, stay busy until it ended, read it again.
      const started = /Started background agent ([0-9a-f-]{36})/.exec(result);
      if (prompt === 'sa2 start' && started) {
        state.agent = started[1];
        return call('Agent', { description: 'over the limit', prompt: 'child done' });
      }
      if (prompt === 'sa2 start' && /already runs 1 subagents \(limit 1/.test(result)) return call('get_subagent_result', { agent_id: state.agent });
      if (prompt === 'sa2 start' && / running: remember/.test(result)) return call('bash', { command: 'sleep 5; echo rested' });
      if (prompt === 'sa2 start' && /rested/.test(result)) return call('get_subagent_result', { agent_id: state.agent });
      if (prompt === 'sa2 pair' && started && !state.second) {
        state.second = started[1];
        return call('Agent', { description: 'pair two', prompt: 'child pause' });
      }
      return say(`tool said: ${result.slice(0, 200)}`);
    }
    if (prompt === 'sa2 start') return call('Agent', { description: 'remember', prompt: 'child slow ALPHA' });
    if (prompt === 'sa2 pair') return call('Agent', { description: 'pair one', prompt: 'child pause' });
    if (prompt === 'sa2 resume') return call('Agent', { description: 'recall', prompt: 'child recall', resume: state.agent, run_in_background: false });
    if (prompt === 'sa2 resume unknown') return call('Agent', { description: 'recall', prompt: 'child recall', resume: randomUUID() });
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
  notifications(from = 0): Wire[] {
    return this.events.slice(from).filter(event => event.type === 'message_end' && event.message?.customType === 'polyforge.subagent-notification');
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
  test(`Pi ${version} (${bin}): get_subagent_result running and after the end; the subagent limit and its change; Agent{resume} continues the history`, {
    skip: !real, timeout: 180_000,
  }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'pi-extensions-sa2-'));
    const home = join(root, 'home');
    const agentDir = join(home, '.pi', 'agent');
    const data = join(agentDir, 'polyforge');
    const cwd = join(root, 'worktree');
    const stateDir = join(root, 'state');
    const requests: Wire[] = [];
    const script: { agent?: string; second?: string } = {};
    const server = fixtureServer(requests, script);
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
    await mkdir(data, { recursive: true });
    await mkdir(cwd);
    await mkdir(stateDir);
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'fixture', defaultModel: 'station-fixture', defaultThinkingLevel: 'off', retry: { enabled: false },
    }));
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture-key',
      models: [{ id: 'station-fixture', input: ['text'] }, { id: 'station-fixture-2', input: ['text'] }],
    } } }));
    // What the host publishes from the Harness setting (session-defaults.ts): one subagent at a time.
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: { limit: 1 } }));

    const sessionId = randomUUID();
    const env = { PATH: process.env.PATH, HOME: home, XDG_CACHE_HOME: join(root, 'cache'), PI_TELEMETRY: '0' };
    rpc = new Rpc(bin, [
      '--mode', 'rpc', '--session-dir', stateDir, '--session-id', sessionId,
      '--offline', '--no-approve', '--no-mcp', '--no-prompt-templates',
      '--tools', ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', ...subagentTools].join(','),
      '-e', agentExtension,
    ], cwd, env);
    await rpc.idle();

    // 1. Start a background agent; a second spawn is over the limit (1); get_subagent_result reads it running, then
    //    ended, within the same turn. Its result came through the tool: no notification follows.
    let from = await rpc.prompt('sa2 start');
    const agentId = script.agent!;
    assert.ok(agentId, 'the first agent started');
    const agentEnds = rpc.toolEnds('Agent', from);
    assert.equal(agentEnds.length, 2);
    assert.equal(agentEnds[1].isError, true);
    assert.match(textOf(agentEnds[1].result), /This session already runs 1 subagents \(limit 1, set in Polyforge's Harness settings\)/);
    const results = rpc.toolEnds('get_subagent_result', from);
    assert.equal(results.length, 2);
    assert.equal(results[0].isError, false, JSON.stringify(results[0].result));
    assert.equal(results[0].result.details.status, 'running');
    assert.match(textOf(results[0].result), new RegExp(`^Agent ${agentId} \\(general-purpose, background\\) running: remember`));
    assert.equal(results[1].result.details.status, 'completed');
    assert.match(textOf(results[1].result), /completed: remember[\s\S]*transcript: .*\.jsonl — 1 user \/ 1 assistant messages[\s\S]*Result:\nALPHA noted/);
    await rpc.idle();
    await delay(1_000);
    assert.deepEqual(rpc.notifications(from).map(event => textOf(event.message)), []);

    // 2. A raised limit applies to the next spawn of this running session: two background agents at once.
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: { limit: 2 } }));
    from = await rpc.prompt('sa2 pair');
    const pair = rpc.toolEnds('Agent', from);
    assert.deepEqual(pair.map(event => [event.isError, /Started background agent/.test(textOf(event.result))]), [[false, true], [false, true]]);
    await rpc.until(() => rpc!.notifications(from).length === 2 || undefined, 'both pair notifications');
    await rpc.idle();

    // 3. Resume the first agent with the parent's current model, switched since: the child continues its own history.
    assert.equal((await rpc.request({ type: 'set_model', provider: 'fixture', modelId: 'station-fixture-2' })).success, true);
    const firstFile = readdirSync(join(data, 'subagents', sessionId, agentId)).filter(name => name.endsWith(`_${agentId}.jsonl`));
    assert.equal(firstFile.length, 1);
    from = await rpc.prompt('sa2 resume');
    const [resumed] = rpc.toolEnds('Agent', from);
    assert.equal(resumed.isError, false, JSON.stringify(resumed.result));
    assert.equal(textOf(resumed.result), 'recalled ALPHA');
    assert.equal(resumed.result.details.agentId, agentId);
    assert.equal(resumed.result.details.sessionFile, join(data, 'subagents', sessionId, agentId, firstFile[0]));
    assert.deepEqual(readdirSync(join(data, 'subagents', sessionId, agentId)).filter(name => name.endsWith('.jsonl')), firstFile);
    const childRequest = requests.findLast(request => !((request.tools ?? []) as Wire[]).some(tool => tool.function?.name === 'Agent') &&
      textOf((request.messages as Wire[]).findLast(message => message.role === 'user')) === 'child recall')!;
    assert.equal(childRequest.model, 'station-fixture-2');
    const childTexts = (childRequest.messages as Wire[]).map(message => [message.role, textOf(message)]);
    assert.deepEqual(childTexts.filter(([role]) => role !== 'system'),
      [['user', 'child slow ALPHA'], ['assistant', 'ALPHA noted'], ['user', 'child recall']]);
    // The child still has its profile's tools only.
    assert.deepEqual((childRequest.tools as Wire[]).map(tool => tool.function.name).sort(), ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write']);

    // 4. A subagent model on the host default chain (resolved and published by the host) replaces the parent's: the parent is back
    //    on station-fixture, the resumed child runs on station-fixture-2.
    assert.equal((await rpc.request({ type: 'set_model', provider: 'fixture', modelId: 'station-fixture' })).success, true);
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: { limit: 2, model: { model: 'fixture/station-fixture-2' } } }));
    const before = requests.length;
    from = await rpc.prompt('sa2 resume');
    assert.equal(rpc.toolEnds('Agent', from)[0].isError, false);
    const tiered = requests.slice(before).filter(request => !((request.tools ?? []) as Wire[]).some(tool => tool.function?.name === 'Agent'));
    assert.deepEqual([...new Set(tiered.map(request => request.model))], ['station-fixture-2']);
    assert.ok(requests.slice(before).some(request => request.model === 'station-fixture' && ((request.tools ?? []) as Wire[]).some(tool => tool.function?.name === 'Agent')));

    // 5. Turned off (a session that loaded the extension before): Agent calls are refused.
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: { enabled: false } }));
    from = await rpc.prompt('sa2 resume');
    const [off] = rpc.toolEnds('Agent', from);
    assert.equal(off.isError, true);
    assert.match(textOf(off.result), /Subagents are turned off in Polyforge's Harness settings/);

    // 6. An id this session never started is refused.
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: {} }));
    from = await rpc.prompt('sa2 resume unknown');
    const [refused] = rpc.toolEnds('Agent', from);
    assert.equal(refused.isError, true);
    assert.match(textOf(refused.result), /no agent [0-9a-f-]+ was started in this session/);
  });
}
