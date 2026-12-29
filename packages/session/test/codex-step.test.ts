// carries: packages/session/src/service/turns.ts, packages/session/src/service/watch.ts, packages/session/src/parse/codex.ts, packages/session/src/codex-rpc.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { harnessFacts } from '@polyforge/contract';
import { sessions, type Adapter } from '../index.ts';
import { codexAnswer, codexApproval, codexDecision, presets, type CodexGuard, type StepAccess } from '../src/access/index.ts';
import { attachCodex, codexArgs, codexHandshake, type CodexItem } from '../src/codex-rpc.ts';
import { launchEnvironment } from '../src/driver.ts';
import { codexError, type CodexTurnError } from '../src/parse/index.ts';
import type { TurnLimits } from '../src/service/watch.ts';

const T = { timeout: 30_000 };
const principal = { kind: 'butler' } as const;
const uses = { interactive: true, step: true, butler: true, task: true };

/** What a step needs of the session adapter, and no more. */
function codexAdapter(binary: string): Adapter {
  return {
    protocol: 'codex',
    available: async () => true,
    async start(input) {
      const step = input.dispatch!.access;
      const guard: CodexGuard = { access: presets['allow-all'], step, unattended: true, cwd: input.cwd };
      const child = spawn(binary, codexArgs({ network: step?.network ?? 'off' }),
        { cwd: input.cwd, env: launchEnvironment('codex', input.dispatch!, process.env), stdio: 'pipe' });
      const open = new Map<string, CodexItem>();
      const background = new Set<string>();
      const task = (item: CodexItem, status: string) => input.onEvent({ type: 'background_task', taskId: item.id, kind: 'bash', status, label: item.command });
      const rpc = attachCodex(child, {
        onLine: line => input.onRecord?.(line),
        onRequest: async (method, params) => codexAnswer(method, codexDecision({ method, params }, open.get(String(params.itemId)), guard) === 'allow' ? 'allow' : 'deny'),
        onNotify(method, params) {
          const item = params.item as CodexItem;
          if (method === 'item/started') open.set(item.id, item);
          if (method === 'item/completed') {
            open.delete(item.id);
            if (background.delete(item.id)) {
              task(item, 'completed');
              void prompt(`ended ${item.exitCode}`);
            }
            if (item.type === 'agentMessage') input.onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: item.text }] } });
          }
          if (method === 'turn/completed') {
            for (const left of open.values()) if (!background.has(left.id)) { background.add(left.id); task(left, 'running'); }
            const { error } = params.turn as { error: CodexTurnError | null };
            if (error) input.onEvent({ type: 'prompt_error', errorMessage: codexError(error) });
            input.onEvent({ type: 'agent_settled' });
          }
        },
      });
      void rpc.exited.then(() => input.onExit());
      await codexHandshake(rpc);
      const { thread } = await rpc.call<{ thread: { id: string } }>('thread/start', { cwd: input.cwd, ...codexApproval(guard) });
      async function prompt(text: string) {
        input.onEvent({ type: 'agent_start' });
        input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        await rpc.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text, text_elements: [] }] });
      }
      return { prompt, async abort() {}, async close() { rpc.closeInput(); await rpc.exited; } };
    },
  };
}

