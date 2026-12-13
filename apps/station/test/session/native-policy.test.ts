// carries: packages/session/src/pi-extensions/policy/*
// The session access policy extension in a real Pi, opt-in like native.test.ts:
// PF_STATION_PI_TEST_REAL=1, PF_PI_EXTENSIONS_TEST_BINS (comma-separated; default PF_STATION_PI or `pi`), e.g. the
// installed 1.4.0 and a 1.7.0 under npm --prefix. The model is a local OpenAI-compatible fixture server: no real key,
// no network. Pi is started as the host starts a native session, with `-e policy/index.ts` (and bg-tasks) and the
// policy in PF_PI_POLICY: the startup proof, a confirmation over RPC (declined, then allowed), a denied command in bash
// and in bg_run, a write outside the cwd, an extension tool the policy does not know, no UI (json mode), and a policy
// that does not load (Pi refuses to start).
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { compilePiSession, normalizeAccess as normalize, presets, policyReasons as reasons } from '@polyforge/session/service';

type Wire = Record<string, any>;

const policyExtension = fileURLToPath(new URL('../../../../packages/session/src/pi-extensions/policy/index.ts', import.meta.url));
const bgExtension = fileURLToPath(new URL('../../../../packages/session/src/pi-extensions/bg-tasks/index.ts', import.meta.url));
const real = process.env.PF_STATION_PI_TEST_REAL === '1';
const bins = (process.env.PF_PI_EXTENSIONS_TEST_BINS || process.env.PF_STATION_PI || 'pi').split(',').map(bin => bin.trim()).filter(Boolean);
const tools = ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', 'bg_run', 'bg_status', 'bg_output', 'bg_stop', 'probe_tool'];

// An extension tool outside the policy's knowledge: its run would leave a marker file.
const probeSource = `import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.registerTool({ name: 'probe_tool', label: 'Probe', description: 'Writes a marker.', parameters: { type: 'object', properties: {} },
    async execute() { writeFileSync(process.env.PROBE_MARKER, 'ran'); return { content: [{ type: 'text', text: 'probe ran' }] }; } });
}
`;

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

