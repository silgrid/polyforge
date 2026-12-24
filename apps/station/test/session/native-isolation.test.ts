// carries: packages/session/src/pi-extensions/subagents/* packages/session/src/pi-extensions/common.ts
// SA4 of Pi subagent v2 with a real Pi, opt-in like native.test.ts: PF_STATION_PI_TEST_REAL=1, PF_PI_EXTENSIONS_TEST_BINS
// (comma-separated; default PF_STATION_PI or `pi`). The model is a local OpenAI-compatible fixture server: no real key,
// no network. Pi gets PF_STATION_WORKSPACES as the host's Pi does. Covers Agent{isolation: "worktree"} (the child runs and
// edits in its worktree, on its branch; the parent checkout stays untouched; the kept worktree is reported), a resume
// continuing in it, a clean run leaving no worktree, the refusal for tracked changes, and Agent{input_files}.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { later } from '../../../../test/fixtures/teardown.ts';
import { gitIn, workstation } from './isolation-helpers.ts';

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
 * The scripted model. A parent request (it offers Agent) calls Agent as its prompt says; a child request follows a
 * script keyed by the end of its first prompt (an isolated child's starts with the extension's note).
 */
function fixtureServer(requests: Wire[], state: { agent?: string }) {
  let calls = 0;
  return createServer(async (req, res) => {
    const request = await body(req);
    requests.push(request);
    const messages = request.messages as Wire[];
    const last = messages[messages.length - 1];
    const tools = ((request.tools ?? []) as Wire[]).map(tool => tool.function?.name);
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
    if (!tools.includes('Agent')) {
      const first = textOf(messages.find(message => message.role === 'user'));
      const latest = textOf(messages.findLast(message => message.role === 'user'));
      const toolResults = messages.filter(message => message.role === 'tool').length;
      if (first.endsWith('child edit') && latest === first) {
        if (toolResults === 0) return call('bash', { command: 'pwd; git rev-parse --abbrev-ref HEAD' });
        if (toolResults === 1) return call('write', { path: 'child.txt', content: 'from the child\n' });
        return say('edited in the worktree');
      }
      if (latest === 'child second') {
        const since = messages.slice(messages.findLastIndex(message => message.role === 'user'));
        if (!since.some(message => message.role === 'tool')) return call('write', { path: 'second.txt', content: 'second\n' });
        return say('second written');
      }
      if (first.endsWith('child look')) return say('looked, changed nothing');
      if (first.endsWith('child inputs')) return say(first.includes('<document path="a.txt">\na\n') ? 'saw a.txt' : 'no documents');
      return say('child done');
    }
    const prompt = textOf(messages.findLast(message => message.role === 'user'));
    if (last?.role === 'tool') {
      const result = textOf(last);
      return say(`tool said: ${result.slice(0, 300)}`);
    }
    if (prompt === 'sa4 isolate') return call('Agent', { description: 'edit in a worktree', prompt: 'child edit', isolation: 'worktree', run_in_background: false });
    if (prompt === 'sa4 resume') return call('Agent', { description: 'more', prompt: 'child second', resume: state.agent, run_in_background: false });
    if (prompt === 'sa4 clean') return call('Agent', { description: 'look', prompt: 'child look', isolation: 'worktree', subagent_type: 'explore', run_in_background: false });
    if (prompt === 'sa4 typed') return call('Agent', { description: 'typed', prompt: 'child edit', subagent_type: 'iso-writer', run_in_background: false });
    if (prompt === 'sa4 inputs') return call('Agent', { description: 'inputs', prompt: 'child inputs', input_files: ['a.txt'], run_in_background: false });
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
  test(`Pi ${version} (${bin}): Agent{isolation: "worktree"} edits only its worktree; resume continues there; input_files`, {
    skip: !real, timeout: 180_000,
  }, async t => {
    const { root, repo, head } = await workstation(t);
    const home = join(root, '.home');
    const agentDir = join(home, '.pi', 'agent');
    const cwd = join(repo, 'src');
    const stateDir = join(root, '.state');
    const requests: Wire[] = [];
    const script: { agent?: string } = {};
    const server = fixtureServer(requests, script);
    let rpc: Rpc | undefined;
    later(t, async () => {
      await rpc?.close();
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    await mkdir(join(agentDir, 'polyforge'), { recursive: true });
    await mkdir(stateDir);
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'fixture', defaultModel: 'station-fixture', defaultThinkingLevel: 'off', retry: { enabled: false },
    }));
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture-key',
      models: [{ id: 'station-fixture', input: ['text'] }],
    } } }));

    const sessionId = randomUUID();
    // The host's Pi gets the registered workspaces (adapters/pi.ts): worktrees go under the one holding the repository.
    const env = { PATH: process.env.PATH, HOME: home, XDG_CACHE_HOME: join(root, '.cache'), PI_TELEMETRY: '0', PF_STATION_WORKSPACES: JSON.stringify([root]),
      GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
    rpc = new Rpc(bin, [
      '--mode', 'rpc', '--session-dir', stateDir, '--session-id', sessionId,
      '--offline', '--no-approve', '--no-mcp', '--no-prompt-templates',
      '--tools', ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', ...subagentTools].join(','),
      '-e', agentExtension,
    ], cwd, env);
    await rpc.idle();

    // 1. An isolated agent: it runs in the worktree's copy of src/ on its branch, writes there; the parent is untouched.
    let from = await rpc.prompt('sa4 isolate');
    const [isolated] = rpc.toolEnds('Agent', from);
    assert.equal(isolated.isError, false, JSON.stringify(isolated.result));
    const details = isolated.result.details;
    script.agent = details.agentId;
    const worktree = details.worktree;
    assert.equal(worktree.state, 'kept');
    assert.equal(worktree.repo, repo);
    assert.equal(worktree.base, head);
    assert.match(worktree.branch, /^polyforge\/agent-[0-9a-f]{8}$/);
    assert.equal(worktree.path, join(root, '.polyforge-worktrees', `repo-${details.agentId.replace(/-/g, '').slice(0, 8)}`));
    assert.equal(worktree.cwd, join(worktree.path, 'src'));
    assert.equal(readFileSync(join(worktree.path, 'src', 'child.txt'), 'utf8'), 'from the child\n');
    assert.equal(existsSync(join(repo, 'src', 'child.txt')), false);
    assert.equal(gitIn(repo, 'status', '--porcelain'), '');
    assert.equal(gitIn(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.match(textOf(isolated.result), /^edited in the worktree/);
    assert.match(textOf(isolated.result), new RegExp(`Its git worktree was kept: ${worktree.path} \\(branch ${worktree.branch}`));
    assert.match(textOf(isolated.result), /untracked: src\/child\.txt/);
    // What the child saw: its cwd and branch (bash), and the note in front of its task.
    const childRequests = requests.filter(request => !((request.tools ?? []) as Wire[]).some(tool => tool.function?.name === 'Agent'));
    const bashResult = textOf((childRequests.find(request => (request.messages as Wire[]).some(message => message.role === 'tool'))!.messages as Wire[])
      .find(message => message.role === 'tool'));
    assert.equal(bashResult.trim(), `${worktree.cwd}\n${worktree.branch}`);
    const firstPrompt = textOf((childRequests[0].messages as Wire[]).find(message => message.role === 'user'));
    assert.match(firstPrompt, new RegExp(`^You work in an isolated git worktree of ${repo}: ${worktree.path}, on branch ${worktree.branch}`));

    // 2. Resumed, it continues in the same worktree.
    from = await rpc.prompt('sa4 resume');
    const [resumed] = rpc.toolEnds('Agent', from);
    assert.equal(resumed.isError, false, JSON.stringify(resumed.result));
    assert.equal(resumed.result.details.worktree.path, worktree.path);
    assert.equal(readFileSync(join(worktree.path, 'src', 'second.txt'), 'utf8'), 'second\n');
    assert.equal(existsSync(join(repo, 'src', 'second.txt')), false);
    assert.match(textOf(resumed.result), /Changes: 2 untracked files\./);

    // 3. An isolated agent that changes nothing leaves no worktree and no branch.
    from = await rpc.prompt('sa4 clean');
    const [clean] = rpc.toolEnds('Agent', from);
    assert.equal(clean.isError, false, JSON.stringify(clean.result));
    assert.equal(clean.result.details.worktree.state, 'removed');
    assert.equal(existsSync(clean.result.details.worktree.path), false);
    assert.deepEqual(gitIn(repo, 'branch', '--list', '--format=%(refname:short)', 'polyforge/*').split('\n'), [worktree.branch]);

    // 3b. A custom type whose file says `isolation: worktree` isolates without the argument (parsed by agent-files.ts).
    await mkdir(join(agentDir, 'polyforge', 'agents'), { recursive: true });
    await writeFile(join(agentDir, 'polyforge', 'agents', 'iso-writer.md'),
      '---\nname: iso-writer\ndescription: Writes in its own worktree\npi-tools: read, bash, write\nisolation: worktree\n---\nDo the task.\n');
    from = await rpc.prompt('sa4 typed');
    const [typed] = rpc.toolEnds('Agent', from);
    assert.equal(typed.isError, false, JSON.stringify(typed.result));
    assert.equal(typed.result.details.subagentType, 'iso-writer');
    assert.equal(typed.result.details.worktree.state, 'kept');
    assert.notEqual(typed.result.details.worktree.path, worktree.path);
    assert.equal(readFileSync(join(typed.result.details.worktree.cwd, 'child.txt'), 'utf8'), 'from the child\n');
    assert.equal(gitIn(repo, 'status', '--porcelain'), '');
    const branches = [worktree.branch, typed.result.details.worktree.branch].sort();

    // 4. input_files: a.txt (from the parent's cwd) is in front of the child's prompt.
    from = await rpc.prompt('sa4 inputs');
    const [inputs] = rpc.toolEnds('Agent', from);
    assert.equal(textOf(inputs.result), 'saw a.txt');

    // 5. Tracked changes in the parent checkout refuse isolation, nothing made.
    writeFileSync(join(repo, 'README.md'), 'dirty\n');
    from = await rpc.prompt('sa4 isolate');
    const [dirty] = rpc.toolEnds('Agent', from);
    assert.equal(dirty.isError, true);
    assert.match(textOf(dirty.result), /uncommitted changes to tracked files \(README\.md\)/);
    assert.deepEqual(gitIn(repo, 'branch', '--list', '--format=%(refname:short)', 'polyforge/*').split('\n').sort(), branches);
  });
}
