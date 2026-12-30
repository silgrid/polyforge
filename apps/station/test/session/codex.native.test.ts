// carries: packages/session/src/codex-account.ts packages/session/src/task/codex.ts packages/session/src/parse/codex.ts packages/session/src/adapters/codex.ts packages/session/src/adapters/codex-threads.ts packages/session/src/codex-rpc.ts packages/session/src/access/codex.ts packages/session/src/fork.ts
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { AccountAction, HarnessAccounts, HarnessPicks, SignInAction, SignInStatus } from '@polyforge/contract';
import { accountProviders, allowAll, createCodexAdapter, createHarnessAccounts, forkSession, presets, rewindSession, sessions, SessionStore, type Access } from '@polyforge/session/host';
import { later } from '../../../../test/fixtures/teardown.ts';
import { fakeCodexApi, said, usersOf, type Request } from './fake-codex-api.ts';

const T = { skip: process.env.PF_STATION_CODEX_TEST_REAL !== '1', timeout: 180_000 };
type Row = Record<string, any>;
const rules = 'Session rules from the Polyforge host:';
const personal = 'PERSONAL-RULES of the user';
const count = (request: Request, words: string) => JSON.stringify(request).split(words).length - 1;
const run = (cmd: string, wait = 10_000) => `JS:text(await tools.exec_command(${JSON.stringify({ cmd, yield_time_ms: wait })}))`;
const add = (path: string) => `JS:text(await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Add File: ${path}\n+hello\n*** End Patch\n`)}))`;
const echo = 'JS:text(await tools.mcp__probe__echo({s:"hi"}))';
const mcpServer = `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const result = { initialize: () => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' } }),
    'tools/list': () => ({ tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: { s: { type: 'string' } } } }] }),
    'tools/call': () => ({ content: [{ type: 'text', text: 'mcp:' + params.arguments.s }] }) }[method];
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id, ...(result ? { result: result() } : { error: { code: -32601, message: 'unknown' } }) }));
});`;

async function setup(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'station-codex-')));
  later(t, () => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = join(root, 'work'), home = join(root, 'home'), binary = process.env.PF_STATION_CODEX!;
  const { config, requests } = await fakeCodexApi(t);
  for (const dir of [cwd, join(root, 'state'), join(home, '.codex'), join(home, '.agents')]) await mkdir(dir, { recursive: true });
  await writeFile(join(home, 'mcp.cjs'), mcpServer);
  await writeFile(join(home, '.codex', 'config.toml'), `approvals_reviewer = "auto_review"\n${config.join('\n')}