async function setup(t: TestContext, limits: TurnLimits = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-codex-step-'));
  const home = process.env.HOME;
  process.env.HOME = join(root, 'home');
  const [cwd, state, binary, own] = [join(root, 'work'), join(root, 'state'), join(root, 'codex.mjs'), join(root, 'home', '.codex')];
  for (const dir of [cwd, state, own]) await mkdir(dir, { recursive: true });
  await writeFile(join(own, 'config.toml'), 'approvals_reviewer = "auto_review"\n[mcp_servers.mine]\ncommand = "mine"\n');
  await writeFile(join(own, 'AGENTS.md'), 'my own rules');
  await writeFile(join(own, 'auth.json'), '{"fixture":true}');
  await copyFile(new URL('./fixtures/codex-app-server.mjs', import.meta.url), binary);
  const adapter = codexAdapter(binary);
  const ended: unknown[] = [];
  const service = sessions({ state, workspace: root, adapters: { pi: adapter, claude: adapter, codex: adapter },
    facts: { ...harnessFacts, codex: { ...harnessFacts.codex, uses } }, limits: { stallWindowMs: -1, stepTimeoutMs: 0, ...limits },
    publish(_topic, kind, data) { if (kind === 'step.ended') ended.push(data.cause); } });
  t.after(async () => {
    for (const id of [...service.hosts.keys()]) await service.stop(principal, { id });
    if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const start = async (access?: StepAccess) => (await service.start(principal, { harness: 'codex', cwd, profile: { kind: 'step', env: {}, access } })).id;
  const say = (id: string, text: string) => service.turn(principal, { id, text, dispatch: 'wi/demo/fix', source: 'workflow-system' });
  const received = async () => (await readFile(`${binary}.jsonl`, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, any>);
  const heard = async () => (await received()).filter(({ method }) => method === 'turn/start').map(({ params }) => params.input[0].text as string);
  const replies = (id: string) => service.history(principal, { id, tail: 30 }).rows
    .flatMap(row => row.kind === 'message' && row.message.role === 'assistant' ? [row.message.text] : []);
  const until = async (done: () => boolean, what: string) => {
    for (const deadline = Date.now() + 10_000; !done(); await pause(5)) if (Date.now() > deadline) assert.fail(`no ${what}`);
  };
  return { own, state, service, ended, start, say, received, heard, replies, until };
}

test('a step runs in the host\'s own directory: nothing of the user\'s but the sign-in, which is a link', T, async t => {
  const h = await setup(t);
  const id = await h.start();
  await h.say(id, 'hello');
  assert.deepEqual(h.replies(id), ['heard hello']);
  const [{ codexHome, argv }] = await h.received();
  assert.equal(codexHome, join(h.state, 'codex-step'));
  assert.ok(argv.includes('web_search="disabled"'), 'a step without a network says so');
  assert.deepEqual((await readdir(codexHome)).sort(), ['auth.json', 'auth.lock', 'config.toml']);
  assert.equal(await readlink(join(codexHome, 'auth.json')), join(h.own, 'auth.json'));
  assert.equal(await readFile(join(codexHome, 'auth.json'), 'utf8'), '{"fixture":true}');
  assert.doesNotMatch(await readFile(join(codexHome, 'config.toml'), 'utf8'), /mine|auto_review/);
  assert.deepEqual(h.ended, ['ended_without_result']);
});

test('a step\'s denied command is refused without a card, and allowed where the step denies nothing', T, async t => {
  const h = await setup(t);
  const denied = await h.start({ deny: ['push'], files: 'read-only' });
  await h.say(denied, 'approvals');
  assert.match(h.replies(denied)[0]!, /^decline decline accept/);
  const open = await h.start({});
  await h.say(open, 'approvals');
  assert.match(h.replies(open)[0]!, /^accept accept accept/);
});

test('a step whose turn ends with a command in the background waits for it, and ends once after the turn that follows', T, async t => {
  const h = await setup(t);
  const id = await h.start();
  await h.say(id, 'background 400');
  assert.deepEqual(h.ended, []);
  assert.equal(h.service.hosts.get(id)!.backgroundRunning, true);
  await h.until(() => h.ended.length > 0, 'end of the step');
  assert.deepEqual(await h.heard(), ['background 400', 'ended 3']);
  assert.deepEqual(h.ended, ['ended_without_result']);
});

test('a background command past the tool limit does not end a step at work in a later turn; one it waits for does', T, async t => {
  const h = await setup(t, { toolWindowMs: 400, silenceWindowMs: 5000 });
  const id = await h.start();
  await h.say(id, 'background 20000');
  await h.say(id, 'think 900');
  assert.deepEqual(h.ended, []);
  assert.equal(h.service.hosts.get(id)!.backgroundRunning, true);
  await assert.rejects(h.say(id, 'foreground 20000'), /tool_hung|stuck|stopped/i);
  assert.deepEqual(h.ended, ['tool_hung']);
});

test('a step out of its allowance ends with the limit as its cause', T, async t => {
  const h = await setup(t);
  const id = await h.start();
  await assert.rejects(h.say(id, 'limited'), /429: You’ve hit your usage limit\.$/);
  assert.deepEqual(h.ended, ['rate_limited']);
});
