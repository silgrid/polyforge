// carries: packages/session/src/pi-extensions/subagents/* packages/session/src/pi-extensions/common.ts packages/session/src/pi-steer.ts
// SA1 of Pi subagent v2 with a real Pi, opt-in like native.test.ts: PF_STATION_PI_TEST_REAL=1, PF_PI_EXTENSIONS_TEST_BINS
// (comma-separated; default PF_STATION_PI or `pi`). The model is a local OpenAI-compatible fixture server: no real key,
// no network. Covers the RPC child: steers from the model (steer_subagent) and from the page (the host's inbox route
// code) land together at the next step boundary without interrupting the running tool, and the page steer is listed in
// the completion notification; a steer for an unknown agent fails; Stop aborts a foreground child; a child Pi killed
// mid-run fails only its own run; a subagent cannot start agents, even with `pi -e …/subagents` in its bash; a Pi
// started without -e in the same HOME has none of the tools (nothing was installed).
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
import { steerPiSubagent } from '@polyforge/session/service';

type Wire = Record<string, any>;

const bgExtension = fileURLToPath(new URL('../../../../packages/session/src/pi-extensions/bg-tasks/index.ts', import.meta.url));
const agentExtension = fileURLToPath(new URL('../../../../packages/session/src/pi-extensions/subagents/index.ts', import.meta.url));
const real = process.env.PF_STATION_PI_TEST_REAL === '1';
const bins = (process.env.PF_PI_EXTENSIONS_TEST_BINS || process.env.PF_STATION_PI || 'pi').split(',').map(bin => bin.trim()).filter(Boolean);
const extensionTools = ['Agent', 'steer_subagent', 'get_subagent_result', 'bg_run', 'bg_status', 'bg_output', 'bg_stop'];
const subagentTools = ['Agent', 'steer_subagent', 'get_subagent_result'];
const unknownAgent = '00000000-0000-4000-8000-000000000000';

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
const usersOf = (request: Wire) => (request.messages as Wire[]).filter(message => message.role === 'user').map(textOf);

/**
 * The scripted model. A request is the parent's when it offers Agent, a probe's when its first user message is a
 * probe, a child's otherwise. `nested` is the command the nested child runs in bash.
 */
