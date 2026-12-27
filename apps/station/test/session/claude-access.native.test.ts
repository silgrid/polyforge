// A Claude step's access on the real Claude Code CLI: the
// production Claude adapter launches the installed `claude` with a read-only access denying `cmd:git push *`, against a
// local fake Anthropic endpoint — no real model is called. The fake model reads a file under repos/, edits it, writes
// under artifacts/ and runs `git push`; under the step's dontAsk the edit and the push come back as permission
// denials (the result frame's permission_denials, the file untouched) while the read and the artifacts/ write go
// through. A step's background sub-agents and commands outlive its reply, on the same fake model. Opt-in:
// PF_STEP_CLAUDE_TEST_REAL=1 with a `claude` on PATH (or PF_STEP_CLAUDE_BIN), run inside a network
// namespace (unshare -n … ip link set lo up) so nothing but the loopback fake is reachable.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { createClaudeAdapter, createPiAdapter, sessions } from '@polyforge/session/service';
import { later } from '../../../../test/fixtures/teardown.ts';

type Wire = Record<string, unknown>;

const real = process.env.PF_STEP_CLAUDE_TEST_REAL === '1';

function claudeBin(): string {
  if (process.env.PF_STEP_CLAUDE_BIN) return process.env.PF_STEP_CLAUDE_BIN;
  return execFileSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).trim();
}

async function readBody(req: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

type Block = { text: string } | { tool: string; input: Wire };

/** One Anthropic Messages stream: text blocks, or tool_use blocks that stop the turn for their results. */
function reply(res: ServerResponse, model: unknown, blocks: Block[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type: string, data: Wire) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', { message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  for (const [index, block] of blocks.entries()) {
    if ('text' in block) {
      event('content_block_start', { index, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } });
    } else {
      event('content_block_start', { index, content_block: { type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name: block.tool, input: {} } });
      event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    }
    event('content_block_stop', { index });
  }
  event('message_delta', { delta: { stop_reason: blocks.some((block) => 'tool' in block) ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  event('message_stop', {});
  res.end();
}

const toolsOf = (body: Wire) => (Array.isArray(body.tools) ? (body.tools as { name: string }[]).map((x) => x.name) : []);
const options = {
  skip: real ? false : 'set PF_STEP_CLAUDE_TEST_REAL=1 (a real claude on PATH, inside a network namespace)', timeout: 180_000,
};
const p = { kind: 'butler' } as const;
const blocksOf = (message: Wire | undefined) => (Array.isArray(message?.content) ? message.content as Wire[] : []);

/** A capsule and a step service whose real `claude` asks `answer` for every reply of the step and its sub-agents. */
async function station(t: TestContext, answer: (body: Wire & { messages: Wire[] }) => Block[] | Promise<Block[]>) {
  const bin = claudeBin();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-access-')));
  later(t, () => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const cap = join(root, 'caps', 'wi_access');
  await mkdir(join(cap, 'repos', 'app'), { recursive: true });
  await mkdir(join(cap, 'artifacts'), { recursive: true });
  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages') || req.url.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"fixture"}}');
      return;
    }
    const body = JSON.parse(raw) as Wire & { messages: Wire[] };
    // a side request (no step tools)
    reply(res, body.model, toolsOf(body).includes('Bash') ? await answer(body) : [{ text: 'ok' }]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  later(t, async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  // the step's credential is the operator's ~/.claude settings env block (zero injection): here the fake's address
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: 'sk-ant-fixture-not-a-key', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' },
  }));
  for (const [key, value] of Object.entries({ HOME: home, XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache'),
    XDG_DATA_HOME: join(root, 'data'), XDG_STATE_HOME: join(root, 'state') })) {
    const saved = process.env[key];
    process.env[key] = value;
    later(t, () => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }

  const records: Wire[] = [];
  const events: string[] = [];
  const adapter = createClaudeAdapter(() => bin, root);
  const svc = sessions({ state: root, workspace: root, publish: (_topic, kind) => { events.push(kind); }, adapters: { pi: createPiAdapter(), claude: {
    ...adapter, start: input => adapter.start({ ...input, onRecord: line => {
      input.onRecord?.(line);
      try { records.push(JSON.parse(line)); } catch { /* CLI notice */ }
    } }),
  } } });
  return { cap, svc, records, events };
}

test('Claude CLI: a read-only step\'s Edit under repos/ and a denied git push are permission denials; Read and an artifacts/ Write go through', options, async (t) => {
  // the fake model's script, one action per request of the step's conversation (counted by its tool results)
  const script: Block[] = [];
  const toolResults: Wire[] = [];
  const { cap, svc, records } = await station(t, (body) => {
    const results = body.messages.flatMap(blocksOf).filter((b) => b.type === 'tool_result');
    toolResults.splice(0, toolResults.length, ...results);
    return [script[Math.min(results.length, script.length - 1)]!];
  });
  const target = join(cap, 'repos', 'app', 'file.txt');
  await writeFile(target, 'original\n');
  const out = join(cap, 'artifacts', 'review.md');
  script.push(
    { tool: 'Read', input: { file_path: target } },
    { tool: 'Edit', input: { file_path: target, old_string: 'original', new_string: 'changed' } },
    { tool: 'Write', input: { file_path: out, content: 'findings\n' } },
    { tool: 'Bash', input: { command: 'git push origin main', description: 'push' } },
    { text: 'done' },
  );
  const session = await svc.start(p, { harness: 'claude', cwd: cap, profile: { kind: 'step', capsuleDir: cap,
    env: { PF_STEP: 'review', PF_WI_ID: 'wi_access' }, access: { files: 'read-only', deny: ['cmd:git push *'] } } });
  later(t, () => svc.stop(p, session));
  await svc.turn(p, { id: session.id, text: 'review the change' });
  assert.ok(records.some(r => r.type === 'result'), 'the step must have received its result before settlement');
  const result = records.find((r) => r.type === 'result')!;
  const init = records.find((r) => r.type === 'system' && r.subtype === 'init');
  t.diagnostic(`claude ${String(init?.claude_code_version ?? '?')}, permissionMode ${String(init?.permissionMode)}`);
  assert.equal(init?.permissionMode, 'dontAsk');
  const denials = (result.permission_denials ?? []) as Wire[];
  t.diagnostic(`permission_denials: ${JSON.stringify(denials.map((d) => d.tool_name))}`);
  assert.deepEqual(denials.map((d) => d.tool_name).sort(), ['Bash', 'Edit'], JSON.stringify(result));
  assert.equal((denials.find((d) => d.tool_name === 'Bash')?.tool_input as Wire | undefined)?.command, 'git push origin main');
  assert.equal(await readFile(target, 'utf8'), 'original\n', 'the repos/ file is untouched');
  assert.equal(await readFile(out, 'utf8'), 'findings\n', 'artifacts/ stays writable');
  // the model saw each refusal as an error result (so the prompt's access line keeps it from retrying)
  assert.equal(toolResults.filter((r) => r.is_error === true).length, 2, JSON.stringify(toolResults));
});

type Ask = { body: Wire; results: number; notified: boolean; background: number; ends: number };
const agent = (name: string): Block => ({ tool: 'Agent', input: { description: name, prompt: `UNIT ${name}.`, subagent_type: 'general-purpose', run_in_background: true } });
const command = (line: string): Block => ({ tool: 'Bash', input: { command: line, description: 'check', run_in_background: true } });

/** A build step after its first reply: `step` answers its own conversation, `unit` each of its sub-agents'. */
async function buildStep(t: TestContext, step: (ask: Ask) => Block[], unit: (ask: Ask, name: string) => Promise<Block[]> = async () => []) {
  let id = '';
  const { cap, svc, events } = await station(t, (body) => {
    const last = body.messages.at(-1);
    const ask = { body, results: blocksOf(last).filter((b) => b.type === 'tool_result').length,
      notified: JSON.stringify(last).includes('<task-notification>'), background: background(), ends: ends() };
    const name = /UNIT (\w+)\./.exec(JSON.stringify(body.messages[0]))?.[1];
    return name ? unit(ask, name) : step(ask);
  });
  const background = () => svc.hosts.get(id)?.status().background ?? 0;
  const ends = () => events.filter((kind) => kind === 'step.ended').length;
  const session = await svc.start(p, { harness: 'claude', cwd: cap, profile: { kind: 'step', capsuleDir: cap,
    env: { PF_STEP: 'build', PF_WI_ID: 'wi_access' } } });
  id = session.id;
  later(t, () => svc.stop(p, session));
  await svc.turn(p, { id, text: 'build the change', source: 'workflow-system' });
  return { svc, session, background, ends };
}

async function until(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 20_000; !await done(); await pause(50)) assert.ok(Date.now() < deadline, `timed out: ${what}`);
}

