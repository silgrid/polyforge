// carries: packages/session/src/adapters/codex.ts, packages/session/src/service/turns.ts, packages/session/src/service/watch.ts, packages/session/src/parse/codex.ts, packages/session/src/codex-rpc.ts
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { handClock } from '../../../test/fixtures/claude-accounts.mts';
import { createCodexAdapter, sessions } from '../index.ts';
import type { StepAccess } from '../src/access/index.ts';
import type { TurnLimits } from '../src/service/watch.ts';

const T = { timeout: 30_000 };
const principal = { kind: 'butler' } as const;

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
  const codex = createCodexAdapter(() => binary, state, () => true);
  const ended: unknown[] = [];
  const stalled: unknown[] = [];
  const service = sessions({ state, workspace: root, adapters: { pi: codex, claude: codex, codex },
    limits: { stallWindowMs: -1, stepTimeoutMs: 0, ...limits },
    publish(_topic, kind, data) {
      if (kind === 'step.ended') ended.push(data.cause);
      if (kind === 'step.stalled') stalled.push(data.cause);
    } });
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
  return { own, state, service, ended, stalled, start, say, received, heard, replies, until };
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
  const [first, told, ...more] = await h.heard();
  assert.deepEqual([first, more], ['background 400', []]);
  assert.match(told!, /^Background task `long` failed\ncommand: make all · exit code 3 · duration \d+\.\ds\n\nbroken\n$/);
  assert.deepEqual(h.ended, ['ended_without_result']);
});

test('a step is told of a command that ended while the model said its last words, and ends after that', T, async t => {
  const h = await setup(t);
  const id = await h.start();
  await h.say(id, 'released');
  await h.until(() => h.ended.length > 0, 'end of the step');
  const [, told, ...more] = await h.heard();
  assert.match(told!, /^Background task `long` failed\n/);
  assert.deepEqual([more, h.ended], [[], ['ended_without_result']]);
});

test('a background command past the tool limit does not stall a step at work in a later turn; one it waits for reports stalled', T, async t => {
  const h = await setup(t, { toolWindowMs: 400, silenceWindowMs: 5000 });
  const id = await h.start();
  await h.say(id, 'background 20000');
  await h.say(id, 'think 900');
  assert.deepEqual(h.ended, []);
  assert.deepEqual(h.stalled, []);
  assert.equal(h.service.hosts.get(id)!.backgroundRunning, true);
  const running = h.say(id, 'foreground 20000');
  void running.catch(() => {});
  await h.until(() => h.stalled.length > 0 || h.ended.length > 0, 'tool_hung stall');
  assert.deepEqual(h.stalled, ['tool_hung']);
  assert.deepEqual(h.ended, []);
  assert.equal(h.service.hosts.has(id), true);
  await h.service.stop(principal, { id });
  await assert.rejects(running, /stopped/i);
});

test('a step out of its allowance waits until it comes back and goes on; one with nothing to wait for ends with the cause', T, async t => {
  const clock = handClock(t);
  const h = await setup(t);
  const id = await h.start();
  const turn = h.say(id, 'limited');
  await h.until(() => h.service.quotaUntil(id) !== undefined, 'wait for the allowance');
  assert.deepEqual(h.ended, []);
  clock.fire(h.service.quotaUntil(id)!);
  await turn;
  assert.deepEqual(await h.heard(), ['limited', '订阅额度恢复了，从停下的地方接着做；已经做完的不要重做。']);
  assert.deepEqual(h.ended, ['ended_without_result']);
  const spent = await h.start();
  await assert.rejects(h.say(spent, 'spent'), /402: You’ve hit your usage limit\.$/);
  assert.deepEqual(h.ended.slice(1), ['exit_model_class']);
});