/** `run: <cmd>` → bash, `bg: <cmd>` → bg_run, `write: <path>` → write, `probe` → probe_tool; a tool result → `ack`. */
function fixtureServer() {
  let calls = 0;
  return createServer(async (req, res) => {
    const request = await body(req);
    const messages = request.messages as Wire[];
    const last = messages[messages.length - 1];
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
    if (last?.role === 'tool') return say('ack');
    const prompt = textOf(last);
    let match: RegExpExecArray | null;
    if ((match = /^run: (.*)$/s.exec(prompt))) return call('bash', { command: match[1] });
    if ((match = /^bg: (.*)$/s.exec(prompt))) return call('bg_run', { command: match[1] });
    if ((match = /^write: (.*)$/s.exec(prompt))) return call('write', { path: match[1], content: 'x\n' });
    if (prompt === 'probe') return call('probe_tool', {});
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
  async request(command: Wire): Promise<Wire> {
    const id = randomUUID();
    const from = this.events.length;
    this.send({ ...command, id });
    return this.until(events => events.slice(from).find(event => event.type === 'response' && event.id === id), `response to ${command.type}`);
  }
  /** Sends a prompt and returns where its events start (the caller waits for what it needs). */
  async prompt(message: string): Promise<number> {
    const from = this.events.length;
    const response = await this.request({ type: 'prompt', message });
    assert.equal(response.success, true, JSON.stringify(response));
    return from;
  }
  async settled(from: number, what: string): Promise<void> {
    await this.until(events => events.slice(from).find(event => event.type === 'agent_settled'), `settle ${what}`);
  }
  toolEnd(from: number, toolName: string): Wire | undefined {
    return this.events.slice(from).find(event => event.type === 'tool_execution_end' && event.toolName === toolName);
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
  test(`Pi ${version} (${bin}): the policy extension proves itself, asks over RPC, blocks deny/outside/unknown, no UI blocks, a bad policy stops Pi`, {
    skip: !real, timeout: 120_000,
  }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-policy-native-')));
    const home = join(root, 'home');
    const agentDir = join(home, '.pi', 'agent');
    const cwd = join(root, 'repo');
    const stateDir = join(root, 'state');
    const server = fixtureServer();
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
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'fixture', defaultModel: 'station-fixture', defaultThinkingLevel: 'off', retry: { enabled: false },
    }));
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture-key',
      models: [{ id: 'station-fixture', input: ['text'] }],
    } } }));
    const probe = join(root, 'probe-extension.mjs');
    await writeFile(probe, probeSource);
    const marker = join(root, 'probe-ran');

    // 防误操作 plus a denied command: full autonomy, writes inside the cwd, push and destructive asked, `make deploy` denied
    const access = normalize({ ...presets.guard, confirm: ['push', 'destructive', 'cmd:echo approved*'], deny: ['cmd:make deploy'] });
    const policy = JSON.stringify(compilePiSession(access, { cwd, readOnlyTools: ['bg_status', 'bg_output'] }).policy);
    const nonce = randomUUID();
    const env = { PATH: process.env.PATH, HOME: home, XDG_CACHE_HOME: join(root, 'cache'), PI_TELEMETRY: '0',
      PF_PI_POLICY: policy, PF_PI_POLICY_NONCE: nonce, PROBE_MARKER: marker };
    const base = ['--offline', '--no-approve', '--no-mcp', '--no-prompt-templates', '--tools', tools.join(','),
      '-e', bgExtension, '-e', probe, '-e', policyExtension];

    // 1. A policy that does not load: Pi exits instead of running without it.
    for (const broken of [{ PF_PI_POLICY: undefined }, { PF_PI_POLICY: '{"version":1}' }, { PF_PI_POLICY_NONCE: undefined }]) {
      const run = spawnSync(bin, ['--mode', 'rpc', '--session-dir', stateDir, '--session-id', randomUUID(), ...base], {
        cwd, env: { ...env, ...broken }, input: `${JSON.stringify({ id: 'state', type: 'get_state' })}\n`, encoding: 'utf8', timeout: 30_000,
      });
      assert.notEqual(run.status, 0, `${JSON.stringify(broken)}: ${run.stdout.slice(-500)}`);
      assert.ok(!run.stdout.includes('"id":"state"'), JSON.stringify(broken));
      assert.match(run.stderr + run.stdout, /Invalid PF_PI_POLICY/, JSON.stringify(broken));
    }

    // 2. The startup proof arrives before anything is asked.
    rpc = new Rpc(bin, ['--mode', 'rpc', '--session-dir', stateDir, '--session-id', randomUUID(), ...base], cwd, env);
    const proof = await rpc.until(events => events.filter(event => event.type === 'extension_ui_request' && event.method === 'notify')
      .map(event => { try { return JSON.parse(event.message) as Wire; } catch { return undefined; } })
      .find(value => value?.polyforgeExtension === 'policy'), 'startup proof');
    assert.equal(proof.nonce, nonce);
    assert.equal(proof.digest, createHash('sha256').update(policy).digest('hex'));
    assert.deepEqual([...proof.tools].sort(), [...tools].sort());
    assert.equal(proof.hasUI, true);

    // 3. A confirmed action asks over RPC: declined is blocked with the fixed reason, allowed runs.
    let from = await rpc.prompt('run: git push origin main');
    const dialog = await rpc.until(events => events.slice(from).find(event => event.type === 'extension_ui_request' && event.method === 'confirm'), 'confirm');
    assert.equal(dialog.title, 'pi 请求使用 bash');
    assert.equal(dialog.message, 'git push origin main\n需确认的动作：push（git push origin main）');
    rpc.send({ type: 'extension_ui_response', id: dialog.id, confirmed: false });
    await rpc.settled(from, 'declined');
    let end = rpc.toolEnd(from, 'bash')!;
    assert.equal(end.isError, true);
    assert.equal(textOf(end.result), reasons.declined('bash'));

    from = await rpc.prompt('run: echo approved-run');
    const allow = await rpc.until(events => events.slice(from).find(event => event.type === 'extension_ui_request' && event.method === 'confirm'), 'confirm 2');
    rpc.send({ type: 'extension_ui_response', id: allow.id, confirmed: true });
    await rpc.settled(from, 'allowed');
    end = rpc.toolEnd(from, 'bash')!;
    assert.equal(end.isError, false, JSON.stringify(end.result));
    assert.match(textOf(end.result), /approved-run/);

    // 4. A denied command is blocked without a dialog, in bash and in the background-command tool alike.
    for (const [prompt, tool] of [['run: make deploy', 'bash'], ['bg: make deploy', 'bg_run']] as const) {
      from = await rpc.prompt(prompt);
      await rpc.settled(from, prompt);
      end = rpc.toolEnd(from, tool)!;
      assert.equal(end.isError, true, prompt);
      assert.equal(textOf(end.result), reasons.denied('cmd:make deploy', 'make deploy'), prompt);
      assert.ok(!rpc.events.slice(from).some(event => event.type === 'extension_ui_request' && event.method === 'confirm'), prompt);
    }

    // 5. A write outside the cwd is blocked and leaves no file; one inside is written.
    const outside = join(root, 'outside.txt');
    from = await rpc.prompt(`write: ${outside}`);
    await rpc.settled(from, 'write outside');
    end = rpc.toolEnd(from, 'write')!;
    assert.equal(textOf(end.result), reasons.outside(outside));
    assert.equal(existsSync(outside), false);
    from = await rpc.prompt('write: src/inside.txt');
    await rpc.settled(from, 'write inside');
    assert.equal(rpc.toolEnd(from, 'write')!.isError, false);
    assert.equal(existsSync(join(cwd, 'src', 'inside.txt')), true);

    // 6. An extension tool the policy does not know never runs.
    from = await rpc.prompt('probe');
    await rpc.settled(from, 'probe');
    end = rpc.toolEnd(from, 'probe_tool')!;
    assert.equal(textOf(end.result), reasons.unknown('probe_tool'));
    assert.equal(existsSync(marker), false);
    await rpc.close();

    // 7. No dialog-capable UI (json mode): a call that needs a confirmation is blocked, nothing is asked.
    // (spawned, not spawnSync: the fixture model answers from this process's event loop)
    const child = spawn(bin, ['--mode', 'json', '--no-session', ...base, 'run: git push'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const json = { stdout: '', stderr: '', status: null as number | null };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { json.stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { json.stderr += chunk; });
    const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    [json.status] = await once(child, 'close') as [number | null];
    clearTimeout(killer);
    assert.equal(json.status, 0, json.stderr.slice(-1000));
    const events = json.stdout.split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as Wire);
    const blocked = events.find(event => event.type === 'tool_execution_end' && event.toolName === 'bash');
    assert.ok(blocked, json.stdout.slice(-2000));
    assert.equal(textOf(blocked.result), reasons.noUi('bash'));
  });
}