test('a step is woken by each background sub-agent and ends after the last', options, async (t) => {
  const woken: number[][] = [];
  const tools = new Map<string, string[]>();
  const { background, ends } = await buildStep(t, (ask) => {
    if (ask.notified) woken.push([ask.background, ask.ends]);
    return ask.notified || ask.results ? [{ text: 'noted' }] : [agent('fast'), agent('slow')];
  }, async ({ body }, name) => {
    tools.set(name, toolsOf(body));
    await pause(name === 'fast' ? 1000 : 3000);
    return [{ text: `${name} is done` }];
  });
  assert.equal(background(), 2);
  assert.equal(ends(), 0);
  await until('the step ended', () => ends() > 0);
  assert.deepEqual(woken, [[1, 0], [0, 0]]);
  assert.deepEqual([...tools.keys()].sort(), ['fast', 'slow']);
  for (const names of tools.values()) assert.equal(names.includes('Agent'), false);
  await pause(2500); // past another wake grace
  assert.equal(ends(), 1);
});

test('a step waits for a sub-agent\'s own background command', options, async (t) => {
  const order: string[] = [];
  const { background, ends } = await buildStep(t, (ask) => {
    if (ask.notified) order.push(`step, ${ask.background} running`);
    return ask.notified || ask.results ? [{ text: 'noted' }] : [agent('unit')];
  }, async (ask) => {
    if (ask.notified) order.push(`unit, step ended ${ask.ends} times`);
    return ask.notified || ask.results ? [{ text: ask.notified ? 'the check passed' : 'the check runs' }] : [command('sleep 4; echo ok')];
  });
  assert.equal(background(), 1);
  await until('the step ended', () => ends() > 0);
  assert.deepEqual(order, ['step, 1 running', 'unit, step ended 0 times', 'step, 0 running']);
  await pause(2500);
  assert.equal(ends(), 1);
});

test('a step\'s background command shows its output', options, async (t) => {
  const { svc, session, background, ends } = await buildStep(t, (ask) => (ask.notified || ask.results ? [{ text: 'noted' }] : [command('echo begun; sleep 4')]));
  assert.equal(background(), 1);
  const task = svc.hosts.get(session.id)!.backgroundTasks()[0]!.taskId;
  let output: unknown;
  await until('its output', async () => {
    output = await svc.background(p, { session, task, part: 'output', method: 'GET', verify() {} });
    return (output as { text: string }).text !== '';
  });
  assert.deepEqual(output, { text: 'begun\n', startByte: 0, endByte: 6, totalBytes: 6 });
  assert.equal(background(), 1);
  await until('the step ended', () => ends() > 0);
});
