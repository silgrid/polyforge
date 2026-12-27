// What the tests with a real Pi share. They are opt-in: PF_STATION_PI_TEST_REAL=1; PF_PI_EXTENSIONS_TEST_BINS lists the
// executables to run (comma-separated; default PF_STATION_PI or `pi`). HOME is a fresh directory and the model is a local
// OpenAI-compatible server a test scripts: no account, no real key, no network.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { later } from '../../../../test/fixtures/teardown.ts';

export type Wire = Record<string, any>;

export const real = process.env.PF_STATION_PI_TEST_REAL === '1';
export const extensionsRoot = fileURLToPath(new URL('../../../../packages/session/src/pi-extensions/', import.meta.url));
export const subagentTools = ['Agent', 'steer_subagent', 'get_subagent_result'];
export const extensionTools = [...subagentTools, 'bg_run', 'bg_status', 'bg_output', 'bg_stop'];

export const versionOf = (bin: string) => execFileSync(bin, ['--version'], { encoding: 'utf8', env: { ...process.env, PI_OFFLINE: '1' } }).trim();
/** The Pis to run, each with its version for the test's name. */
export const pis = (process.env.PF_PI_EXTENSIONS_TEST_BINS || process.env.PF_STATION_PI || 'pi').split(',').map(bin => bin.trim()).filter(Boolean)
  .map(bin => {
    let version = 'unknown';
    if (real) try { version = versionOf(bin); } catch { /* reported by the test */ }
    return { bin, version };
  });

export function textOf(message: Wire | undefined): string {
  const content = message?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((part: Wire) => part?.text ?? '').join('') : '';
}
/** The tools a model request offers. */
export const toolsOf = (request: Wire): string[] => (request.tools ?? []).map((tool: Wire) => tool.function?.name);

export async function until<T>(find: () => T | undefined, what = 'a Pi event', ms = 20_000): Promise<T> {
  for (const deadline = Date.now() + ms; ; await delay(20)) {
    const found = find();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
  }
}

/** One model request's answer, streamed: `say` and `call` are whole ones, `chunk` and `done` build another. `n` counts requests from 0. */
export interface Reply {
  n: number;
  res: ServerResponse;
  send(fields: Wire): void;
  chunk(delta: Wire, finish?: string | null): void;
  done(): void;
  say(text: string): void;
  call(name: string, args: Wire): void;
}
type Answer = (request: Wire, reply: Reply) => unknown;

/**
 * A fresh HOME whose Pi account runs on the model `answer` plays, with a working and a state directory beside it (in
 * `root`, when given). `requests` keeps each model request's body; `start` launches Pi as the host does (adapters/pi.ts).
 */
export async function piHome(t: TestContext, answer: Answer, options: { root?: string; cwd?: string; models?: Wire[]; settings?: Wire } = {}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'station-pi-'));
  if (!options.root) later(t, () => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, 'home'), cwd = options.cwd ?? join(root, 'worktree'), stateDir = join(root, 'state');
  const agentDir = join(home, '.pi', 'agent'), data = join(agentDir, 'polyforge');
  for (const dir of [cwd, stateDir, data]) await mkdir(dir, { recursive: true });
  const requests: Wire[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return void res.writeHead(404).end();
    let body = '';
    for await (const chunk of req.setEncoding('utf8')) body += chunk;
    const request = JSON.parse(body) as Wire;
    const n = requests.push(request) - 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (fields: Wire) => void res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: request.model, ...fields })}\n\n`);
    const chunk = (delta: Wire, finish: string | null = null) => send({ choices: [{ index: 0, delta, finish_reason: finish }] });
    const done = () => void res.end('data: [DONE]\n\n');
    const whole = (delta: Wire, finish: string) => { chunk({ role: 'assistant', ...delta }); chunk({}, finish); done(); };
    await answer(request, { n, res, send, chunk, done, say: text => whole({ content: text }, 'stop'),
      call: (name, args) => whole({ tool_calls: [{ index: 0, id: `call_${n}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls') });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  later(t, async () => {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  });
  const provider = (models: Wire[]) => ({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, api: 'openai-completions', apiKey: 'fixture-key', models });
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'fixture', defaultModel: 'station-fixture', defaultThinkingLevel: 'off', retry: { enabled: false }, ...options.settings,
  }));
  const setProviders = (providers: Wire) => writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers }));
  await setProviders({ fixture: provider(options.models ?? [{ id: 'station-fixture', input: ['text'] }]) });
  const env = { HOME: home, XDG_CACHE_HOME: join(root, 'cache'), PI_TELEMETRY: '0' };
  const start = (bin: string, { background = false, env: more = {} as Record<string, string> } = {}) => {
    const rpc = new Rpc(bin, background, cwd, stateDir, { PATH: process.env.PATH, ...env, ...more });
    later(t, () => rpc.close());
    return rpc;
  };
  return { root, home, agentDir, data, cwd, stateDir, requests, provider, setProviders, env, start };
}

