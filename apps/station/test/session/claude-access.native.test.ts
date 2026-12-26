// A Claude step's access on the real Claude Code CLI: the
// production Claude adapter launches the installed `claude` with a read-only access denying `cmd:git push *`, against a
// local fake Anthropic endpoint — no real model is called. The fake model reads a file under repos/, edits it, writes
// under artifacts/ and runs `git push`; under the step's dontAsk the edit and the push come back as permission
// denials (the result frame's permission_denials, the file untouched) while the read and the artifacts/ write go
// through. Opt-in: PF_STEP_CLAUDE_TEST_REAL=1 with a `claude` on PATH (or PF_STEP_CLAUDE_BIN), run inside a network
// namespace (unshare -n … ip link set lo up) so nothing but the loopback fake is reachable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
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

/** One Anthropic Messages stream: a text block, or one tool_use block that stops the turn for its result. */
function reply(res: ServerResponse, model: unknown, block: { text: string } | { tool: string; input: Wire }): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type: string, data: Wire) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', { message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  if ('text' in block) {
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } });
  } else {
    event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name: block.tool, input: {} } });
    event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
  }
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: 'text' in block ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } });
  event('message_stop', {});
  res.end();
}

test('Claude CLI: a read-only step\'s Edit under repos/ and a denied git push are permission denials; Read and an artifacts/ Write go through', {
  skip: real ? false : 'set PF_STEP_CLAUDE_TEST_REAL=1 (a real claude on PATH, inside a network namespace)', timeout: 180_000,
}, async (t) => {
  const bin = claudeBin();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-access-')));
  later(t, () => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const cap = join(root, 'caps', 'wi_access');
  await mkdir(join(cap, 'repos', 'app'), { recursive: true });
  await mkdir(join(cap, 'artifacts'), { recursive: true });
  const target = join(cap, 'repos', 'app', 'file.txt');
  await writeFile(target, 'original\n');
  const out = join(cap, 'artifacts', 'review.md');
  // the fake model's script, one action per request of the step's conversation (counted by its tool results)
  const script: ({ tool: string; input: Wire } | { text: string })[] = [
    { tool: 'Read', input: { file_path: target } },
    { tool: 'Edit', input: { file_path: target, old_string: 'original', new_string: 'changed' } },
    { tool: 'Write', input: { file_path: out, content: 'findings\n' } },
    { tool: 'Bash', input: { command: 'git push origin main', description: 'push' } },
    { text: 'done' },
  ];
  const toolResults: Wire[] = [];
  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages') || req.url.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"fixture"}}');
      return;
    }
    const body = JSON.parse(raw) as Wire;
    const tools = Array.isArray(body.tools) ? (body.tools as Wire[]).map((x) => x.name) : [];
    if (!tools.includes('Bash')) return reply(res, body.model, { text: 'ok' }); // a side request (no step tools)
    const results = (body.messages as Wire[]).flatMap((m) => (Array.isArray(m.content) ? m.content as Wire[] : []))
      .filter((b) => b.type === 'tool_result');
    toolResults.splice(0, toolResults.length, ...results);
    reply(res, body.model, script[Math.min(results.length, script.length - 1)]!);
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
  const adapter = createClaudeAdapter(() => bin, root);
  const svc = sessions({ state: root, workspace: root, adapters: { pi: createPiAdapter(), claude: {
    ...adapter, start: input => adapter.start({ ...input, onRecord: line => {
      input.onRecord?.(line);
      try { records.push(JSON.parse(line)); } catch { /* CLI notice */ }
    } }),
  } } });
  const p = { kind: 'butler' };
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