[mcp_servers.probe]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(join(home, 'mcp.cjs'))}]\n`);
  await writeFile(join(home, '.codex', 'AGENTS.md'), personal);
  const skills = join(import.meta.dirname, '../../../../skills');
  await symlink(skills, join(home, '.agents', 'skills'));
  const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = home;
  delete process.env.CODEX_HOME;
  later(t, () => {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  const adapter = createCodexAdapter(() => binary, join(root, 'state'), () => true);
  const store = new SessionStore(join(root, 'state'));
  const session = store.create('codex', cwd);
  let rows = 0;

  async function open(access: Access = allowAll, { id = session.id, resumeAt, agentPrompt, requested }: { id?: string; resumeAt?: string; agentPrompt?: string; requested?: HarnessPicks } = {}) {
    const events: Row[] = [];
    let answer: Row | undefined = { confirmed: true };
    const stateDir = store.runtimeDir(id);
    await mkdir(stateDir, { recursive: true });
    const exit = Promise.withResolvers<Error | undefined>();
    const runtime = await adapter.start({ id, cwd, stateDir, access, resumeAt, agentPrompt, requested, onExit: exit.resolve, onEvent: event => {
      events.push(event);
      if (event.type === 'extension_ui_request' && answer) void runtime.answer!(event.id as string, answer);
    } });
    later(t, () => runtime.close());
    const until = async (match: (event: Row) => unknown, from = 0): Promise<Row> => {
      for (const deadline = Date.now() + 40_000; ; await pause(20)) {
        const found = events.slice(from).find(match);
        if (found) return found;
        if (Date.now() > deadline) assert.fail(`not seen in ${JSON.stringify(events.slice(from)).slice(0, 4000)}`);
      }
    };
    const say = async (prompt: string, reply: Row = { confirmed: true }) => {
      answer = reply;
      const from = events.length;
      await runtime.prompt(prompt);
      await until(event => event.type === 'agent_settled', from);
      store.append(id, { role: 'user', content: [{ type: 'text', text: prompt }] }, `row-${++rows}`);
      const turn = events.slice(from);
      assert.deepEqual(turn.filter(event => event.type === 'prompt_error'), []);
      return { events: turn, asked: turn.filter(event => event.type === 'extension_ui_request'),
        ends: turn.filter(event => event.type === 'tool_execution_end').map(event => [event.toolName, event.isError]) };
    };
    return { runtime, events, until, say, exit: exit.promise };
  }
  return { root, cwd, home, binary, config, skills, adapter, store, session, open, requests };
}

test("Codex: an agent's prompt reaches the model once, after the rules, on every turn and after a restart", T, async t => {
  const h = await setup(t), agentPrompt = '你负责审查代码，只看不改。\n\n标记：苹果-7';
  let s = await h.open(presets.look, { agentPrompt });
  await s.say('一');
  await s.say('二');
  await s.runtime.close();
  s = await h.open(presets.look, { agentPrompt });
  await s.say('三');
  const turns = h.requests.filter(request => usersOf(request).some(text => /^[一二三]$/.test(text)));
  assert.equal(turns.length, 3);
  for (const request of turns) {
    assert.equal(count(request, '标记：苹果-7'), 1);
    const sent = JSON.stringify(request);
    assert.ok(sent.indexOf(rules) >= 0 && sent.indexOf(rules) < sent.indexOf('标记：苹果-7'));
  }
  assert.deepEqual((await s.say(add('new.txt'))).ends.map(([, failed]) => failed), [true]);
});

test('Codex: tells where it keeps the record of a thread when it starts, goes on, forks and goes back, and the record grows', T, async t => {
  const h = await setup(t);
  const kept = async (id = h.session.id) => JSON.parse(await readFile(join(h.store.runtimeDir(id), 'codex-session.json'), 'utf8')) as { threadId: string; path: string };
  const seen = async (id?: string) => {
    const { threadId, path } = await kept(id);
    assert.ok(path.startsWith(join(h.home, '.codex', 'sessions')) && path.endsWith(`${threadId}.jsonl`), path);
    return { threadId, path, size: (await lstat(path)).size };
  };
  let s = await h.open();
  await s.say('一');
  const first = await seen();
  assert.ok(first.size > 0);
  await s.runtime.close();
  await writeFile(join(h.store.runtimeDir(h.session.id), 'codex-session.json'), JSON.stringify({ version: 1, threadId: first.threadId }));
  s = await h.open();
  await s.say('二');
  await s.say('/compact');
  await s.say('三');
  await s.runtime.close();
  const later = await seen();
  assert.equal(later.path, first.path);
  assert.ok(later.size > first.size);
  const branch = await forkSession(h.store, h.session, 'row-2', () => {}, h.binary);
  const forked = await seen(branch.id);
  assert.notEqual(forked.path, first.path);
  assert.ok(forked.size > 0, 'before its first message');
  const { resumeAt } = await rewindSession(h.store, h.session, 'row-2', '重来', h.binary);
  s = await h.open(allowAll, { resumeAt });
  await s.say('重来');
  assert.equal((await seen()).path, first.path);
});

const reaches = async (requests: Request[], match: (request: Request) => boolean) => {
  for (const deadline = Date.now() + 40_000; !requests.some(match); await pause(20)) if (Date.now() > deadline) assert.fail(`not among ${requests.length} requests`);
};

test('Codex: persistent sleeps, wakes and stops', T, async t => {
  const h = await setup(t);
  const s = await h.open(allowAll, { requested: { model: { id: 'gpt-6.3-astra' }, effort: 'persistent' } });
  const said = (text: string) => s.until(event => event.type === 'message_end' && event.message.role === 'assistant' && JSON.stringify(event.message.content).includes(`收到 ${text}`));
  await s.runtime.prompt('PERSIST 一');
  await said('PERSIST 一');
  assert.deepEqual([h.requests[0]!.model, h.requests[0]!.reasoning?.effort], ['gpt-6.3-astra', 'disabled']);
  await reaches(h.requests, () => h.requests.length === 2);
  await pause(1000);
  assert.equal(s.events.some(event => event.type === 'agent_settled'), false);
  await s.runtime.deliver!('PERSIST 二', 'steer', []);
  await said('PERSIST 二');
  await reaches(h.requests, () => h.requests.length === 4);
  await pause(1000);
  const at = Date.now();
  await s.runtime.abort();
  assert.equal((await s.until(event => event.type === 'agent_settled')).aborted, true);
  assert.ok(Date.now() - at < 5000);
  await pause(1000);
  assert.equal(h.requests.length, 4);
});

test('Codex: a stop reaches the third layer of sub-agents', T, async t => {
  const h = await setup(t);
  const s = await h.open(allowAll, { requested: { model: { id: 'gpt-6.3-astra' }, effort: 'ultra' } });
  await s.runtime.prompt('LAYERS');
  // Two calls of each layer: the first two now sleep an hour, the third has just begun to sleep a second.
  await reaches(h.requests, () => h.requests.length === 6);
  assert.ok(h.requests.at(-1)!.input.some(item => item.type === 'agent_message' && JSON.stringify(item).includes('LAYER 3')));
  assert.deepEqual([h.requests[0]!.model, h.requests[0]!.reasoning?.effort], ['gpt-6.3-astra', 'xhigh']);
  await s.runtime.abort();
  assert.equal((await s.until(event => event.type === 'agent_settled')).aborted, true);
  await pause(10_000);
  assert.equal(h.requests.length, 6);
  assert.equal(s.runtime.permissionsBusy!(), false);
});

test('Codex: the largest context reaches Codex, for a session begun before it too', T, async t => {
  const h = await setup(t), defaults = join(h.root, 'state', 'session-defaults.json'), config = join(h.home, '.codex', 'config.toml');
  const limit = async (id: string, ...models: string[]) => {
    const s = await h.open(allowAll, { id });
    const seen: number[] = [];
    for (const model of ['', ...models]) {
      if (model) await s.runtime.configure!({ model: { id: model } });
      seen.push((await s.say('一')).events.findLast(event => event.type === 'context_usage')!.contextWindow);
    }
    await s.runtime.close();
    return seen;
  };
  const largest = () => writeFile(defaults, JSON.stringify({ codex: { context: 'max' } })), follow = () => writeFile(defaults, '{}');
  const { id } = h.session;
  assert.deepEqual(await limit(id), [475_000]);
  await largest();
  assert.deepEqual(await limit(id, 'gpt-6.3-astra'), [828_400, 828_400]);
  await follow();
  assert.deepEqual(await limit(h.store.create('codex', h.cwd).id), [475_000]);
  assert.deepEqual(await limit(id, 'gpt-6.1-sol'), [258_400, 475_000]);

  const own = `model_context_window = 400000\n${await readFile(config, 'utf8')}`;
  await writeFile(config, own);
  const other = h.store.create('codex', h.cwd).id;
  assert.deepEqual(await limit(other), [380_000]);
  await largest();
  assert.deepEqual(await limit(other), [828_400]);
  assert.equal(await readFile(config, 'utf8'), own);
});

const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

test('Codex: a session goes on after a kill, from its first message and in a fork, with the rules in it once, after a compaction too', T, async t => {
  const h = await setup(t);
  const { catalog } = h.adapter;
  assert.ok((await catalog!(h.cwd))!.models.some(({ efforts }) => efforts!.length));
  let s = await h.open();
  await s.say('一');
  const [first] = h.requests;
  assert.equal(count(first!, rules), 1);
  for (const name of await readdir(h.skills)) {
    const about = /^description: *(.*)$/m.exec(await readFile(join(h.skills, name, 'SKILL.md'), 'utf8'))![1]!.replace(/^["'>|-]+/, '');
    const shown = first!.input.map(said).join('\n');
    assert.ok(shown.includes(`${name}: ${about.slice(0, 60)}`), `the model is told of ${name}`);
  }
  await s.say('二');
  const shown = (await s.say(run('ps -o pgid= -p $PPID'))).events.find(event => event.type === 'tool_execution_end')!.result.content[0].text;
  process.kill(-Number(shown), 'SIGKILL');
  assert.match(String(await s.exit), /Codex exited \(SIGKILL\)/);

  s = await h.open();
  await s.say('三');
  assert.deepEqual(usersOf(h.requests.at(-1)!).filter(text => /^[一二三]$/.test(text)), ['一', '二', '三']);
  await s.say('/compact');
  await s.say('四');
  assert.equal(count(h.requests.at(-1)!, rules), 1, 'after a compaction');
  await s.runtime.close();
  assert.equal(await s.exit, undefined);

  const branch = await forkSession(h.store, h.session, 'row-2', () => {}, h.binary);
  const forked = await h.open(allowAll, { id: branch.id });
  await forked.say('分叉');
  assert.deepEqual(usersOf(h.requests.at(-1)!).filter(text => /^[一二三四分叉]+$/.test(text)), ['一', '分叉']);
  assert.equal(count(h.requests.at(-1)!, rules), 1, 'in a fork');
  await forked.runtime.close();

  const { resumeAt } = await rewindSession(h.store, h.session, 'row-1', '重来', h.binary);
  s = await h.open(allowAll, { resumeAt });
  await s.say('重来');
  assert.deepEqual(usersOf(h.requests.at(-1)!).filter(text => /^[一二三四重来]+$/.test(text)), ['重来']);
  assert.equal(count(h.requests.at(-1)!, rules), 1, 'after going on from the first message');
});

test('Codex: each permission asks the host as it says, though the user\'s own config approves by itself; a change of permission forgets what was allowed', T, async t => {
  const h = await setup(t);
  const outside = join(h.home, 'outside.txt');
  const push = run('git push nowhere');

  let s = await h.open();
  const own = [await s.say(push), await s.say(run('touch free')), await s.say(add(outside)), await s.say(echo)];
  assert.deepEqual(own.map(({ asked, ends }) => [asked.length, ends[0]![0]]), [[0, 'Bash'], [0, 'Bash'], [0, 'Write'], [0, 'mcp__probe__echo']]);
  assert.equal(own[3]!.ends[0]![1], false, 'let through by the host, not judged by Codex');
  await s.runtime.close();

  s = await h.open(presets.ask);
  const refused = await s.say(run('touch asked'), { confirmed: false });
  assert.deepEqual(refused.asked.map(({ title, message }) => [title, message]), [['Codex 请求运行命令', 'touch asked']]);
  assert.deepEqual(refused.ends, [['Bash', true]]);
  const file = await s.say(add('new.txt'));
  assert.deepEqual([file.asked.map(({ title }) => title), file.ends], [['Codex 请求改文件'], [['Write', false]]]);
  assert.match(file.asked[0]!.message, /new\.txt\n@@\n\+hello$/);
  const tool = await s.say(echo);
  assert.deepEqual([tool.asked.map(({ title, message, always }) => [title, message, always]), tool.ends],
    [[['Codex 请求使用 MCP 工具', 'probe · echo\n{"s":"hi"}', undefined]], [['mcp__probe__echo', false]]]);
  await writeFile(join(h.cwd, 'x'), '#!/bin/sh\ntouch by-rg\n', { mode: 0o700 });
  for (const hidden of ['cat x | sort -uo by-sort', 'rg --pre ./x foo .']) {
    assert.deepEqual((await s.say(run(hidden), { confirmed: false })).asked.map(({ message }) => message), [hidden]);
  }
  await rm(join(h.cwd, 'x'));
  assert.equal((await s.say(run('touch always'), { confirmed: true, always: true })).asked.length, 1);
  assert.equal((await s.say(run('touch always'))).asked.length, 0);
  assert.deepEqual((await readdir(h.cwd)).sort(), ['always', 'free', 'new.txt']);
  await s.runtime.close();

  s = await h.open(presets.guard);
  assert.deepEqual((await s.say(run('touch guarded'))).asked, []);
  assert.equal((await s.say(push, { confirmed: true, always: true })).asked.length, 1);
  assert.equal((await s.say(push)).asked.length, 0);
  const denied = await s.say(add(join(h.home, 'no.txt')));
  assert.deepEqual([denied.asked, denied.ends], [[], [['Write', true]]]);
  await s.runtime.close();

  s = await h.open(presets.ask);
  assert.equal((await s.say(run('touch always'))).asked.length, 1, 'allowed for the session, before the change');
  assert.deepEqual((await readdir(h.home)).filter(name => name.endsWith('.txt')), ['outside.txt']);
});

test('Codex: a background command is stopped without a word; one that ends tells the model its exit code and output; closing leaves no process', T, async t => {
  const h = await setup(t);
  const s = await h.open();
  const task = async (cmd: string) => {
    const { events } = await s.say(run(cmd, 1500));
    const { taskId } = events.find(event => event.type === 'background_task' && event.status === 'running')!;
    const ended = () => s.until(event => event.type === 'background_task' && event.taskId === taskId && event.status !== 'running');
    return { taskId: taskId as string, ended, pid: Number(await readFile(join(h.cwd, 'pid'), 'utf8')) };
  };
  const stopped = await task('echo $$ > pid; echo waiting; sleep 300');
  assert.match((await s.runtime.taskOutput!(stopped.taskId)).output, /^(waiting\n)?$/);
  const requests = h.requests.length;
  await s.runtime.stopTask!(stopped.taskId);
  assert.equal((await stopped.ended()).status, 'stopped');
  await pause(500);
  assert.deepEqual([h.requests.length, gone(stopped.pid)], [requests, true]);

  const from = s.events.length;
  const failed = await task('echo $$ > pid; echo one; sleep 4; echo LAST-LINE; exit 3');
  assert.equal((await failed.ended()).status, 'failed');
  await s.until(event => event.type === 'agent_settled', s.events.findIndex((event, at) => at > from && event.type === 'background_task' && event.status === 'failed'));
  const told = usersOf(h.requests.at(-1)!).at(-1)!;
  assert.match(told, new RegExp(`^Background task \`${failed.taskId}\` failed\ncommand: .* · exit code 3 · duration \\d+\\.\\ds\n\none\nLAST-LINE\n$`));

  const left = await task('echo $$ > pid; sleep 300');
  assert.equal(gone(left.pid), false);
  await s.runtime.close();
  assert.equal(await s.exit, undefined);
  await pause(500);
  assert.equal(gone(left.pid), true);
});

