// carries: packages/session/src/pi-extensions/*
// Real Pi, opt-in: PF_STATION_PI_TEST_REAL=1. PF_PI_EXTENSIONS_TEST_BINS lists the Pi executables to run
// (comma-separated; default: PF_STATION_PI or `pi`), e.g. the installed 1.4.0 and a 1.7.0 under npm --prefix.
// The model is a local OpenAI-compatible fixture server: no real key, no network.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseProcStat } from '@polyforge/kernel';

type Wire = Record<string, any>;

const bgExtension = fileURLToPath(new URL('../../../../packages/session/src/pi-extensions/bg-tasks/index.ts', import.meta.url));
const agentExtension = fileURLToPath(new URL('../../../../packages/session/src/pi-extensions/subagents/index.ts', import.meta.url));
const real = process.env.PF_STATION_PI_TEST_REAL === '1';
const bins = (process.env.PF_PI_EXTENSIONS_TEST_BINS || process.env.PF_STATION_PI || 'pi').split(',').map(bin => bin.trim()).filter(Boolean);
const extensionTools = ['Agent', 'steer_subagent', 'get_subagent_result', 'bg_run', 'bg_status', 'bg_output', 'bg_stop'];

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
 * The scripted model. The parent session is the request that offers the Agent tool; a child
 * request offers only its profile's tools. A tool result is acknowledged; a notification
 * (a custom message, sent to the model as a user message) is answered with `noted`.
 */