/** Sets `env` in this process for the test. */
export function processEnv(t: TestContext, env: Record<string, string>) {
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    later(t, () => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

/** Pi over its RPC mode with the sub-agent extension, and the background-command one with `background`. */
export class Rpc {
  readonly id = randomUUID();
  readonly events: Wire[] = [];
  readonly child: ChildProcessWithoutNullStreams;
  private stderr = '';
  private buffer = '';
  constructor(bin: string, background: boolean, cwd: string, stateDir: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(bin, ['--mode', 'rpc', '--session-dir', stateDir, '--session-id', this.id,
      '--offline', '--no-approve', '--no-mcp', '--no-prompt-templates',
      '--tools', ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', ...(background ? extensionTools : subagentTools)].join(','),
      ...(background ? ['-e', join(extensionsRoot, 'bg-tasks/index.ts')] : []), '-e', join(extensionsRoot, 'subagents/index.ts'),
    ], { cwd, env, stdio: 'pipe' });
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (this.buffer + chunk).split('\n');
      this.buffer = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) this.events.push(JSON.parse(line) as Wire);
    });
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => { this.stderr += chunk; });
  }
  async until<T>(find: (events: Wire[]) => T | undefined, what: string, ms = 30_000): Promise<T> {
    return until(() => {
      const found = find(this.events);
      if (found === undefined && this.child.exitCode !== null) throw new Error(`Pi exited (${this.child.exitCode}) while waiting for ${what}: ${this.stderr.slice(-2000)}`);
      return found;
    }, what, ms);
  }
  /** Sends one RPC command and waits for its response. */
  async request(command: Wire): Promise<Wire> {
    const id = randomUUID();
    const from = this.events.length;
    this.child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    return this.until(events => events.slice(from).find(event => event.type === 'response' && event.id === id), `response to ${command.type}`);
  }
  /**
   * Waits until the session is idle with nothing queued. Pi writes a response after every event it emitted
   * before it, so once get_state says idle, the settled run's last events (agent_settled among them) are
   * already in `events`: a step that starts after idle() never mistakes them for its own.
   */
  async idle(): Promise<void> {
    for (const deadline = Date.now() + 30_000; ; await delay(50)) {
      const state = await this.request({ type: 'get_state' });
      assert.equal(state.success, true, JSON.stringify(state));
      if (!state.data.isStreaming && !state.data.isCompacting && !state.data.pendingMessageCount) return;
      if (Date.now() > deadline) throw new Error(`Pi did not become idle: ${JSON.stringify(state.data)}`);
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
  /** What the two extensions announce on load. */
  handshakes(): Promise<Wire[]> {
    return this.until(events => {
      const found = events.filter(event => event.type === 'extension_ui_request' && event.method === 'notify')
        .map(event => { try { return JSON.parse(event.message) as Wire; } catch { return undefined; } })
        .filter((value): value is Wire => Boolean(value?.polyforgeExtension));
      return found.length === 2 ? found : undefined;
    }, 'handshakes');
  }
  entries(type: string, from = 0): Wire[] {
    return this.events.slice(from).filter(event => event.type === 'entry_appended' && event.entry?.customType === type).map(event => event.entry.data);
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