test('Codex: a stop ends the commands run side by side; a command that ends while the model says its last words is told to it', T, async t => {
  const h = await setup(t);
  const s = await h.open();
  const sleep = (seconds: number) => `tools.exec_command(${JSON.stringify({ cmd: `echo $$ > pid-${seconds}; sleep ${seconds}`, yield_time_ms: 30_000 })})`;
  await s.runtime.prompt(`JS:await Promise.all([${sleep(25)}, ${sleep(26)}])`);
  await s.until(() => s.events.filter(event => event.type === 'tool_execution_start').length === 2);
  const pids = async () => Promise.all([25, 26].map(async seconds => Number(await readFile(join(h.cwd, `pid-${seconds}`), 'utf8').catch(() => 0))));
  while ((await pids()).some(pid => !pid)) await pause(50);
  await s.runtime.abort();
  await s.until(event => event.type === 'agent_settled');
  assert.deepEqual(s.events.filter(event => event.type === 'background_task'), []);
  for (const deadline = Date.now() + 5000; (await pids()).some(pid => !gone(pid));) {
    assert.ok(Date.now() < deadline, 'both are gone');
    await pause(50);
  }
  const from = s.events.length, asked = h.requests.length;
  await s.say(`JS:// slow\n${run('sleep 3; echo LAST-LINE; exit 7', 1000).slice(3)}`);
  await s.until(event => event.type === 'agent_settled', s.events.findIndex((event, at) => at > from && event.type === 'background_task' && event.status === 'failed'));
  assert.equal(h.requests.length, asked + 3);
  assert.match(usersOf(h.requests.at(-1)!).at(-1)!, /^Background task `.*` failed\ncommand: .* · exit code 7 · duration [\d.]+s\n\nLAST-LINE\n$/);
});