function fixtureServer(requests: Wire[], state: { hung: boolean; nested: string }) {
  let calls = 0;
  return createServer(async (req, res) => {
    const request = await body(req);
    requests.push(request);
    const messages = request.messages as Wire[];
    const last = messages[messages.length - 1];
    const users = usersOf(request);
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
    if (users[0]?.endsWith('probe')) return say('probe answered');
    if (!toolsOf(request).includes('Agent')) {
      const task = users[0] ?? '';
      const toolResults = messages.filter(message => message.role === 'tool').length;
      if (task === 'child steps') {
        // One long tool, then the answer listing every user message it saw.
        if (toolResults === 0) return call('bash', { command: 'sleep 4; echo slept-1' });
        return say(`child done; users=${JSON.stringify(users)}`);
      }
      if (task === 'child final') {
        // A text-only answer that takes 1.5 s: a steer meanwhile lands in the final step.
        if (users.length === 1) {
          chunk({ role: 'assistant', content: 'thinking… ' });
          await delay(1_500);
          return say('first answer');
        }
        return say(`final saw ${JSON.stringify(users.slice(1))}`);
      }
      if (task === 'child hang') return void res.on('close', () => { state.hung = true; });
      if (task === 'child nested') {
        if (toolResults === 0) return call('bash', { command: state.nested });
        return say('nested child done');
      }
      return say('child done');
    }
    if (last?.role === 'tool') return say('ack');
    const prompt = textOf(last);
    if (prompt.startsWith('Background agent')) return say('noted');
    if (prompt === 'agent bg steps') return call('Agent', { description: 'steps child', prompt: 'child steps', run_in_background: true });
    if (prompt === 'agent bg final') return call('Agent', { description: 'final child', prompt: 'child final', run_in_background: true });
    if (prompt === 'agent bg hang') return call('Agent', { description: 'hanging bg child', prompt: 'child hang', run_in_background: true });
    if (prompt === 'agent hang') return call('Agent', { description: 'hanging child', prompt: 'child hang', run_in_background: false });
    if (prompt === 'agent nested') return call('Agent', { description: 'nested child', prompt: 'child nested', run_in_background: false });
    if (prompt === 'steer it') {
      const started = messages.map(textOf).map(text => /Started background agent ([0-9a-f-]{36}) \(general-purpose\): steps child/.exec(text)?.[1])
        .filter(Boolean).at(-1);
      return call('steer_subagent', { agent_id: started, message: 'STEER-MODEL' });
    }
    if (prompt === 'steer unknown') return call('steer_subagent', { agent_id: unknownAgent, message: 'anyone there?' });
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
    this.send({ ...command, id });
    return this.until(events => events.slice(from).find(event => event.type === 'response' && event.id === id), `response to ${command.type}`);
  }
  async idle(ms = 30_000): Promise<void> {
    const deadline = Date.now() + ms;
    for (;;) {
      const state = await this.request({ type: 'get_state' });
      assert.equal(state.success, true, JSON.stringify(state));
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
  entries(type: string, from = 0): Wire[] {
    return this.events.slice(from).filter(event => event.type === 'entry_appended' && event.entry?.customType === type).map(event => event.entry.data);
  }
  toolEnd(from: number, name: string): Wire | undefined {
    return this.events.slice(from).find(event => event.type === 'tool_execution_end' && event.toolName === name);
  }
  async close() {
    if (this.child.exitCode !== null) return;
    this.child.kill('SIGTERM');
    await Promise.race([once(this.child, 'close'), delay(5_000)]);
    if (this.child.exitCode === null) this.child.kill('SIGKILL');
  }
}

/** The child processes of `pid` (Linux). */
const childrenOf = (pid: number) => readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number);

for (const bin of bins) {
  let version = 'unknown';
  let binPath = bin;
  if (real) {
    try { version = execFileSync(bin, ['--version'], { encoding: 'utf8', env: { ...process.env, PI_OFFLINE: '1' } }).trim(); } catch { /* reported by the test */ }
    try { binPath = bin.includes('/') ? bin : execFileSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' }).trim(); } catch { /* as given */ }
  }
  test(`Pi ${version} (${bin}): steer from the model and the page at the next step; unknown id; abort; child crash; no nesting; nothing installed`, {
    skip: !real, timeout: 180_000,
  }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'pi-extensions-steer-'));
    const home = join(root, 'home');
    const agentDir = join(home, '.pi', 'agent');
    const cwd = join(root, 'worktree');
    const stateDir = join(root, 'state');
    const requests: Wire[] = [];
    const state = {
      hung: false,
      // The nested probe: the subagent's own `pi -e <subagents>` naming the three tools, and the environment flag.
      nested: `echo flag=$POLYFORGE_SUBAGENT; ${JSON.stringify(binPath)} --mode json -p --offline --no-session --no-approve --no-mcp ` +
        `-e ${JSON.stringify(agentExtension)} --tools read,${subagentTools.join(',')} "nested probe" >/dev/null 2>&1; echo nested-exit=$?`,
    };
    const server = fixtureServer(requests, state);
    let rpc: Rpc | undefined;
    const oldHome = process.env.HOME;
    t.after(async () => {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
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
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'fixture', defaultModel: 'station-fixture', defaultThinkingLevel: 'off', retry: { enabled: false },
    }));
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture-key',
      models: [{ id: 'station-fixture', input: ['text'] }],
    } } }));
    const sessionId = randomUUID();
    const env = { PATH: process.env.PATH, HOME: home, XDG_CACHE_HOME: join(root, 'cache'), PI_TELEMETRY: '0' };
    rpc = new Rpc(bin, [
      '--mode', 'rpc', '--session-dir', stateDir, '--session-id', sessionId,
      '--offline', '--no-approve', '--no-mcp', '--no-prompt-templates',
      '--tools', ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', ...extensionTools].join(','),
      '-e', bgExtension, '-e', agentExtension,
    ], cwd, env);
    const data = join(agentDir, 'polyforge');

    // Protocol 2 handshakes, the subagents extension naming its three tools.
    const handshakes = await rpc.until(events => {
      const found = events.filter(event => event.type === 'extension_ui_request' && event.method === 'notify')
        .map(event => { try { return JSON.parse(event.message) as Wire; } catch { return undefined; } })
        .filter((value): value is Wire => Boolean(value?.polyforgeExtension));
      return found.length === 2 ? found : undefined;
    }, 'handshakes');
    for (const value of handshakes) assert.equal(value.protocol, 2);
    assert.deepEqual(handshakes.find(value => value.polyforgeExtension === 'subagents')!.tools, subagentTools);

    // 1. A background agent in a 4 s tool; a steer from the model (steer_subagent) and one from the page (the host route's
    //    code, through the inbox) while the tool runs: both arrive together after the tool, which ran to its end.
    let from = await rpc.prompt('agent bg steps');
    const started = rpc.toolEnd(from, 'Agent')!;
    assert.equal(started.isError, false, JSON.stringify(started.result));
    const agentId = /Started background agent ([0-9a-f-]{36})/.exec(textOf(started.result))![1];
    const childRequests = () => requests.filter(request => usersOf(request)[0] === 'child steps');
    await rpc.until(() => childRequests().length ? true : undefined, 'the child\'s first request');
    await delay(300);
    from = await rpc.prompt('steer it');
    const steered = rpc.toolEnd(from, 'steer_subagent')!;
    assert.equal(steered.isError, false, JSON.stringify(steered.result));
    assert.match(textOf(steered.result), new RegExp(`^Steer queued for agent ${agentId}\\. It reaches the agent after its current step ends`));
    process.env.HOME = home;
    assert.deepEqual(await steerPiSubagent(sessionId, agentId, 'STEER-PAGE'), { disposition: 'queued' });
    assert.equal(childRequests().length, 1, 'neither steer interrupted the running tool');
    const notice = await rpc.until(events => events.find(event => event.type === 'message_end' &&
      event.message?.customType === 'polyforge.subagent-notification' && event.message.details?.agentId === agentId), 'steps notification');
    const second = childRequests()[1];
    assert.ok(second, 'the child asked the model again after the tool');
    const roles = (second.messages as Wire[]).map(message => message.role);
    const toolAt = roles.lastIndexOf('tool');
    assert.match(textOf((second.messages as Wire[])[toolAt]), /slept-1/, 'the tool ran to its end');
    assert.deepEqual((second.messages as Wire[]).slice(toolAt + 1).map(textOf), ['STEER-MODEL', 'STEER-PAGE'],
      'both steers, together, right after the tool result');
    assert.equal(childRequests().length, 2);
    const noticeText = textOf(notice.message);
    assert.match(noticeText, /completed: steps child[\s\S]*child done; users=\["child steps","STEER-MODEL","STEER-PAGE"\]/);
    assert.match(noticeText, /The user steered this agent once while it ran \(it followed these instructions too\):\n- STEER-PAGE$/);
    assert.deepEqual(rpc.entries('polyforge.subagent-steer').map(entry => [entry.agentId, entry.by, entry.text]),
      [[agentId, 'model', 'STEER-MODEL'], [agentId, 'user', 'STEER-PAGE']]);
    // The finished agent refuses steers: the route sees agent.json is not running.
    await rpc.idle();
    await assert.rejects(steerPiSubagent(sessionId, agentId, 'too late'), { httpStatus: 409 });

    // 1b. A steer during the child's last, text-only step: the child still gets it (one more round) before it finishes.
    from = await rpc.prompt('agent bg final');
    const finalId = /Started background agent ([0-9a-f-]{36})/.exec(textOf(rpc.toolEnd(from, 'Agent')!.result))![1];
    await rpc.until(() => requests.some(request => usersOf(request)[0] === 'child final') || undefined, 'the final child\'s request');
    await delay(400);
    assert.deepEqual(await steerPiSubagent(sessionId, finalId, 'STEER-FINAL'), { disposition: 'queued' });
    const finalNotice = await rpc.until(events => events.find(event => event.type === 'message_end' &&
      event.message?.customType === 'polyforge.subagent-notification' && event.message.details?.agentId === finalId), 'final notification');
    assert.match(textOf(finalNotice.message), /completed: final child[\s\S]*Result:\nfinal saw \["STEER-FINAL"\]/);
    await rpc.idle();

    // 2. steer_subagent for an id this session never started fails with the reason.
    from = await rpc.prompt('steer unknown');
    const unknown = rpc.toolEnd(from, 'steer_subagent')!;
    assert.equal(unknown.isError, true);
    assert.match(textOf(unknown.result), new RegExp(`no agent ${unknownAgent} was started in this session`));

    // 3. Stop during a foreground agent: the child is aborted over RPC and the card ends as stopped.
    await rpc.idle();
    from = rpc.events.length;
    const hangPrompt = rpc.request({ type: 'prompt', message: 'agent hang' });
    // A foreground agent writes its running entry too (it is in the page's running list and takes steers).
    await rpc.until(() => rpc!.entries('polyforge.subagent', from).find(entry => entry.status === 'running' && entry.background === false), 'hanging agent');
    assert.equal((await hangPrompt).success, true);
    await delay(300);
    const stopAt = Date.now();
    assert.equal((await rpc.request({ type: 'abort' })).success, true);
    await rpc.idle();
    assert.ok(Date.now() - stopAt < 4_000, `stop took ${Date.now() - stopAt} ms`);
    const hangEnd = rpc.toolEnd(from, 'Agent')!;
    assert.equal(hangEnd.isError, true);
    assert.match(textOf(hangEnd.result), /Agent stopped/);
    await rpc.until(() => state.hung || undefined, 'the child connection to close');
    const fgEntries = rpc.entries('polyforge.subagent', from);
    assert.deepEqual(fgEntries.map(entry => [entry.status, entry.background]), [['running', false], ['stopped', false]]);

    // 4. A child Pi killed mid-run (as the OOM killer would): only its run fails; the parent session goes on.
    from = await rpc.prompt('agent bg hang');
    const bg = await rpc.until(() => rpc!.entries('polyforge.subagent', from).find(entry => entry.status === 'running'), 'bg hang running');
    const [childPi] = await rpc.until(() => { const kids = childrenOf(bg.childPid); return kids.length ? kids : undefined; }, 'the child Pi');
    process.kill(childPi, 'SIGKILL');
    const failed = await rpc.until(() => rpc!.entries('polyforge.subagent', from).find(entry => entry.status !== 'running'), 'bg hang end');
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /signal SIGKILL/);
    await rpc.until(events => events.slice(from).find(event => event.type === 'message_end' &&
      event.message?.customType === 'polyforge.subagent-notification' && /failed: hanging bg child/.test(textOf(event.message))), 'crash notification');
    await rpc.idle();
    from = await rpc.prompt('hello there');
    assert.ok(rpc.events.slice(from).some(event => event.type === 'message_end' && textOf(event.message) === 'hello'), 'the parent still answers');

    // 5. No nesting: the child is offered its profile's tools only, its bash has POLYFORGE_SUBAGENT=1, and a Pi it starts
    //    itself with `-e <subagents>` naming the three tools gets none of them.
    from = await rpc.prompt('agent nested');
    const nestedEnd = rpc.toolEnd(from, 'Agent')!;
    assert.equal(nestedEnd.isError, false, JSON.stringify(nestedEnd.result));
    const nestedChild = requests.filter(request => usersOf(request)[0] === 'child nested');
    assert.ok(nestedChild.length >= 2);
    for (const request of nestedChild) assert.ok(!toolsOf(request).some(tool => subagentTools.includes(tool)), JSON.stringify(toolsOf(request)));
    const bashResult = textOf((nestedChild.at(-1)!.messages as Wire[]).findLast(message => message.role === 'tool'));
    assert.match(bashResult, /flag=1/);
    assert.match(bashResult, /nested-exit=0/);
    const probe = requests.find(request => usersOf(request)[0] === 'nested probe');
    assert.ok(probe, 'the nested Pi asked the model');
    assert.deepEqual(toolsOf(probe), ['read'], 'the nested Pi registered no subagent tool');

    // 6. Nothing was installed: a Pi in the same HOME without -e (a terminal's pi, a work item's) has none of the tools.
    await rpc.close();
    // Asynchronously: the fixture model answers from this process.
    const plainPi = spawn(bin, ['--mode', 'json', '-p', '--offline', '--no-session', '--no-approve', '--tools', ['read', ...extensionTools].join(','),
      'plain probe'], { cwd, env, stdio: 'ignore' });
    const [plainCode] = await Promise.race([once(plainPi, 'exit'), delay(30_000).then(() => ['timeout'])]);
    assert.equal(plainCode, 0);
    const plain = requests.find(request => usersOf(request)[0] === 'plain probe');
    assert.ok(plain);
    assert.deepEqual(toolsOf(plain), ['read']);
    assert.equal(existsSync(join(agentDir, 'extensions')), false);
    assert.ok(existsSync(join(data, 'subagents', sessionId, agentId, 'inbox')), 'the inbox stays with the session');
  });
}