function fixtureServer(requests: Wire[], hung: { closed: boolean }) {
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
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'station-fixture',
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
    if (last?.role === 'tool') return say(parent ? 'ack' : 'child done');
    const prompt = textOf(last);
    if (!parent) {
      // A child that never gets its answer: only a stop ends it, and its connection then closes.
      if (prompt.includes('child hang')) return void res.on('close', () => { hung.closed = true; });
      if (prompt.includes('child slow')) await delay(800);
      if (prompt.includes('child list')) return call('ls', { path: '.' });
      return say('child done');
    }
    if (prompt.startsWith('Background task') || prompt.startsWith('Background agent')) return say('noted');
    const bg = /^run bg: (.*)$/s.exec(prompt);
    if (bg) return call('bg_run', { command: bg[1] });
    if (prompt === 'agent fg') return call('Agent', { description: 'list files', prompt: 'child list', subagent_type: 'explore', run_in_background: false });
    if (prompt === 'agent bg') return call('Agent', { description: 'slow child', prompt: 'child slow', run_in_background: true });
    if (prompt === 'agent hang') return call('Agent', { description: 'hanging child', prompt: 'child hang', run_in_background: false });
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
  send(command: Wire) {
    this.child.stdin.write(`${JSON.stringify(command)}\n`);
  }
  async until<T>(find: (events: Wire[]) => T | undefined, what: string, ms = 20_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = find(this.events);
      if (found !== undefined) return found;
      if (this.child.exitCode !== null) throw new Error(`Pi exited (${this.child.exitCode}) while waiting for ${what}: ${this.stderr.slice(-2000)}`);
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}; events: ${this.events.map(event => event.type).join(',')}`);
      await delay(20);
    }
  }
  /** Sends one RPC command and waits for its response. */
  async request(command: Wire): Promise<Wire> {
    const id = randomUUID();
    const from = this.events.length;
    this.send({ ...command, id });
    return this.until(events => events.slice(from).find(event => event.type === 'response' && event.id === id), `response to ${command.type}`);
  }
  /**
   * Waits until the session is idle with nothing queued. Pi writes a response after every event it emitted
   * before it, so once get_state says idle, the settled run's last events (agent_settled among them) are
   * already in `events`: a step that starts after idle() never mistakes them for its own.
   */
  async idle(ms = 20_000): Promise<void> {
    const deadline = Date.now() + ms;
    for (;;) {
      const state = await this.request({ type: 'get_state' });
      assert.equal(state.success, true, JSON.stringify(state));
      if (!state.data.isStreaming && !state.data.isCompacting && !state.data.pendingMessageCount) return;
      if (Date.now() > deadline) throw new Error(`Pi did not become idle: ${JSON.stringify(state.data)}`);
      await delay(50);
    }
  }
  /** Sends a prompt to the idle session and waits for the run it starts to settle; returns where its events start. */
  async prompt(message: string): Promise<number> {
    await this.idle();
    const from = this.events.length;
    const response = await this.request({ type: 'prompt', message });
    assert.equal(response.success, true, JSON.stringify(response));
    await this.until(events => events.slice(from).find(event => event.type === 'agent_settled'), `settle ${message}`);
    return from;
  }
  entries(type: string, from = 0): Wire[] {
    return this.events.slice(from).filter(event => event.type === 'entry_appended' && event.entry?.customType === type).map(event => event.entry.data);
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
  test(`Pi ${version} (${bin}): -e loads both extensions; foreground Agent; background task wake; host stop; background Agent; Stop during Agent`, {
    skip: !real, timeout: 120_000,
  }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'pi-extensions-native-'));
    const home = join(root, 'home');
    const agentDir = join(home, '.pi', 'agent');
    const cwd = join(root, 'worktree');
    const stateDir = join(root, 'state');
    const requests: Wire[] = [];
    const hung = { closed: false };
    const server = fixtureServer(requests, hung);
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
    await mkdir(agentDir, { recursive: true });
    await mkdir(cwd);
    await mkdir(stateDir);
    await writeFile(join(cwd, 'fixture.txt'), 'fixture\n');
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'fixture', defaultModel: 'station-fixture', defaultThinkingLevel: 'off', retry: { enabled: false },
    }));
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture-key',
      models: [{ id: 'station-fixture', input: ['text'] }],
    } } }));

    const sessionId = randomUUID();
    const env = { PATH: process.env.PATH, HOME: home, XDG_CACHE_HOME: join(root, 'cache'), PI_TELEMETRY: '0' };
    // The host's native launch (adapters/pi.ts) plus the two -e paths and the seven tool names.
    rpc = new Rpc(bin, [
      '--mode', 'rpc', '--session-dir', stateDir, '--session-id', sessionId,
      '--offline', '--no-approve', '--no-mcp', '--no-prompt-templates',
      '--tools', ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', ...extensionTools].join(','),
      '-e', bgExtension, '-e', agentExtension,
    ], cwd, env);

    // 1. Both handshakes arrive as notify requests before anything else is asked.
    const handshakes = await rpc.until(events => {
      const found = events.filter(event => event.type === 'extension_ui_request' && event.method === 'notify')
        .map(event => { try { return JSON.parse(event.message) as Wire; } catch { return undefined; } })
        .filter((value): value is Wire => Boolean(value?.polyforgeExtension));
      return found.length === 2 ? found : undefined;
    }, 'handshakes');
    assert.deepEqual(handshakes.map(value => value.polyforgeExtension).sort(), ['bg-tasks', 'subagents']);
    for (const value of handshakes) assert.equal(value.protocol, 2);
    const stateId = randomUUID();
    rpc.send({ id: stateId, type: 'get_state' });
    const state = await rpc.until(events => events.find(event => event.id === stateId), 'get_state');
    assert.equal(state.success, true, JSON.stringify(state));
    assert.equal(state.data.sessionId, sessionId);
    const data = join(agentDir, 'polyforge');

    // 2. Foreground Agent: progress updates with polyforge-subagent details, then the child's answer.
    let from = await rpc.prompt('agent fg');
    const updates = rpc.events.slice(from).filter(event => event.type === 'tool_execution_update' && event.toolName === 'Agent')
      .map(event => event.partialResult?.details);
    assert.ok(updates.length >= 2, `updates: ${updates.length}`);
    for (const details of updates) {
      assert.equal(details.kind, 'polyforge-subagent');
      assert.equal(details.background, false);
      assert.ok(Buffer.byteLength(JSON.stringify(details)) < 8 * 1024);
    }
    assert.equal(updates.at(-1).status, 'completed');
    assert.equal(updates.at(-1).result, 'child done');
    assert.ok(updates.some(details => details.tools.some((tool: Wire) => tool.name === 'ls' && tool.status === 'success')));
    const end = rpc.events.slice(from).find(event => event.type === 'tool_execution_end' && event.toolName === 'Agent')!;
    assert.equal(end.isError, false, JSON.stringify(end.result));
    assert.match(textOf(end.result), /child done/);
    const fgFile = updates.at(-1).sessionFile as string;
    assert.ok(fgFile.startsWith(join(data, 'subagents', sessionId) + '/') && existsSync(fgFile), fgFile);
    // The child: its profile's tools only (no extension tool), the parent's model, its own system prompt.
    const childRequest = requests.find(request => textOf((request.messages as Wire[]).find(message => message.role === 'user')) === 'child list');
    assert.ok(childRequest, 'the child asked the model');
    assert.deepEqual((childRequest.tools as Wire[]).map(tool => tool.function.name).sort(), ['bash', 'find', 'grep', 'ls', 'read']);
    assert.match(textOf((childRequest.messages as Wire[])[0]), /exploration subagent/);

    // 3. A background task: running and succeeded entries, then a run of its own started by the notification.
    from = await rpc.prompt('run bg: echo from-background');
    const done = await rpc.until(() => rpc!.entries('polyforge.bg-task', from).find(entry => entry.status !== 'running'), 'task end');
    assert.equal(done.status, 'succeeded');
    assert.equal(readFileSync(done.logPath, 'utf8'), 'from-background\n');
    assert.ok(done.logPath.startsWith(join(data, 'bg-tasks', sessionId) + '/'));
    const running = rpc.entries('polyforge.bg-task', from).find(entry => entry.status === 'running')!;
    assert.equal(running.id, done.id);
    assert.ok(running.wrapperPid > 0 && typeof running.wrapperStart === 'number');
    // The wake is a run of its own: after the prompt's run settled, a new run starts with the notification
    // (no prompt command in between) and the model answers it.
    const promptEnd = from + rpc.events.slice(from).findIndex(event => event.type === 'agent_settled');
    const wake = await rpc.until(events => {
      const index = events.slice(promptEnd).findIndex(event => event.type === 'message_end' &&
        event.message?.role === 'custom' && event.message.customType === 'polyforge.bg-task-notification');
      return index < 0 ? undefined : promptEnd + index;
    }, 'task notification');
    assert.ok(rpc.events.slice(promptEnd, wake).some(event => event.type === 'agent_start'));
    assert.ok(textOf(rpc.events[wake].message).startsWith(`Background task \`${done.id}\` succeeded`));
    await rpc.until(events => events.slice(wake).find(event => event.type === 'agent_settled'), 'wake run');
    assert.ok(rpc.events.slice(wake).some(event => event.type === 'message_end' && textOf(event.message) === 'noted'));

    // 4. The host's stop: SIGTERM to the wrapper after checking its start time; stopped entry and a wake.
    from = await rpc.prompt('run bg: sleep 30');
    const sleeping = await rpc.until(() => rpc!.entries('polyforge.bg-task', from).find(entry => entry.status === 'running'), 'sleep task');
    assert.equal(Number(parseProcStat(readFileSync(`/proc/${sleeping.wrapperPid}/stat`, 'utf8'))?.start), sleeping.wrapperStart);
    process.kill(sleeping.wrapperPid, 'SIGTERM');
    const stopped = await rpc.until(() => rpc!.entries('polyforge.bg-task', from).find(entry => entry.status !== 'running'), 'stopped task');
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.reason, 'stopped');
    await rpc.until(events => events.slice(from).find(event => event.type === 'message_end' &&
      event.message?.customType === 'polyforge.bg-task-notification' && /was stopped/.test(textOf(event.message))), 'stop notification');
    await rpc.idle();
    assert.throws(() => process.kill(-sleeping.wrapperPid, 0), /ESRCH/);

    // 5. A background Agent: returns at once, running then completed entries, and a notification carrying its result.
    from = await rpc.prompt('agent bg');
    const started = rpc.events.slice(from).find(event => event.type === 'tool_execution_end' && event.toolName === 'Agent')!;
    assert.equal(started.isError, false, JSON.stringify(started.result));
    assert.match(textOf(started.result), /Started background agent/);
    const agentDone = await rpc.until(() => rpc!.entries('polyforge.subagent', from).find(entry => entry.status !== 'running'), 'agent end');
    assert.equal(agentDone.status, 'completed');
    const agentRunning = rpc.entries('polyforge.subagent', from).find(entry => entry.status === 'running')!;
    assert.equal(agentRunning.agentId, agentDone.agentId);
    assert.ok(agentRunning.childPid > 0 && typeof agentRunning.childStart === 'number');
    assert.ok(agentRunning.sessionFile.startsWith(join(data, 'subagents', sessionId, agentRunning.agentId) + '/'));
    assert.ok(existsSync(agentDone.sessionFile));
    const agentNotice = await rpc.until(events => events.slice(from).find(event => event.type === 'message_end' &&
      event.message?.customType === 'polyforge.subagent-notification'), 'agent notification');
    assert.match(textOf(agentNotice.message), /completed: slow child[\s\S]*child done/);
    await rpc.until(events => events.slice(from).filter(event => event.type === 'message_end' && textOf(event.message) === 'noted').length ? true : undefined, 'agent wake answer');
    await rpc.idle();

    // 6. Stop (RPC abort) during a foreground Agent: the child is stopped and the card ends as stopped.
    await rpc.idle();
    from = rpc.events.length;
    const hangPrompt = rpc.request({ type: 'prompt', message: 'agent hang' });
    await rpc.until(events => events.slice(from).find(event => event.type === 'tool_execution_update' && event.toolName === 'Agent'), 'hanging agent');
    assert.equal((await hangPrompt).success, true);
    await delay(300);
    // The abort's response comes once the aborted run settled; idle() then confirms nothing else runs.
    assert.equal((await rpc.request({ type: 'abort' })).success, true);
    await rpc.idle();
    const hangEvents = rpc.events.slice(from);
    const hangEnd = hangEvents.findIndex(event => event.type === 'tool_execution_end' && event.toolName === 'Agent');
    assert.ok(hangEnd > 0, hangEvents.map(event => event.type).join(','));
    assert.equal(hangEvents[hangEnd].isError, true);
    const hangUpdates = hangEvents.slice(0, hangEnd).filter(event => event.type === 'tool_execution_update' && event.toolName === 'Agent');
    assert.equal(hangUpdates.at(-1)!.partialResult.details.status, 'stopped');
    await rpc.until(() => hung.closed || undefined, 'the child connection to close');

    // Nothing was installed into the agent directory.
    assert.equal(existsSync(join(agentDir, 'extensions')), false);
  });
}