test('Codex: a sub-agent that outlives the turn runs in the background, and its answer is told to the model in a turn of the host', T, async t => {
  const h = await setup(t), s = await h.open();
  const tasks = (events: Row[]) => events.filter(event => event.type === 'background_task').map(event => `${event.kind} ${event.status}`);
  const { events } = await s.say('AGENT');
  assert.deepEqual([...new Set(tasks(events))], ['agent running']);
  const from = s.events.length;
  await s.until(event => event.type === 'agent_settled', from);
  assert.equal(tasks(s.events.slice(from)).at(-1), 'agent completed');
  assert.match(usersOf(h.requests.at(-1)!).at(-1)!, /^Background agent `[^`]+` completed: probe\nduration [\d.]+s\n\n子代理的结论$/);
  await pause(1000);
  assert.equal(s.events.filter(event => event.type === 'agent_settled').length, 2, 'Codex adds no turn of its own');
});

test('Codex: a stop ends the sub-agent that still runs, and no turn follows', T, async t => {
  const h = await setup(t), s = await h.open();
  const settled = () => s.events.filter(event => event.type === 'agent_settled').length;
  await s.runtime.prompt('AGENT wait');
  await s.until(event => event.type === 'background_task' && event.status === 'running');
  await pause(700);
  assert.equal(settled(), 0);
  await s.runtime.abort();
  await s.until(event => event.type === 'background_task' && event.status === 'stopped');
  const asked = h.requests.length;
  await pause(3000);
  assert.deepEqual([settled(), h.requests.length], [1, asked]);
});

test('Codex: a step is told of no skill and none of the user\'s own rules; a task runs its turn and commands, and is refused a file change', T, async t => {
  const h = await setup(t);
  const s = await h.open();
  await s.say('会话');
  assert.equal(count(h.requests[0]!, personal), 1, 'a session has them');
  await s.runtime.close();

  // The host writes the step directory's config itself, so the fake model comes in as arguments.
  const binary = join(h.root, 'codex'), principal = { kind: 'user' } as const;
  await writeFile(binary, `#!/bin/sh\nexec '${h.binary}' "$@" ${h.config.map(line => `-c '${line}'`).join(' ')}\n`, { mode: 0o700 });
  const codex = createCodexAdapter(() => binary, join(h.root, 'state'), () => true);
  const service = sessions({ state: join(h.root, 'state'), workspace: h.cwd, adapters: { pi: codex, claude: codex, codex }, limits: { stallWindowMs: -1, stepTimeoutMs: 0 } });
  later(t, () => Promise.all([...service.hosts.keys()].map(id => service.close(id))));
  const { id } = await service.start(principal, { harness: 'codex', cwd: h.cwd, profile: { kind: 'step', env: {} } });
  await service.turn(principal, { id, text: '步骤', source: 'workflow-system' });
  const step = h.requests.at(-1)!, told = step.input.map(said).join('\n');
  assert.equal(usersOf(step).at(-1), '步骤');
  for (const words of [personal, ...await readdir(h.skills)]) assert.ok(!told.includes(words), words);

  const task = (text: string) => service.tasks.run(principal, { harness: 'codex', cwd: h.cwd, env: {}, requested: { model: { id: 'gpt-6.1-sol' }, effort: 'high' }, text });
  const ran = await task(run('echo ran > ran.txt; cat ran.txt'));
  assert.match(ran.text, /^结果：.*ran/s);
  assert.ok(ran.tokens > 0);
  assert.equal(h.requests.at(-1)!.reasoning!.effort, 'high');
  assert.match((await task(add('patched.txt'))).text, /rejected/);
  assert.deepEqual(await readdir(h.cwd), ['ran.txt']);
  const kept = await readdir(join(h.root, 'state', 'codex-step', 'sessions'), { recursive: true });
  assert.equal(kept.filter(name => name.endsWith('.jsonl')).length, 1, 'the step\'s alone');
});

test('Codex: two accounts go on in one conversation, each on its own login; one begun on the other opens, forks and goes from the default', T, async t => {
  const h = await setup(t);
  const state = join(h.root, 'state'), main = join(h.home, '.codex'), settings = join(main, 'config.toml');
  await writeFile(settings, h.config.join('\n').replace('requires_openai_auth = false', 'requires_openai_auth = true'));
  const accounts = createHarnessAccounts(accountProviders(() => h.binary, state), () => true);
  later(t, () => accounts.close());
  const act = (body: AccountAction | SignInAction) => accounts.act('codex', 'owner', body);
  const signIn = async (account: string, input: string) => {
    const { id } = await act({ action: 'start', way: 'key', account }) as SignInStatus;
    await act({ action: 'input', id, input });
    while (accounts.busy) await pause(20);
    assert.equal(accounts.signIn('codex', 'owner', id).state, 'done');
  };
  const b = (await act({ action: 'add', name: 'B' }) as HarnessAccounts).accounts.at(-1)!.id, own = join(main, `polyforge-${b}`);
  await signIn('default', 'sk-fake-a');
  await signIn(b, 'sk-fake-b');
  const say = async (id: string, ...texts: string[]) => {
    const s = await h.open(allowAll, { id });
    for (const text of texts) await s.say(text);
    await s.runtime.close();
    const last = h.requests.at(-1)!;
    return [last.authorization!.replace('Bearer sk-fake-', ''), usersOf(last).filter(text => /^[一二三四五六]$/.test(text)).join('')];
  };
  const use = (account: string) => act({ action: 'enable', account });
  const { id } = h.session, [begun, deleted] = [h.store.create('codex', h.cwd), h.store.create('codex', h.cwd)];
  assert.deepEqual(await say(id, '一'), ['a', '一']);
  await use(b);
  assert.deepEqual(await say(id, '二'), ['b', '一二']);
  assert.deepEqual(await say(begun.id, '四', '五'), ['b', '四五']);
  await say(deleted.id, '六');
  await use('default');
  assert.deepEqual(await say(id, '三'), ['a', '一二三']);
  assert.deepEqual(await readdir(own).then(names => names.filter(name => name.endsWith('.sqlite'))), []);

  const branch = await forkSession(h.store, begun, 'row-4', () => {}, h.binary);
  assert.deepEqual(await say(branch.id, '六'), ['a', '四六']);
  assert.deepEqual(await say(begun.id, '六'), ['a', '四五六']);
  const { threadId } = JSON.parse(await readFile(join(h.store.runtimeDir(deleted.id), 'codex-session.json'), 'utf8'));
  const kept = async () => (await readdir(join(main, 'sessions'), { recursive: true })).filter(name => name.includes(threadId)).length;
  assert.equal(await kept(), 1);
  const service = sessions({ state, workspace: h.cwd, adapters: { pi: h.adapter, claude: h.adapter, codex: h.adapter } });
  await service.erase({ kind: 'user' }, { id: deleted.id, removeWorktrees: false });
  assert.equal(await kept(), 0);

  await rm(settings);
  await promisify(execFile)(h.binary, ['mcp', 'add', 'probe', '--', 'true'], { env: { ...process.env, CODEX_HOME: own, CODEX_SQLITE_HOME: main } });
  assert.match(await readFile(settings, 'utf8'), /mcp_servers\.probe/);
  const shared = ['sessions', 'archived_sessions', 'shell_snapshots', 'thread-writer-locks', 'skills', 'plugins', 'prompts', 'rules', 'memories', 'agents',
    'config.toml', 'AGENTS.md', 'AGENTS.override.md', 'history.jsonl', 'session_index.jsonl', 'hooks.json'];
  for (const name of shared) assert.ok((await lstat(join(own, name))).isSymbolicLink(), name);
});
