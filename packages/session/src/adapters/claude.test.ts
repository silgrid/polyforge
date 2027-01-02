// carries: packages/session/src/adapters/claude.ts packages/session/src/adapters/claude-background-work.ts packages/session/src/adapters/fixtures/claude.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { agentEvent } from '@polyforge/contract';
import { claude } from './fixtures/claude-adapter.ts';
import { createClaudeAdapter } from './claude.ts';
import { claudeAccounts } from '../../../../test/fixtures/claude-accounts.mts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { sessions } from '../../index.ts';
import { DeliveryRefused } from './types.ts';
import type { Runtime, RuntimeInput } from './types.ts';
import { allowAll, compileClaudeSession, presets } from '../access/index.ts';
import type { Access } from '../access/index.ts';
import { projectNotice } from '../store.ts';
import { SESSION_RULES, SHELL_RULE, WORKFLOW_RULES, sessionRules } from './session-rules.ts';

type Frame = Record<string, any>;
const fixture = new URL('./fixtures/claude.mjs', import.meta.url);
const recordings = new URL('../../../../test/fixtures/transcripts/claude-2.1.319/', import.meta.url);
const tinyGif = { type: 'image', mimeType: 'image/gif', data: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' } as const;

async function environment(t: TestContext, replay = '', permission = '', thinking = '', delayed = '', timers = '') {
  const root = await mkdtemp(join(tmpdir(), 'pf-station-claude-'));
  const cwd = join(root, 'working tree');
  // A stale CLAUDE_CONFIG_DIR must not reach the child.
  const home = join(root, 'home');
  const stateDir = join(root, 'runtime');
  const executable = join(root, 'claude.mjs');
  const log = join(root, 'fixture.jsonl');
  const vars = {
    PF_STATION_CLAUDE: executable,
    PF_STATION_CLAUDE_FIXTURE_LOG: log,
    PF_STATION_CLAUDE_FIXTURE_RECORDINGS: fileURLToPath(recordings),
    PF_STATION_CLAUDE_FIXTURE_REPLAY: replay,
    PF_STATION_CLAUDE_FIXTURE_PERMISSION: permission,
    PF_STATION_CLAUDE_FIXTURE_THINKING: thinking,
    PF_STATION_CLAUDE_FIXTURE_DELAYED: delayed,
    PF_STATION_CLAUDE_FIXTURE_TIMERS: timers,
    PF_STATION_PASSWORD: 'fixture-workstation-password',
    HOME: home,
    CLAUDE_CONFIG_DIR: join(root, 'stale config'),
    PI_CODING_AGENT_DIR: join(root, 'stale agent'),
    CLAUDECODE: 'outer',
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
  };
  const previous = Object.entries(vars).map(([key]) => [key, process.env[key]] as const);
  const children: { runtime: Runtime; exit: Promise<Error | undefined> }[] = [];
  t.after(async () => {
    for (const { runtime, exit } of children) {
      runtime.close();
      await exit;
    }
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  Object.assign(process.env, vars);
  await mkdir(cwd);
  await mkdir(stateDir);
  await copyFile(fixture, executable);
  await chmod(executable, 0o700);
  const id = randomUUID();
  async function launch(access?: Access, saveImage?: RuntimeInput['saveImage'], kind?: RuntimeInput['kind'], dispatch?: RuntimeInput['dispatch'],
    agentPrompt?: string, agents?: RuntimeInput['agents']) {
    const events: Frame[] = [];
    const { promise: exit, resolve: onExit } = Promise.withResolvers<Error | undefined>();
    const runtime = await claude.start({ id, cwd, stateDir, access, ...(kind ? { kind } : {}), ...(dispatch ? { dispatch } : {}), ...(agentPrompt ? { agentPrompt } : {}), ...(agents ? { agents } : {}),
      onEvent: event => events.push(event), onExit,
      ...(saveImage ? { saveImage } : {}) });
    children.push({ runtime, exit });
    const event = async (type: string, from = 0) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const found = events.slice(from).find(item => item.type === type);
        if (found) return found;
        await pause(5);
      }
      assert.fail(`missing event ${type}: ${events.map(item => item.type).join(', ')}`);
    };
    return {
      events, event, exit, runtime,
      answer: (request: Frame, value: Record<string, unknown>) => runtime.answer!(request.id, value),
      async close() { runtime.close(); assert.equal(await exit, undefined); },
    };
  }
  const records = async (): Promise<Frame[]> => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { cwd, root, id, executable, launch, records };
}

function turns(records: Frame[]) {
  return records.filter(row => row.kind === 'stdin').map(row => row.frame);
}

const testOptions = { timeout: 10_000 };

function untimed(event: ReturnType<typeof agentEvent>) {
  if (event?.type === 'snapshot' && event.reply) {
    const { timestamp, ...reply } = event.reply;
    assert.ok(Number.isSafeInteger(timestamp) && timestamp > 0);
    return { ...event, reply };
  }
  if (event?.type !== 'message') return event;
  const { timestamp, ...message } = event.message;
  assert.ok(Number.isSafeInteger(timestamp) && timestamp! > 0);
  return { ...event, message };
}

test('a Node script in Claude\'s place runs on the node PATH finds (the owner\'s), not the station\'s; its tools see ~/.local/bin first', testOptions, async t => {
  const h = await environment(t);
  const shimmed = join(h.root, 'other-node');
  await mkdir(shimmed);
  await writeFile(join(shimmed, 'node'), `#!/bin/sh\nPF_TEST_OWNER_NODE=1 exec ${process.execPath} "$@"\n`, { mode: 0o700 });
  const previous = [process.env.PATH, process.env.POLYFORGE_DATA_DIR] as const;
  process.env.PATH = `${shimmed}${delimiter}${process.env.PATH}`;
  process.env.POLYFORGE_DATA_DIR = join(h.root, 'pf data');
  t.after(() => {
    process.env.PATH = previous[0];
    if (previous[1] === undefined) delete process.env.POLYFORGE_DATA_DIR;
    else process.env.POLYFORGE_DATA_DIR = previous[1];
  });
  const userBin = join(process.env.HOME || homedir(), '.local', 'bin');
  const native = await h.launch();
  await native.runtime.prompt('hello');
  await native.event('agent_settled');
  const [launch] = (await h.records()).filter(row => row.kind === 'launch');
  assert.equal(launch.owner, '1');
  assert.equal(launch.path, [userBin, ...process.env.PATH!.split(delimiter).filter(entry => entry && entry !== userBin)].join(delimiter));
  assert.equal(launch.compileCache, join(h.root, 'pf data', 'cells', 'default', 'node-compile-cache'));
  assert.equal(launch.session, h.id);
  await native.close();
});

test('native default launches with bypassPermissions; confirm uses the native default receipt, preserves the host dialog, and reapplies on native resume', testOptions, async t => {
  const h = await environment(t);
  const native = await h.launch();
  assert.equal(native.runtime.access!(), allowAll);
  await native.runtime.prompt('hello');
  await native.event('agent_settled');
  await native.close();

  const live = await h.launch(presets.ask);
  assert.equal(live.runtime.access!(), presets.ask);
  await live.runtime.prompt('approve');
  const request = await live.event('extension_ui_request');
  assert.deepEqual([request.method, request.message], ['confirm', 'fixture.txt']);
  assert.equal(request.agent, undefined);
  await live.answer(request, { confirmed: true });
  await live.event('agent_settled');
  await live.runtime.prompt('permission-drift');
  await live.event('agent_settled', live.events.findIndex(event => event.type === 'agent_settled') + 1);
  assert.equal(live.runtime.access!(), presets.ask);
  await live.close();

  const resumed = await h.launch(presets.ask);
  assert.equal(resumed.runtime.access!(), presets.ask);
  await resumed.runtime.prompt('recall');
  await resumed.event('agent_settled');
  const records = await h.records();
  const launches = records.filter(row => row.kind === 'launch');
  assert.deepEqual(launches[0].args.slice(-8, -2), ['--permission-mode', 'bypassPermissions', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio']);
  for (const launch of launches.slice(1)) {
    assert.deepEqual(launch.args.slice(-8), [
      '--permission-mode', 'default', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio', '--resume', h.id,
    ]);
    assert.ok(launch.resumedHistory.length > 0);
    assert.deepEqual(turns(records.filter(row => row.pid === launch.pid))[0].request, { subtype: 'set_permission_mode', mode: 'default' });
  }
});

test('every native start, confirm too, appends the host\'s session rules to Claude\'s system prompt, a workflow session its contract notice too, an agent\'s session its prompt', testOptions, async t => {
  const h = await environment(t);
  const starts: Parameters<typeof h.launch>[] = [[], [presets.ask], [undefined, undefined, 'workflow'],
    [undefined, undefined, undefined, undefined, '只看不改。']];
  for (const start of starts) {
    const live = await h.launch(...start);
    await live.runtime.prompt('hello');
    await live.event('agent_settled');
    await live.close();
  }
  const launches = (await h.records()).filter(row => row.kind === 'launch');
  const appended = launches.map(({ args }) => {
    const at = args.indexOf('--append-system-prompt');
    assert.equal(args.lastIndexOf('--append-system-prompt'), at);
    return args[at + 1];
  });
  for (const { args } of launches) assert.equal(args[args.indexOf('--append-subagent-system-prompt') + 1], SHELL_RULE);
  assert.deepEqual(appended, [SESSION_RULES, SESSION_RULES, sessionRules('workflow'), sessionRules(undefined, '只看不改。')]);
  assert.ok(appended[2].includes(SESSION_RULES) && appended[2].includes(WORKFLOW_RULES));
});

test('a sub-agent\'s permission request names the sub-agent as the running list does', testOptions, async t => {
  const h = await environment(t);
  const live = await h.launch(presets.ask);
  await live.runtime.prompt('subagent-approve');
  const request = await live.event('extension_ui_request');
  assert.equal(request.agent, '检查代码风格');
  assert.match(String(request.title), /^claude 请求使用 Read/);
  await live.answer(request, { confirmed: false });
  await live.close();
});

const unpresented = 'Workstation cannot present this permission request';

async function askingAgents(t: TestContext, options: { names: string[]; background?: boolean; mainAsks?: boolean },
  launch: { kind?: RuntimeInput['kind']; dispatch?: RuntimeInput['dispatch'] } = {}) {
  const h = await environment(t);
  const log = join(h.root, launch.dispatch ? 'step.jsonl' : 'fixture.jsonl');
  const s = await h.launch(undefined, undefined, launch.kind,
    launch.dispatch && { ...launch.dispatch, env: { ...launch.dispatch.env, CLAUDE_FIXTURE_LOG: log } });
  const records = async (): Promise<Frame[]> => (await readFile(log, 'utf8')).split('\n').slice(0, -1).map(line => JSON.parse(line));
  const box = async (agent?: string) => {
    for (const deadline = Date.now() + 5000; Date.now() < deadline; await pause(5)) {
      const found = s.events.find(event => event.type === 'extension_ui_request' && event.agent === agent);
      if (found) return found;
    }
    assert.fail(`no box from ${agent ?? 'the main agent'}: ${s.events.map(event => event.type).join(', ')}`);
  };
  const reply = async (name: string) => {
    for (const deadline = Date.now() + 5000; Date.now() < deadline; await pause(5)) {
      const found = turns(await records()).find(frame => frame.type === 'control_response' && frame.response.request_id === name);
      if (found) return found.response.response;
    }
    assert.fail(`${name} got no answer`);
  };
  await s.runtime.prompt(`agents ${JSON.stringify(options)}`);
  return {
    ...s, box, reply,
    closed: (dialog: Frame) => s.events.some(event => event.type === 'extension_ui_closed' && event.id === dialog.id),
    asks: (name: string) => writeFile(join(h.cwd, `${name}-asks`), ''),
    mainEnds: async () => {
      const from = s.events.length;
      await writeFile(join(h.cwd, 'main-ends'), '');
      return s.event('agent_settled', from);
    },
    replied: async (name: string) => turns(await records()).some(frame => frame.type === 'control_response' && frame.response.request_id === name),
  };
}

test('a sub-agent\'s box outlives the main turn and a later one, and its answer reaches the sub-agent; the main agent\'s own closes with the turn', testOptions, async t => {
  const s = await askingAgents(t, { names: ['lint'], mainAsks: true });
  await s.asks('lint');
  const [box, own] = [await s.box('lint'), await s.box()];
  await s.mainEnds();
  assert.deepEqual([s.closed(box), s.closed(own)], [false, true]);
  const from = s.events.length;
  await s.runtime.prompt('hello');
  await s.event('agent_settled', from);
  assert.equal(s.closed(box), false);
  await s.answer(box, { confirmed: true });
  assert.deepEqual(await s.reply('lint'), {
    behavior: 'allow', updatedInput: { command: 'npm test' }, toolUseID: 'lint-tool', decisionClassification: 'user_temporary',
  });
  assert.equal(s.closed(box), true);
});

test('a sub-agent that asks while the main session is idle gets a box and its answer', testOptions, async t => {
  const s = await askingAgents(t, { names: ['lint'] });
  await s.mainEnds();
  await s.asks('lint');
  await s.answer(await s.box('lint'), { confirmed: false });
  const { behavior, message, toolUseID } = await s.reply('lint');
  assert.deepEqual([behavior, message, toolUseID], ['deny', 'The user denied this in Workstation', 'lint-tool']);
});

test('two sub-agents\' boxes are answered apart and never expire; the main agent\'s does', testOptions, async t => {
  const timers = t.mock.method(globalThis, 'setTimeout');
  const s = await askingAgents(t, { names: ['lint', 'specs'], mainAsks: true });
  const own = await s.box();
  await s.asks('lint');
  const lint = await s.box('lint');
  await s.asks('specs');
  const specs = await s.box('specs');
  await s.answer(specs, { confirmed: true });
  assert.equal((await s.reply('specs')).behavior, 'allow');
  assert.deepEqual([await s.replied('lint'), s.closed(lint)], [false, false]);

  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 31 * 60_000);
  for (const call of timers.mock.calls.filter(call => call.arguments[1] === 30 * 60_000)) call.arguments[0]();
  assert.match((await s.reply('main')).message, /permission timeout/);
  assert.deepEqual([s.closed(own), s.closed(lint)], [true, false]);
  await s.answer(lint, { confirmed: true });
  assert.equal((await s.reply('lint')).behavior, 'allow');
});

test('stopping a background sub-agent closes its box; stopping the main turn does not', testOptions, async t => {
  const s = await askingAgents(t, { names: ['lint'] });
  await s.asks('lint');
  const box = await s.box('lint');
  await s.runtime.abort();
  assert.equal((await s.event('agent_settled')).aborted, true);
  assert.equal(s.closed(box), false);
  await s.runtime.stopTask!('agent-lint');
  assert.equal((await s.event('extension_ui_closed')).id, box.id);
  assert.equal(await s.replied('lint'), false);
});

test('a sub-agent\'s box can be answered while the main turn is stopping', testOptions, async t => {
  const s = await askingAgents(t, { names: ['lint'] });
  await s.asks('lint');
  const box = await s.box('lint');
  const stopping = s.runtime.abort();
  await s.answer(box, { confirmed: true });
  await stopping;
  assert.equal((await s.reply('lint')).behavior, 'allow');
});

test('stopping the main turn closes the box of the sub-agent it waits for', testOptions, async t => {
  const s = await askingAgents(t, { names: ['lint'], background: false });
  await s.asks('lint');
  const box = await s.box('lint');
  await s.runtime.abort();
  assert.equal((await s.event('agent_settled')).aborted, true);
  assert.equal(s.closed(box), true);
  assert.equal(await s.replied('lint'), false);
});

for (const [who, launch] of [['ticket butler', { kind: 'butler' }], ['step', { dispatch: { kind: 'step', env: { PF_WI_ID: 'wi' } } }]] as const) {
  test(`a ${who}'s sub-agent gets no box while idle, and one shown during a turn is denied as the turn ends`, testOptions, async t => {
    const s = await askingAgents(t, { names: ['lint', 'specs'] }, launch);
    await s.asks('lint');
    const box = await s.box('lint');
    await s.mainEnds();
    assert.equal((await s.reply('lint')).behavior, 'deny');
    assert.equal(s.closed(box), true);
    await s.asks('specs');
    const { behavior, message } = await s.reply('specs');
    assert.deepEqual([behavior, message], ['deny', unpresented]);
    assert.equal(s.events.filter(event => event.type === 'extension_ui_request').length, 1);
  });
}

test('the MCP states are asked again while a server connects, and only names, states and tool counts come out', testOptions, async t => {
  const h = await environment(t);
  const file = join(h.root, 'mcp.json');
  process.env.PF_STATION_CLAUDE_FIXTURE_MCP = file;
  t.after(() => { delete process.env.PF_STATION_CLAUDE_FIXTURE_MCP; });
  const server = (name: string, status: string, tools?: string[]) => ({ name, status, scope: 'user', error: 'S-ERROR',
    config: { command: 'S-COMMAND', env: { TOKEN: 'S-TOKEN' } }, ...(tools && { tools: tools.map(tool => ({ name: tool })) }) });
  await writeFile(file, JSON.stringify([
    [server('docs', 'pending'), server('jira', 'needs-auth')],
    [server('docs', 'connected', ['search', 'read']), server('jira', 'needs-auth'), server('off', 'disabled'), server('db', 'failed')],
  ]));
  const live = await h.launch();
  const before = live.events.length;
  const servers = await live.runtime.mcp!();
  const signIn = (name: string) => `在终端运行 claude mcp login --no-browser ${name} `;
  assert.deepEqual(servers, [
    { name: 'docs', state: 'connected', tools: 2, signIn: signIn('docs') }, { name: 'jira', state: 'sign-in', tools: 0, signIn: signIn('jira') },
    { name: 'off', state: 'disabled', tools: 0, signIn: signIn('off') }, { name: 'db', state: 'failed', tools: 0, signIn: signIn('db') },
  ]);
  assert.equal(live.events.length, before);
  assert.equal((await h.records()).filter(row => row.frame?.request?.subtype === 'mcp_status').length, 2);
});

test('reported Claude tasks hold the session\'s permissions after the parent turn settles, until they end', testOptions, async t => {
  const h = await environment(t);
  const live = await h.launch();
  await live.runtime.prompt('permission-background');
  await live.event('agent_settled');
  assert.equal(live.runtime.options!().busy, false);
  assert.equal(live.runtime.permissionsBusy!(), true);
  const from = live.events.length;
  await live.runtime.prompt('permission-background-done');
  await live.event('agent_settled', from);
  assert.equal(live.runtime.permissionsBusy!(), false);
});

for (const behavior of ['refuse', 'mismatch', 'no-echo', 'missing']) {
  test(`Claude confirm requires a matching success receipt with the correct mode at launch (${behavior})`, testOptions, async t => {
    const h = await environment(t, '', behavior);
    await assert.rejects(h.launch(presets.ask), behavior === 'refuse' ? /refused/ : /did not echo|timed out/);
    assert.deepEqual(turns(await h.records()).map(frame => frame.type), ['control_request']);
  });
}

test('a soft point launches in its mode with the host prompt flags, its rules in the one --settings beside the subagent env, the mode echoed', testOptions, async t => {
  const h = await environment(t);
  const edits: Access = { ...allowAll, autonomy: 'edits', files: 'read-only', network: 'off' };
  for (const [access, mode] of [[presets.guard, 'bypassPermissions'], [edits, 'acceptEdits']] as const) {
    const live = await h.launch(access);
    assert.equal(live.runtime.access!(), access);
    await live.runtime.prompt('hello');
    await live.event('agent_settled');
    assert.equal(live.runtime.access!(), access);
    await live.close();
    const launch = (await h.records()).filter(row => row.kind === 'launch').at(-1)!;
    const args: string[] = launch.args;
    const at = args.indexOf('--permission-mode');
    assert.deepEqual(args.slice(at, at + 6), ['--permission-mode', mode, '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio']);
    assert.equal(args.filter(arg => arg === '--settings').length, 1);
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.deepEqual(settings, { env: { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1' }, permissions: compileClaudeSession(access).permissions });
    const launched = (await h.records()).filter(row => row.pid === launch.pid && row.kind === 'stdin').map(row => row.frame);
    assert.deepEqual(launched[0].request, { subtype: 'set_permission_mode', mode });
  }
  const guard = compileClaudeSession(presets.guard).permissions!;
  assert.equal(guard.blockWritesOutsideWorkingDirectories, true);
  assert.ok(guard.ask?.includes('Bash(git push *)') && guard.ask.includes('Bash(rm -rf *)'));
  assert.deepEqual(compileClaudeSession(edits).permissions?.deny, ['Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'mcp__*']);
});

test('one stream-json process per live session, with native history loaded by --resume after restart', testOptions, async t => {
  const h = await environment(t);
  assert.equal(await claude.available(), true);
  const empty = await h.launch();
  await empty.close();
  const fresh = await h.launch();
  await fresh.runtime.prompt('密语\nblue');
  await fresh.event('agent_settled');
  assert.deepEqual(fresh.events.map(event => untimed(agentEvent(event, h.id))).filter(Boolean), [
    { type: 'started' },
    { type: 'message', message: { role: 'user', text: '密语\nblue' } },
    { type: 'snapshot', blocks: {}, reply: { provider: 'claude', model: 'fixture-model' } },
    { type: 'delta', index: 2, text: '你好，' },
    { type: 'delta', index: 2, text: 'echo 密语\nblue' },
    { type: 'message', message: { role: 'assistant', text: '你好，echo 密语\nblue', model: 'fixture-model', provider: 'claude' } },
    { type: 'settled', aborted: false },
  ]);
  const from = fresh.events.length;
  await fresh.runtime.prompt('second');
  await fresh.event('agent_settled', from);
  await fresh.close();

  const resume = await h.launch();
  await resume.runtime.prompt('recall');
  await resume.event('agent_settled');
  assert.deepEqual(resume.events.map(event => agentEvent(event, h.id)).filter(event => event?.type === 'text-end'), [
    { type: 'text-end', index: 2, text: '你好，remembered 密语\nblue' },
  ]);
  assert.deepEqual(resume.events.map(event => untimed(agentEvent(event, h.id))).filter(event => event?.type === 'message'), [
    { type: 'message', message: { role: 'user', text: 'recall' } },
    { type: 'message', message: { role: 'assistant', text: '你好，remembered 密语\nblue', model: 'fixture-model', provider: 'claude' } },
  ]);
  await resume.close();
  const records = await h.records();
  const launches = records.filter(row => row.kind === 'launch');
  assert.deepEqual(launches.map(row => row.args.slice(-2)), [
    ['--session-id', h.id], ['--session-id', h.id], ['--resume', h.id],
  ]);
  for (const launch of launches) assert.equal(launch.cwd, h.cwd);
  assert.equal(launches[2].resumedHistory.length, 4);
  assert.equal(launches[2].resumedHistory[0].message.content, '密语\nblue');
  assert.equal(launches[2].resumedHistory[2].message.content, 'second');
  assert.deepEqual(records.filter(row => row.kind === 'stdin').map(row => row.pid), [launches[1].pid, launches[1].pid, launches[2].pid]);
});

test('a prompt\'s images and a tool result\'s go to the host to keep; the events carry their references, never the bytes', testOptions, async t => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5xkAAAAASUVORK5CYII=';
  const previous = process.env.PF_STATION_CLAUDE_FIXTURE_IMAGE;
  process.env.PF_STATION_CLAUDE_FIXTURE_IMAGE = png;
  t.after(() => {
    if (previous === undefined) delete process.env.PF_STATION_CLAUDE_FIXTURE_IMAGE;
    else process.env.PF_STATION_CLAUDE_FIXTURE_IMAGE = previous;
  });
  const h = await environment(t);
  const saved: unknown[] = [];
  const reference = (index: number) => ({ type: 'image', sha256: String(index).repeat(64), mimeType: 'image/gif', size: 43 }) as const;
  const s = await h.launch(undefined, raw => {
    saved.push(raw);
    return reference(saved.length);
  });
  await s.runtime.prompt('看图', [tinyGif]);
  await s.event('agent_settled');
  assert.deepEqual(turns(await h.records()).at(-1)?.message.content, [{ type: 'text', text: '看图' },
    { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: tinyGif.data } }]);
  assert.deepEqual((await s.event('message_end')).message.content, [{ type: 'text', text: '看图' }, reference(1)]);
  assert.deepEqual(saved, [{ mimeType: 'image/gif', data: tinyGif.data }]);

  const from = s.events.length;
  await s.runtime.prompt('image tool');
  await s.event('agent_settled', from);
  const end = await s.event('tool_execution_end', from);
  assert.deepEqual(saved.slice(1), [{ mimeType: 'image/png', data: png }]);
  assert.deepEqual(end.images, [reference(2)]);
  assert.deepEqual(end.result, { content: [{ type: 'text', text: '[图片]' }, { type: 'text', text: '[图片]' }] });
  assert.ok(!JSON.stringify(s.events).includes(png) && !JSON.stringify(s.events).includes(tinyGif.data));
  await s.close();
});

test('sends images to Claude and keeps only image markers in workstation messages', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  const png = {
    type: 'image', mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGklEQVR4nGP4z8CAFeEQ/o9LeFTDqIZhoAEAker/AZWwmigAAAAASUVORK5CYII=',
  } as const;
  const gif = tinyGif;
  const pngBlock = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.data } };
  const gifBlock = { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: gif.data } };
  const imageMarker = { type: 'image' };
  const text = '比较这两张图\n简短回答';
  const textBlock = { type: 'text', text };
  const cases = [
    { text: '', images: [png], projected: [imageMarker], display: '[图片]' },
    { text, images: [gif, png], projected: [textBlock, imageMarker, imageMarker], display: `${text}\n[图片]\n[图片]` },
  ];
  for (const c of cases) {
    const from = s.events.length;
    await s.runtime.prompt(c.text, c.images);
    await s.event('agent_settled', from);
    const event = await s.event('message_end', from);
    assert.equal(event.message.role, 'user');
    assert.deepEqual(event.message.content, c.projected);
    assert.deepEqual(untimed(agentEvent(event, h.id)), { type: 'message', message: { role: 'user', text: c.display } });
  }
  await s.close();

  const resumed = await h.launch();
  const plain = 'text after resume';
  await resumed.runtime.prompt(plain, []);
  await resumed.event('agent_settled');
  assert.equal((await resumed.event('message_end')).message.content, plain);
  await resumed.close();

  const records = await h.records();
  const nativeMessages = [
    { role: 'user', content: [pngBlock] },
    { role: 'user', content: [textBlock, gifBlock, pngBlock] },
    { role: 'user', content: plain },
  ];
  assert.deepEqual(turns(records).map(({ uuid, ...frame }) => frame), nativeMessages.map(message => ({ type: 'user', message })));
  const launch = records.filter(row => row.kind === 'launch')[1];
  assert.deepEqual(launch.args.slice(-2), ['--resume', h.id]);
  assert.deepEqual(launch.resumedHistory.filter((row: Frame) => row.type === 'user').map((row: Frame) => row.message), nativeMessages.slice(0, 2));
});

for (const scenario of ['steer-absorbed', 'steer-queued']) {
  test(`replays Claude 2.1.319 ${scenario} with one final settlement`, testOptions, async t => {
    const h = await environment(t, scenario);
    const s = await h.launch();
    const lines = await readFile(new URL(`${scenario}/stdin.jsonl`, recordings), 'utf8');
    const [baseText, steerText] = lines.trim().split('\n').map(line => JSON.parse(line).message.content as string);
    await s.runtime.prompt(baseText);
    await s.event(scenario === 'steer-absorbed' ? 'tool_execution_start' : 'message_start');
    await assert.rejects(s.runtime.deliver!('unsupported', 'followUp'), /followUp/);
    await s.runtime.deliver!(steerText, 'steer');
    assert.deepEqual(await s.event('agent_settled'), { type: 'agent_settled', aborted: false });
    await s.runtime.abort();
    await assert.rejects(s.runtime.deliver!('idle', 'steer'), (error: unknown) => error instanceof DeliveryRefused && error.reason === 'claude-steer-not-ready');
    await s.close();
    const messages = s.events.filter(event => event.type === 'message_end').map(event => event.message);
    assert.deepEqual(messages.filter(message => message.role === 'user').map(message => message.content), [baseText, steerText]);
    const reply = messages.at(-1);
    assert.equal(reply.role, 'assistant');
    assert.match(reply.content[0].text, scenario === 'steer-absorbed' ? /STEERED/ : /QUEUED_REPLY_395/);
    assert.deepEqual(s.events.filter(event => ['agent_start', 'agent_settled'].includes(event.type)).map(event => event.type), [
      'agent_start', 'agent_settled',
    ]);
    assert.equal(s.events.at(-1)?.type, 'agent_settled');
    const [base, steer, ...extra] = turns(await h.records());
    assert.notEqual(base.uuid, steer.uuid);
    assert.deepEqual(extra, []);
  });
}

test('parallel steer receipts and permission responses stay scoped to their own IDs', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  await s.runtime.prompt('parallel-steers');
  const oldDialog = await s.event('extension_ui_request');
  let firstAccepted = false;
  const first = s.runtime.deliver!('same text', 'steer', [tinyGif]).then(() => { firstAccepted = true; });
  const second = s.runtime.deliver!('same text', 'steer', [tinyGif]);
  void first.catch(() => {});
  await second;
  const gate = await s.event('extension_ui_request', s.events.indexOf(oldDialog) + 1);
  assert.equal(firstAccepted, false);
  assert.equal(s.events.filter(event => event.type === 'message_end').length, 1);
  await s.answer(gate, { confirmed: true });
  await first;
  const nextDialog = await s.event('extension_ui_request', s.events.indexOf(gate) + 1);
  assert.equal(s.events.some(event => event.type === 'agent_settled'), false);
  await assert.rejects(s.answer(oldDialog, { confirmed: true }), /no longer pending/);
  await s.answer(nextDialog, { confirmed: true });
  await s.event('agent_settled');
  const summary = [{ type: 'text', text: 'same text' }, { type: 'image' }];
  assert.deepEqual(s.events.filter(event => event.type === 'message_end').map(event => event.message.content), [
    'parallel-steers', summary, summary,
  ]);
  const inputs = turns(await h.records());
  const commands = inputs.filter(frame => frame.type === 'user');
  assert.equal(new Set(commands.map(frame => frame.uuid)).size, 3);
  for (const command of commands.slice(1)) {
    assert.deepEqual(command.message.content, [
      { type: 'text', text: 'same text' },
      { type: 'image', source: { type: 'base64', media_type: tinyGif.mimeType, data: tinyGif.data } },
    ]);
  }
  assert.deepEqual(inputs.filter(frame => frame.type === 'control_response').map(frame => frame.response.request_id), [
    'second-receipt', 'after-first-result',
  ]);
});

test('closing rejects a pending steer receipt and closes the runtime cleanly', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('parallel-steers');
  await s.event('extension_ui_request');
  const delivery = s.runtime.deliver!('awaiting receipt', 'steer');
  const closing = s.close();
  await assert.rejects(delivery, /closed before acknowledging/);
  await closing;
  assert.equal(s.events.some(event => event.type === 'agent_settled'), false);
});

test('interrupt does not settle a queued steer on a control or permission receipt', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('interrupt-with-steer');
  const dialog = await s.event('extension_ui_request');
  await s.runtime.deliver!('queued when stopped', 'steer');
  await s.runtime.abort();
  await assert.rejects(s.answer(dialog, { confirmed: true }), /no longer pending/);
  assert.match((await s.exit)?.message ?? '', /started a queued steer after interrupt/);
  assert.equal(s.events.some(event => event.type === 'agent_settled'), false);
  assert.equal(s.events.filter(event => event.type === 'message_end').length, 1);
});

test('a steer needs its own receipt, an attributed result and lifecycle completion', testOptions, async t => {
  const h = await environment(t);
  const old = await h.launch();
  await old.runtime.prompt('approve');
  await old.event('extension_ui_request');
  await assert.rejects(old.runtime.deliver!('old protocol', 'steer'), (error: unknown) => error instanceof DeliveryRefused && error.reason === 'claude-steer-not-ready');
  await old.close();

  const withoutReceipt = await h.launch();
  await withoutReceipt.runtime.prompt('missing-steer-receipt');
  await withoutReceipt.event('extension_ui_request');
  await assert.rejects(withoutReceipt.runtime.deliver!('needs its own UUID', 'steer'), /Claude exited/);
  assert.equal(withoutReceipt.events.filter(event => event.type === 'message_end').length, 1);
  assert.equal(withoutReceipt.events.some(event => event.type === 'agent_settled'), false);

  const withoutAttribution = await h.launch();
  await withoutAttribution.runtime.prompt('missing-steer-attribution');
  await withoutAttribution.event('extension_ui_request');
  await withoutAttribution.runtime.deliver!('cannot confirm result', 'steer');
  assert.match((await withoutAttribution.exit)?.message ?? '', /result did not identify the active user input/);
  assert.equal(withoutAttribution.events.some(event => event.type === 'agent_settled'), false);

  const withoutCompletion = await h.launch();
  await withoutCompletion.runtime.prompt('missing-steer-completion');
  await withoutCompletion.event('extension_ui_request');
  await withoutCompletion.runtime.deliver!('cannot confirm completion', 'steer');
  assert.match((await withoutCompletion.exit)?.message ?? '', /Claude exited/);
  assert.equal(withoutCompletion.events.some(event => event.type === 'agent_settled'), false);
});

test('correlates Claude execution frames across parallel calls and leaves missing results unresolved', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('tool sequence');
  await s.event('agent_settled');
  const tools = s.events.filter(event => event.type.startsWith('tool_execution_'));
  assert.deepEqual(tools.map(event => [event.type, event.toolCallId, event.toolName, event.isError]), [
    ['tool_execution_start', 'toolu_a', 'Read', undefined],
    ['tool_execution_start', 'toolu_b', 'Read', undefined],
    ['tool_execution_start', 'toolu_task', 'Agent', undefined],
    ['tool_execution_start', 'toolu_denied', 'Read', undefined],
    ['tool_execution_start', 'toolu_blocked', 'Read', undefined],
    ['tool_execution_start', 'toolu_incomplete', 'Read', undefined],
    ['tool_execution_update', 'toolu_a', 'Read', undefined],
    ['tool_execution_update', 'toolu_task', 'Agent', undefined],
    ['tool_execution_end', 'toolu_b', 'Read', true],
    ['tool_execution_end', 'toolu_a', 'Read', false],
    ['tool_execution_end', 'toolu_task', 'Agent', false],
    ['tool_execution_end', 'toolu_blocked', 'Read', true],
    ['tool_execution_end', 'toolu_denied', 'Read', true],
  ]);
  assert.deepEqual(tools[6].partialResult, { content: [{ type: 'text', text: '已运行 2.5 秒' }] });
  assert.deepEqual(tools[8].result, { content: [{ type: 'text', text: 'not found' }] });
  assert.deepEqual(tools[10].result, { content: [{ type: 'text', text: 'done' }, { type: 'text', text: '[图片]' }] });
  assert.deepEqual(tools[11].result, { content: [{ type: 'text', text: 'claude 拒绝了 Read：rule' }] });
  assert.equal((await s.event('extension_error')).errorMessage, 'claude 拒绝了 Read：rule');
  for (const value of [tools[7].partialResult, tools[9].result]) {
    assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 8192);
    const { content: [{ text }] } = value;
    assert.ok(text.startsWith('工具🧰\n"') && text.endsWith('[tool output truncated]') && text.isWellFormed());
  }
  const from = s.events.length;
  await s.runtime.prompt('after tool sequence');
  await s.event('agent_settled', from);
  assert.ok(!s.events.slice(from).some(event => event.type.startsWith('tool_execution_')));
});

test('projects call arguments, applied edits, sub-agents and context usage from Claude frames', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('subagent sequence');
  await s.event('agent_settled');
  const starts = s.events.filter(event => event.type === 'tool_execution_start');
  assert.deepEqual(starts.map(event => [event.toolCallId, event.args?.description ?? event.args?.file_path]), [
    ['toolu_agent', '核对文案'], ['toolu_bg', '后台复核'], ['toolu_edit', 'notes.md'], ['toolu_write', 'new.md'], ['toolu_failed', 'missing.md'],
  ]);
  const ends = s.events.filter(event => event.type === 'tool_execution_end');
  assert.deepEqual(ends.map(event => [event.toolCallId, event.isError, event.diff]), [
    ['toolu_bg', false, undefined],
    ['toolu_agent', false, undefined],
    ['toolu_edit', false, '@@\n # Notes\n-old line\n+new line\n tail'],
    ['toolu_write', false, '@@\n+first\n+second'],
    ['toolu_failed', true, undefined],
  ]);

  const updates = (id: string) => s.events.filter(event => event.type === 'subagent_update' && event.toolCallId === id).map(event => event.agent);
  assert.deepEqual(updates('toolu_agent').at(-1), {
    status: 'completed', toolCount: 1, tools: [{ name: 'Read', args: { file_path: 'copy.md' }, status: 'success' }], result: 'Copy is consistent.',
  });
  assert.deepEqual(updates('toolu_agent').map(agent => agent.status), ['running', 'running', 'running', 'completed']);
  assert.deepEqual(updates('toolu_bg').map(agent => agent.status), ['running', 'running', 'running', 'failed']);
  assert.deepEqual(updates('toolu_bg').at(-1), {
    status: 'failed', toolCount: 1, tools: [{ name: 'Bash', args: { command: 'npm test' }, status: 'error' }], result: 'Tests failed.', background: true,
    agentId: 'bg-task',
  });
  assert.ok(updates('toolu_bg').every(agent => agent.background === true));
  assert.ok(updates('toolu_agent').every(agent => agent.background === undefined));
  const order = s.events.map(event => `${event.type}:${event.toolCallId ?? ''}`);
  assert.ok(order.lastIndexOf('subagent_update:toolu_agent') < order.indexOf('tool_execution_end:toolu_agent'));
  assert.ok(order.indexOf('tool_execution_end:toolu_bg') < order.lastIndexOf('subagent_update:toolu_bg'));

  assert.deepEqual(s.events.filter(event => event.type === 'context_usage'), [
    { type: 'context_usage', usedTokens: 1550, contextWindow: 200000, stats: { model: 'fixture-model' } },
  ]);
  assert.ok(order.indexOf('context_usage:') < order.indexOf('agent_settled:'));
  const projected = s.events.map(event => agentEvent(event, 'session')).filter(event => event?.type === 'tool' && event.phase === 'agent');
  assert.equal(projected.length, 8);
  assert.equal(agentEvent(s.events.find(event => event.type === 'context_usage'), 'session')?.type, 'usage');
  await s.close();
});

test('a thinking block and a call whose arguments are still being written reach the page while they last, the arguments as a throttled size', testOptions, async t => {
  const s = await (await environment(t)).launch();
  const sent = Date.now();
  await s.runtime.prompt('tool input stream');
  const update = (type: string) => s.events.filter(event => event.type === 'message_update' && event.assistantMessageEvent?.type === type)
    .map(event => event.assistantMessageEvent);
  await s.event('message_update');
  assert.deepEqual(update('thinking_start'), [{ type: 'thinking_start', contentIndex: 0 }]);
  const deadline = Date.now() + 1_000;
  while (!update('toolcall_start').length && Date.now() < deadline) await pause(5);
  assert.deepEqual(update('toolcall_start'), [{ type: 'toolcall_start', contentIndex: 1, id: 'toolu_stream', toolName: 'Write' }]);
  assert.ok(Date.now() - sent < 1_500, 'the call showed before its arguments were whole');
  assert.deepEqual(update('thinking_end'), [{ type: 'thinking_end', contentIndex: 0 }]);
  await s.event('agent_settled');
  const progress = update('toolcall_delta');
  assert.ok(progress.length >= 2 && progress.length <= 8, `${progress.length} progress frames`);
  for (const [index, frame] of progress.entries()) {
    assert.deepEqual(Object.keys(frame).sort(), ['bytes', 'contentIndex', 'id', 'toolName', 'type']);
    assert.ok(frame.bytes > (progress[index - 1]?.bytes ?? 0));
  }
  assert.ok(progress.at(-1)!.bytes <= JSON.stringify({ file_path: 'big.md', content: 'x'.repeat(3000) }).length);
  assert.deepEqual(update('toolcall_end'), [{ type: 'toolcall_end', contentIndex: 1, id: 'toolu_stream', toolName: 'Write' }]);
  const order = s.events.map(event => event.assistantMessageEvent?.type ?? event.type);
  assert.ok(order.indexOf('toolcall_start') < order.indexOf('tool_execution_start'));
  assert.deepEqual(agentEvent(s.events.find(event => event.assistantMessageEvent?.type === 'toolcall_start'), 'session'),
    { type: 'activity', index: 1, kind: 'toolcall', id: 'toolu_stream', toolName: 'Write', bytes: 0 });
  assert.deepEqual(agentEvent(s.events.find(event => event.assistantMessageEvent?.type === 'thinking_end'), 'session'),
    { type: 'activity-end', index: 0 });
  await s.close();
});

test('a session asks Claude for thinking summaries before its first prompt; each summary streams and stays with its reply', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  await s.runtime.prompt('thinking summary');
  await s.event('agent_settled');
  const records = await h.records();
  const asked = records.filter(row => row.kind === 'thinking');
  assert.deepEqual(asked.map(row => row.frame.request), [{ subtype: 'set_max_thinking_tokens', thinking_display: 'summarized' }]);
  assert.ok(records.indexOf(asked[0]) < records.findIndex(row => row.kind === 'stdin' && row.frame.type === 'user'));
  const deltas = s.events.filter(event => event.assistantMessageEvent?.type === 'thinking_delta').map(event => event.assistantMessageEvent);
  assert.deepEqual(deltas, [
    { type: 'thinking_delta', contentIndex: 0, delta: '先看清单，' }, { type: 'thinking_delta', contentIndex: 0, delta: '再核对第三项。' },
    { type: 'thinking_delta', contentIndex: 0, delta: '要读 checklist.md。' },
  ]);
  const order = s.events.map(event => event.assistantMessageEvent?.type ?? event.type);
  assert.ok(order.indexOf('message_start') < order.indexOf('thinking_delta'));
  const replies = s.events.filter(event => event.type === 'message_end' && event.message.role === 'assistant').map(event => event.message.content);
  assert.deepEqual(replies, [
    [{ type: 'thinking', thinking: '先看清单，再核对第三项。', durationMs: 2400 }, { type: 'text', text: '先读清单。' }],
    [{ type: 'thinking', thinking: '要读 checklist.md。', durationMs: 800 }],
  ]);
  const thought = s.events.findIndex(event => event.type === 'message_end' && event.message.content?.[0]?.thinking === '要读 checklist.md。');
  assert.ok(thought < s.events.findIndex(event => event.type === 'tool_execution_start'));
  assert.deepEqual(agentEvent(s.events.find(event => event.assistantMessageEvent?.type === 'thinking_delta'), 'session'),
    { type: 'thinking-delta', index: 0, text: '先看清单，' });
  const first = agentEvent(s.events.find(event => event.type === 'message_end' && event.message.role === 'assistant'), 'session');
  assert.equal(first?.type === 'message' && first.message.thinking, '先看清单，再核对第三项。');
  assert.equal(first?.type === 'message' && first.message.thinkingMs, 2400);
  assert.equal(first?.type === 'message' && first.message.text, '先读清单。');
  await s.close();
});

test('a Claude that refuses the thinking request still starts and runs its turns', testOptions, async t => {
  const s = await (await environment(t, '', '', 'refuse')).launch();
  await s.runtime.prompt('thinking summary');
  await s.event('agent_settled');
  assert.ok(s.events.some(event => event.type === 'message_end' && event.message.role === 'assistant'));
  await s.close();
});

test('the session\'s timers follow the list Claude gives as it starts and as each turn ends', testOptions, async t => {
  const weekly = { id: 'cron-week', schedule: '0 9 * * 1', recurring: true, prompt: '看一下\n发布结果', next_fire_at: 1_798_450_200_000 };
  const often = { id: 'cron-often', schedule: '*/5 * * * *', recurring: true, prompt: '看时间', next_fire_at: 1_798_383_361_176.7095 };
  const h = await environment(t, '', '', '', '', JSON.stringify([weekly, often]));
  const s = await h.launch();
  const reports = (from = 0) => s.events.slice(from).filter(event => event.type === 'background_task')
    .map(({ taskId, kind, label, status, nextAt }) => ({ taskId, kind, label, status, nextAt }));
  const week = { taskId: 'cron-week', kind: 'cron', label: '看一下\n发布结果', nextAt: 1_798_450_200_000 };
  const five = { taskId: 'cron-often', kind: 'cron', label: '看时间', nextAt: 1_798_383_361_177 };
  assert.deepEqual(reports(), [{ ...week, status: 'running' }, { ...five, status: 'running' }]);
  const asked = (await h.records()).filter(row => row.kind === 'initialize');
  assert.deepEqual(asked.map(row => row.frame.request), [{ subtype: 'initialize', hooks: { Stop: [{ hookCallbackIds: ['crons'] }] } }]);

  let from = s.events.length;
  await s.runtime.prompt(`timers ${JSON.stringify([{ ...often, next_fire_at: 1_798_383_661_176.7095 }])}`);
  await s.event('agent_settled', from);
  assert.deepEqual(reports(from), [{ ...week, status: 'completed' }, { ...five, nextAt: 1_798_383_661_177, status: 'running' }]);

  from = s.events.length;
  await s.runtime.prompt('timers []');
  await s.event('agent_settled', from);
  assert.deepEqual(reports(from), [{ ...five, nextAt: 1_798_383_661_177, status: 'completed' }]);
  const answers = turns(await h.records()).filter(frame => frame.type === 'control_response').map(frame => frame.response);
  assert.deepEqual(answers, [1, 2].map(turn => ({ subtype: 'success', request_id: `stop-${turn}`, response: {} })));
  const event = agentEvent(s.events.find(item => item.type === 'background_task'), 'session');
  assert.equal(event?.type === 'background' && event.task.nextAt, 1_798_450_200_000);
  await s.close();
});

test('a step registers no timers; a Claude that refuses to is a session as before', testOptions, async t => {
  const h = await environment(t, '', '', '', '', 'refuse');
  const s = await h.launch();
  assert.equal((await h.records()).filter(row => row.kind === 'initialize').length, 1);
  await s.runtime.prompt('hello');
  await s.event('agent_settled');
  await s.close();
  const log = join(h.root, 'step.jsonl');
  const step = await h.launch(undefined, undefined, undefined, { kind: 'step', env: { PF_WI_ID: 'wi', CLAUDE_FIXTURE_LOG: log } });
  await step.close();
  const kinds = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line).kind);
  assert.ok(kinds.includes('thinking'));
  assert.ok(!kinds.includes('initialize'));
});

test('a background Bash or Monitor is reported as background work while it runs; a foreground Bash is not', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('background shell');
  await s.event('agent_settled');
  const tasks = () => s.events.filter(event => event.type === 'background_task')
    .map(({ taskId, kind, label, status, toolCallId, startedAt }) => ({ taskId, kind, label, status, toolCallId, started: typeof startedAt === 'number' }));
  assert.deepEqual(tasks(), [
    { taskId: 'shell-build', kind: 'bash', label: 'npm run build', status: 'running', toolCallId: 'toolu_bg_bash', started: true },
    { taskId: 'shell-monitor', kind: 'monitor', label: '盯构建日志', status: 'running', toolCallId: 'toolu_monitor', started: true },
    { taskId: 'shell-build', kind: 'bash', label: 'npm run build', status: 'completed', toolCallId: 'toolu_bg_bash', started: true },
  ]);
  const from = s.events.length;
  await s.runtime.prompt('background shell done');
  await s.event('agent_settled', from);
  assert.deepEqual(tasks().at(-1), { taskId: 'shell-monitor', kind: 'monitor', label: '盯构建日志', status: 'stopped', toolCallId: 'toolu_monitor', started: true });
  assert.equal(agentEvent(s.events.findLast(event => event.type === 'background_task'), 'session')?.type, 'background');
  await s.close();
});

test('a background Agent outlives its turn: background work with a transcript while it runs, its card told how it ended', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('background agent late');
  await s.event('agent_settled');
  const from = s.events.length;
  await s.event('agent_settled', from);
  const agentTasks = s.events.filter(event => event.type === 'background_task' && event.kind === 'agent')
    .map(({ taskId, label, status, toolCallId, detail, startedAt }) => ({ taskId, label, status, toolCallId, detail, started: typeof startedAt === 'number' }));
  assert.deepEqual(agentTasks, [
    { taskId: 'a0f1e2d3c4b5a6978', label: '夜间复核', status: 'running', toolCallId: 'toolu_late', detail: 'transcript', started: true },
    { taskId: 'a0f1e2d3c4b5a6978', label: '夜间复核', status: 'completed', toolCallId: 'toolu_late', detail: 'transcript', started: true },
  ]);
  const updates = s.events.filter(event => event.type === 'subagent_update' && event.toolCallId === 'toolu_late').map(event => event.agent);
  assert.deepEqual(updates.at(-1), {
    status: 'completed', toolCount: 3, tools: [{ name: 'Read', args: { file_path: 'build.log' }, status: 'success' }],
    result: '复核完成：没有问题', background: true, agentId: 'a0f1e2d3c4b5a6978',
  });
  assert.ok(s.events.indexOf(s.events.findLast(event => event.type === 'subagent_update')!) > from);
  assert.equal(agentEvent(s.events.find(event => event.type === 'background_task' && event.kind === 'agent'), 'session')?.type, 'background');
  await s.close();
});

test('a background Agent SendMessage wakes after it ended runs again as itself: its card, its label, its task', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('background agent resumed');
  await s.event('agent_settled');
  await s.event('agent_settled', s.events.length);
  const sent = s.events.length;
  await s.runtime.prompt('send message resume');
  await s.event('agent_settled', sent);
  await s.event('agent_settled', s.events.findLastIndex(event => event.type === 'agent_settled') + 1);
  const agentTasks = s.events.filter(event => event.type === 'background_task' && event.kind === 'agent')
    .map(({ taskId, label, status, toolCallId }) => ({ taskId, label, status, toolCallId }));
  const task = { taskId: 'ab1c2d3e4f5a6b7c8', label: 'B1 SELFHOST plan lane', toolCallId: 'toolu_orig' };
  assert.deepEqual(agentTasks, [
    { ...task, status: 'running' }, { ...task, status: 'completed' }, { ...task, status: 'running' }, { ...task, status: 'completed' },
  ]);
  assert.deepEqual(s.events.filter(event => event.type === 'subagent_update' && event.toolCallId !== 'toolu_orig'), []);
  const updates = s.events.slice(sent).filter(event => event.type === 'subagent_update').map(event => event.agent);
  assert.equal(updates[0].status, 'running');
  assert.equal(updates[0].result, undefined);
  assert.ok(updates.some(update => update.status === 'running' && update.result === '再搜一下 TODO'));
  assert.deepEqual(updates.at(-1), {
    status: 'completed', toolCount: 3,
    tools: [{ name: 'Read', args: { file_path: 'plan.md' }, status: 'success' }, { name: 'Read', args: { file_path: 'plan.md' }, status: 'success' },
      { name: 'Grep', args: { pattern: 'TODO' }, status: 'success' }],
    result: '计划没有变化', background: true, agentId: 'ab1c2d3e4f5a6b7c8',
  });
  assert.ok(s.events.some(event => event.type === 'tool_execution_end' && event.toolCallId === 'toolu_send' && event.toolName === 'SendMessage'));
  await s.close();
});

test('an agent SendMessage wakes that this runtime never saw start reports as that agent, by its id, never as a SendMessage card', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('send message unknown');
  await s.event('agent_settled');
  await s.event('agent_settled', s.events.findLastIndex(event => event.type === 'agent_settled') + 1);
  const updates = s.events.filter(event => event.type === 'subagent_update');
  assert.ok(updates.length > 0);
  assert.deepEqual([...new Set(updates.map(event => `${event.toolCallId} ${event.toolName} ${event.agent.agentId}`))],
    ['toolu_send_unknown Agent ac9d8e7f6a5b4c3d2']);
  assert.deepEqual(updates.at(-1)!.agent, {
    status: 'completed', toolCount: 5, tools: [{ name: 'Read', args: { file_path: 'old.md' }, status: 'success' }],
    result: '旧的复核做完了', background: true, agentId: 'ac9d8e7f6a5b4c3d2',
  });
  const tasks = s.events.filter(event => event.type === 'background_task' && event.kind === 'agent').map(({ taskId, label, status }) => [taskId, label, status]);
  assert.deepEqual(tasks, [['ac9d8e7f6a5b4c3d2', '旧的复核', 'running'], ['ac9d8e7f6a5b4c3d2', '旧的复核', 'completed']]);
  await s.close();
});

test('SendMessage to an agent still running reports on that agent; to no agent it is an ordinary tool call: never a sub-agent card', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('send message running');
  await s.event('agent_settled');
  await s.event('agent_settled', s.events.findLastIndex(event => event.type === 'agent_settled') + 1);
  const sends = ['toolu_send_running', 'toolu_send_nobody'];
  assert.deepEqual(s.events.filter(event => event.type === 'subagent_update' && (event.toolName !== 'Agent' || sends.includes(event.toolCallId))), []);
  for (const id of sends) assert.ok(s.events.some(event => event.type === 'tool_execution_end' && event.toolCallId === id && event.toolName === 'SendMessage'), id);
  assert.deepEqual([...new Set(s.events.filter(event => event.type === 'background_task').map(event => `${event.taskId} ${event.label} ${event.toolCallId}`))],
    ['ad1e2f3a4b5c6d7e8 长任务 toolu_run']);
  const updates = s.events.filter(event => event.type === 'subagent_update' && event.toolCallId === 'toolu_run').map(event => event.agent);
  assert.ok(updates.some(agent => agent.tools.some((tool: { name: string; args?: { file_path?: string } }) => tool.args?.file_path === 'queued.md')));
  assert.equal(updates.at(-1).status, 'completed');
  await s.close();
});

test('background work Claude drops from its level of live tasks ends there, with no end of its own', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('background shell level');
  await s.event('agent_settled');
  const deadline = Date.now() + 3000;
  const ends = () => s.events.filter(event => event.type === 'background_task' && event.taskId === 'shell-level' && event.status !== 'running');
  while (!ends().length && Date.now() < deadline) await pause(10);
  assert.deepEqual(ends().map(({ status, kind, label }) => ({ status, kind, label })), [{ status: 'stopped', kind: 'bash', label: 'make watch' }]);
  await s.close();
});

test('a Claude background command reads its output and stops through its control requests', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('background shell output');
  await s.event('agent_settled');
  assert.deepEqual(await s.runtime.taskOutput!('shell-out'), { output: 'listening on :8080\nGET / 200\n', totalBytes: 9000, truncated: true });
  await assert.rejects(s.runtime.taskOutput!('shell-none'), /No task shell-none/);
  await s.runtime.stopTask!('shell-out');
  const end = await s.event('background_task', s.events.findLastIndex(event => event.type === 'background_task' && event.status === 'running') + 1);
  assert.deepEqual({ taskId: end.taskId, status: end.status }, { taskId: 'shell-out', status: 'stopped' });
  await assert.rejects(s.runtime.stopTask!('shell-out'), /No running task shell-out/);
  await s.close();
});

test('a foreground Claude sub-agent moves to the background through its control request; the turn goes on without it', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  await s.runtime.prompt('foreground agent');
  const deadline = Date.now() + 3000;
  const card = () => s.events.findLast(event => event.type === 'subagent_update' && event.toolCallId === 'toolu_fg')?.agent;
  while (card()?.agentId !== 'af0e1d2c3b4a59687' && Date.now() < deadline) await pause(5);
  assert.deepEqual([card()?.status, card()?.background], ['running', undefined]);
  assert.equal(await s.runtime.backgroundAgent!('toolu_none'), false);
  assert.equal(await s.runtime.backgroundAgent!('toolu_fg'), true);
  await s.event('agent_settled');
  assert.equal(card()?.background, true);
  const task = s.events.find(event => event.type === 'background_task' && event.taskId === 'af0e1d2c3b4a59687');
  assert.deepEqual([task?.kind, task?.status, task?.toolCallId], ['agent', 'running', 'toolu_fg']);
  const asked = turns(await h.records()).filter(frame => frame.type === 'control_request').map(frame => frame.request);
  assert.deepEqual(asked, [{ subtype: 'background_tasks', tool_use_id: 'toolu_none' }, { subtype: 'background_tasks', tool_use_id: 'toolu_fg' }]);
  await s.close();
});

test('a turn Claude starts by itself after background work ended runs as a workstation turn, opened by its notices', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('background wake');
  await s.event('agent_settled');
  const from = s.events.length;
  const start = await s.event('agent_start', from);
  const at = s.events.indexOf(start);
  await s.event('agent_settled', at);
  const turn = s.events.slice(at);
  const notices = turn.filter(event => event.type === 'message_end' && event.message.role === 'custom').map(event => event.message);
  assert.deepEqual(notices.map(({ customType, content, display }) => ({ customType, content, display })), [
    { customType: 'polyforge.bg-task-notification', display: true,
      content: [{ type: 'text', text: notices[0].content[0].text }] },
    { customType: 'polyforge.subagent-notification', display: true,
      content: [{ type: 'text', text: 'Background agent `wake-agent` completed: 复核日志' }] },
  ]);
  assert.match(notices[0].content[0].text, /^Background task `wake-bash` completed\ncommand: sleep 30 && echo done · duration \d+\.\ds$/);
  assert.ok(notices.every(notice => typeof notice.timestamp === 'number'));
  assert.deepEqual(notices.map(notice => projectNotice(notice)?.source), ['background_task', 'subagent']);
  const order = turn.map(event => event.type === 'message_end' ? `message_end:${event.message.role}` : event.type)
    .filter(type => ['agent_start', 'message_end:custom', 'message_end:assistant', 'agent_settled'].includes(type));
  assert.deepEqual(order, ['agent_start', 'message_end:custom', 'message_end:custom', 'message_end:assistant', 'agent_settled']);
  const reply = turn.find(event => event.type === 'message_end' && event.message.role === 'assistant');
  assert.deepEqual(reply?.message.content, [{ type: 'text', text: '后台任务跑完了，输出是：done' }]);
  assert.equal(turn.find(event => event.type === 'agent_settled')?.aborted, false);
  assert.equal(agentEvent(start, 'session')?.type, 'started');
  assert.equal(agentEvent(turn.find(event => event.message?.role === 'custom'), 'session'), undefined);
  const next = s.events.length;
  await s.runtime.prompt('hello');
  await s.event('agent_settled', next);
  assert.equal(s.events.slice(next).filter(event => event.message?.role === 'custom').length, 0);
  await s.close();
});

test('only the main session\'s background work is reported; an agent waiting on its own work has not ended; an end comes once', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('background noise');
  await s.event('agent_settled');
  const from = s.events.length;
  const waited = await s.event('agent_start', from);
  const waitedEnd = await s.event('agent_settled', s.events.indexOf(waited));
  const marks = s.events.slice(s.events.indexOf(waited), s.events.indexOf(waitedEnd)).filter(event => event.type === 'message_end'
    && event.message.role === 'custom').map(event => projectNotice(event.message));
  assert.deepEqual(marks, [{ role: 'notice', source: 'wake', content: [{ type: 'text', text: '自行开始的一轮' }] }]);
  const start = await s.event('agent_start', s.events.indexOf(waitedEnd));
  await s.event('agent_settled', s.events.indexOf(start));
  assert.deepEqual(s.events.filter(event => event.type === 'background_task' && event.taskId === 'sub-bash'), []);
  const agentEnds = s.events.filter(event => event.type === 'background_task' && event.taskId === 'noise-agent' && event.status !== 'running');
  assert.deepEqual(agentEnds.map(event => event.status), ['completed']);
  const cards = s.events.filter(event => event.type === 'subagent_update' && event.toolCallId === 'toolu_noise_agent').map(event => event.agent.status);
  assert.equal(cards.indexOf('completed'), cards.length - 1);
  const notices = s.events.slice(s.events.indexOf(start)).filter(event => event.type === 'message_end' && event.message.role === 'custom')
    .map(event => event.message.content[0].text.replace(/ · duration \d+\.\ds$/, ''));
  assert.deepEqual(notices, ['Background agent `noise-agent` completed: 复核', 'Background task `noise-bash` completed\ncommand: make check']);
  await s.close();
});

test('a background agent waiting on its own background commands says so, with each command\'s state; it runs again, then ends', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('subagent waiting');
  await s.event('agent_settled');
  const deadline = Date.now() + 3_000;
  const reports = () => s.events.filter(event => event.type === 'background_task' && event.taskId === 'wait-agent');
  while (!reports().some(event => event.status === 'completed') && Date.now() < deadline) await pause(10);
  const waiting = reports().map(event => event.waiting && { tasks: event.waiting.tasks.map((task: Frame) => [task.taskId, task.label, task.status]) });
  assert.deepEqual(waiting.filter(Boolean), [
    { tasks: [['wait-g2', '跑 G2', 'running'], ['wait-g3', 'run-g.sh G3', 'running']] },
    { tasks: [['wait-g2', '跑 G2', 'completed'], ['wait-g3', 'run-g.sh G3', 'running']] },
    { tasks: [['wait-g2', '跑 G2', 'completed'], ['wait-g3', 'run-g.sh G3', 'failed']] },
  ]);
  const states = reports().map(event => `${event.status}${event.waiting ? ':waiting' : ''}`);
  assert.deepEqual(states, ['running', 'running:waiting', 'running:waiting', 'running:waiting', 'running', 'completed']);
  for (const event of reports().filter(item => item.waiting)) assert.ok(Number.isSafeInteger(event.waiting.since));
  assert.deepEqual(s.events.filter(event => event.type === 'background_task' && String(event.taskId).startsWith('wait-g')), []);
  const notices = s.events.filter(event => event.type === 'message_end' && event.message.role === 'custom').map(event => event.message.content[0].text);
  assert.ok(notices.every(text => !text.includes('wait-g')), notices.join('\n'));
  await s.close();
});

test('a background agent stopped as it waits on its own commands ends then, once', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('subagent waiting stopped');
  const reports = () => s.events.filter(event => event.type === 'background_task' && event.taskId === 'wait-agent').map(event => event.status);
  const deadline = Date.now() + 3_000;
  while (!reports().includes('stopped') && Date.now() < deadline) await pause(10);
  await pause(50);
  assert.deepEqual(reports(), ['running', 'running', 'stopped']);
  const cards = s.events.filter(event => event.type === 'subagent_update' && event.toolCallId === 'toolu_wait_agent').map(event => event.agent.status);
  assert.equal(cards.indexOf('stopped'), cards.length - 1);
  await s.close();
});

test('a compaction leaves a notice row where a round of the turn starts', testOptions, async t => {
  const s = await (await environment(t)).launch();
  await s.runtime.prompt('compact boundary');
  await s.event('agent_settled');
  const notices = s.events.filter(event => event.type === 'message_end' && event.message.role === 'custom').map(event => projectNotice(event.message));
  assert.deepEqual(notices, [{ role: 'notice', source: 'compaction', content: [{ type: 'text', text: '上下文已压缩' }] }]);
  await s.close();
});

test('a turn Claude starts by itself refuses a steer with a typed reason, writing nothing', testOptions, async t => {
  const env = await environment(t);
  const s = await env.launch();
  await s.runtime.prompt('background wake held');
  await s.event('agent_settled');
  const from = s.events.length;
  const start = await s.event('agent_start', from);
  const sent = async () => turns(await env.records()).filter(frame => frame.type === 'user').length;
  const written = await sent();
  await assert.rejects(s.runtime.deliver!('顺便看下日志', 'steer'),
    (error: unknown) => error instanceof DeliveryRefused && error.reason === 'claude-self-started');
  assert.equal(await sent(), written);
  assert.equal(s.events.some(event => event.type === 'agent_settled' && s.events.indexOf(event) > s.events.indexOf(start)), false);
  await s.event('agent_settled', s.events.indexOf(start));
  await s.close();
});

test('a delayed Claude start notifies only when steerable and keeps formal, brief and ordinary order', testOptions, async t => {
  const h = await environment(t, '', '', '', '1');
  await mkdir(join(h.root, 'service'), { recursive: true });
  const service = sessions({ state: join(h.root, 'service'), workspace: h.cwd, adapters: { claude, pi: claude } });
  const owner = { kind: 'user' } as const;
  const { id } = await service.start(owner, { harness: 'claude', cwd: h.cwd, profile: { kind: 'step', env: {
    CLAUDE_FIXTURE_LOG: process.env.PF_STATION_CLAUDE_FIXTURE_LOG!, CLAUDE_FIXTURE_DELAYED: '1' } } });
  t.after(() => service.stop(owner, { id }));
  await service.deliver(owner, { id, text: 'FORMAL_578' });
  const early = await service.admit({ id, text: 'BRIEF_578', mode: 'steer', source: 'agent', sendId: 'brief' });
  assert.equal(early.outcome, 'refused');
  assert.equal((early as { reason?: string }).reason, 'claude-steer-not-ready');
  let retries = 0;
  const accepted = new Promise<string>(resolve => {
    const stop = service.onAvailable(id, 'agent', () => {
      retries++;
      void Promise.resolve(service.admit({ id, text: 'BRIEF_578', mode: 'steer', source: 'agent', sendId: 'brief' })).then(async result => {
        if (result.outcome !== 'accepted') return;
        stop();
        const ordinary = await service.admit({ id, text: 'ORDINARY_578', mode: 'steer', source: 'agent', sendId: 'ordinary' });
        resolve(ordinary.outcome);
      });
    }, false, true);
  });
  assert.equal(await accepted, 'accepted');
  assert.equal(retries, 1);
  await pause(120);
  const texts = turns(await h.records()).filter(frame => frame.type === 'user')
    .map(frame => Array.isArray(frame.message.content) ? frame.message.content[0].text : frame.message.content);
  assert.deepEqual(texts, ['FORMAL_578', 'BRIEF_578', 'ORDINARY_578']);
});

test('a steer before Claude has taken the prompt in is a typed refusal that writes nothing', testOptions, async t => {
  const env = await environment(t);
  const s = await env.launch();
  await s.runtime.prompt('approve');
  const dialog = await s.event('extension_ui_request');
  const sent = async () => turns(await env.records()).filter(frame => frame.type === 'user').length;
  const written = await sent();
  await assert.rejects(s.runtime.deliver!('顺便看下日志', 'steer'),
    (error: unknown) => error instanceof DeliveryRefused && error.reason === 'claude-steer-not-ready');
  assert.equal(await sent(), written);
  await s.answer(dialog, { confirmed: true });
  await s.event('agent_settled');
  await s.close();
});

test('a process group the station may not signal falls back to the child and never takes the service down', { timeout: 15_000 }, async t => {
  const env = await environment(t);
  const s = await env.launch();
  await s.runtime.prompt('linger');
  await s.event('agent_settled');
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => { uncaught.push(error); };
  const kill = process.kill;
  const restore = () => {
    process.kill = kill;
    process.off('uncaughtException', onUncaught);
  };
  t.after(restore);
  process.on('uncaughtException', onUncaught);
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid < 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    return kill.call(process, pid, signal);
  }) as typeof process.kill;
  s.runtime.close();
  const exited = await Promise.race([s.exit.then(() => true), pause(6000).then(() => false)]);
  restore();
  if (!exited) for (const row of await env.records()) if (row.kind === 'launch') kill.call(process, row.pid, 'SIGKILL');
  assert.deepEqual(uncaught.map(String), []);
  assert.ok(exited, 'Claude did not exit after close');
});

async function usageSession(t: TestContext, mode = '') {
  const previous = process.env.PF_STATION_CLAUDE_FIXTURE_USAGE;
  process.env.PF_STATION_CLAUDE_FIXTURE_USAGE = mode;
  t.after(() => {
    if (previous === undefined) delete process.env.PF_STATION_CLAUDE_FIXTURE_USAGE;
    else process.env.PF_STATION_CLAUDE_FIXTURE_USAGE = previous;
  });
  const h = await environment(t);
  const s = await h.launch();
  const usage = () => s.events.filter(event => event.type === 'context_usage');
  const reports = async (count: number, wait = 3000) => {
    const deadline = Date.now() + wait;
    while (usage().length < count && Date.now() < deadline) await pause(5);
    assert.equal(usage().length, count, JSON.stringify(usage()));
    return usage();
  };
  return { h, s, reports };
}

const fixtureCategories = [
  { id: 'system_prompt', name: 'System prompt', tokens: 7105, kind: 'used' },
  { id: 'system_tools', name: 'System tools', tokens: 11317, kind: 'used' },
  { id: 'system_tools_deferred', name: 'System tools (deferred)', tokens: 11946, kind: 'deferred' },
  { id: 'memory_files', name: 'Memory files', tokens: 1793, kind: 'used' },
  { id: 'free_space', name: 'Free space', tokens: 177823, kind: 'free' },
];
const fixtureTotals = (turns: number) => ({ input: 100 * turns, output: 50 * turns, cacheRead: 3000 * turns, cacheWrite: 2000 * turns, cost: 0.00945 * turns });

test('each result reports session totals, then the summary breakdown and auto-compaction threshold', testOptions, async t => {
  const { h, s, reports } = await usageSession(t);
  await s.runtime.prompt('hello');
  await s.event('agent_settled');
  let from = s.events.length;
  await s.runtime.prompt('usage stats');
  await s.event('agent_settled', from);
  const [settled, breakdown] = await reports(2);
  const order = s.events.slice(from).map(event => event.type);
  assert.ok(order.indexOf('context_usage') < order.indexOf('agent_settled'));
  assert.deepEqual(settled, { type: 'context_usage', usedTokens: 5150, contextWindow: 200000,
    stats: { model: 'fixture-model', totals: fixtureTotals(1) } });
  assert.deepEqual(breakdown, { type: 'context_usage', usedTokens: 5150, contextWindow: 200000,
    stats: { model: 'fixture-model', autoCompact: 167000, categories: fixtureCategories, totals: fixtureTotals(1) } });
  assert.doesNotMatch(JSON.stringify(s.events), /fixture-home|promptBorder/);
  const asked = turns(await h.records()).filter(frame => frame.type === 'control_request');
  assert.deepEqual(asked.map(frame => frame.request), [{ subtype: 'get_context_usage', detail: 'summary' }]);

  from = s.events.length;
  await s.runtime.prompt('usage stats');
  await s.event('agent_settled', from);
  const second = await reports(4);
  for (const report of second.slice(2)) {
    assert.deepEqual(report.stats, { model: 'fixture-model', autoCompact: 167000, categories: fixtureCategories, totals: fixtureTotals(2) });
  }
  from = s.events.length;
  await s.runtime.prompt('error');
  await s.event('agent_settled', from);
  const third = await reports(6);
  assert.deepEqual(third.slice(4).map(report => report.stats.totals), [fixtureTotals(2), fixtureTotals(2)]);
  await s.close();
});

test('a reply Claude makes up itself (an API error) changes neither the model, the Effort nor the context usage', testOptions, async t => {
  const { s, reports } = await usageSession(t, 'error');
  await s.runtime.configure!({ model: { id: 'opus' } });
  await s.runtime.configure!({ effort: 'high' });
  let from = s.events.length;
  await s.runtime.prompt('usage stats');
  await s.event('agent_settled', from);
  const [, before] = await reports(2);
  assert.equal(before.usedTokens, 5150);
  from = s.events.length;
  await s.runtime.prompt('synthetic');
  await s.event('agent_settled', from);
  const after = (await reports(4)).slice(2);
  assert.deepEqual(after.map(report => [report.usedTokens, report.stats.model]), [[5150, 'fixture-opus'], [5150, 'fixture-opus']]);
  assert.deepEqual(s.runtime.options!(), { model: { id: 'fixture-opus' }, effort: 'high', busy: false });
  await s.close();
});

for (const mode of ['error', 'silent']) {
  test(`a breakdown request that ${mode === 'error' ? 'is refused' : 'gets no answer'} only leaves the breakdown out`, { timeout: 15_000 }, async t => {
    const { s, reports } = await usageSession(t, mode);
    await s.runtime.prompt('usage stats');
    assert.deepEqual(await s.event('agent_settled'), { type: 'agent_settled', aborted: false });
    assert.equal(s.events.some(event => event.type === 'prompt_error'), false);
    const [first, second] = await reports(2, 7000);
    assert.deepEqual(first, second);
    assert.deepEqual(second.stats, { model: 'fixture-model', totals: fixtureTotals(1) });
    const from = s.events.length;
    await s.runtime.prompt('hello');
    assert.deepEqual(await s.event('agent_settled', from), { type: 'agent_settled', aborted: false });
    await s.close();
  });
}

test('host approval writes a scoped native decision only after an explicit answer', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  await s.runtime.prompt('approve');
  let dialog = await s.event('extension_ui_request');
  assert.equal(agentEvent(dialog, h.id)?.type, 'dialog');
  assert.deepEqual([dialog.title, dialog.message, dialog.always], ['claude 请求使用 Read', 'fixture.txt', '本会话都允许']);
  await assert.rejects(s.runtime.prompt('not accepted while busy'), /processing/);
  assert.equal(turns(await h.records()).length, 1);
  await s.answer(dialog, { confirmed: true, always: true, updatedInput: { file_path: 'not-the-request' } });
  await assert.rejects(s.answer(dialog, { confirmed: true }), /no longer pending/);
  await s.event('agent_settled');
  assert.equal((await s.event('extension_ui_closed')).id, dialog.id);

  let from = s.events.length;
  await s.runtime.prompt('suppress');
  dialog = await s.event('extension_ui_request', from);
  assert.equal(dialog.always, undefined);
  await s.answer(dialog, { confirmed: true });
  await s.event('agent_settled', from);

  from = s.events.length;
  await s.runtime.prompt('unsafe-suggestion');
  dialog = await s.event('extension_ui_request', from);
  assert.equal(dialog.always, undefined);
  await s.answer(dialog, { confirmed: false });
  await s.event('agent_settled', from);
  const replies = turns(await h.records()).filter(frame => frame.type === 'control_response').map(frame => frame.response);
  assert.deepEqual(replies, [
    { subtype: 'success', request_id: 'native-1', response: {
      behavior: 'allow', updatedInput: { file_path: 'fixture.txt' }, toolUseID: 'tool-1', decisionClassification: 'user_permanent',
      updatedPermissions: [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Read', ruleContent: 'fixture.txt' }], destination: 'session' },
        { type: 'addDirectories', directories: ['/extra'], destination: 'session' }],
    } },
    { subtype: 'success', request_id: 'native-2', response: {
      behavior: 'allow', updatedInput: { file_path: 'fixture.txt' }, toolUseID: 'tool-2', decisionClassification: 'user_temporary',
    } },
    { subtype: 'success', request_id: 'native-3', response: {
      behavior: 'deny', message: 'The user denied this in Workstation', toolUseID: 'tool-3', decisionClassification: 'user_reject',
    } },
  ]);
});

test('an approval carries the whole command, its description and its reason, without the start of the command twice', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  const command = `cat > check.py <<'PY'\n${'print("a  line of the script")\n'.repeat(120)}PY\npython3 check.py`;
  assert.ok(command.length > 3000);
  const unsure = "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal. Read the command.";
  const other = 'Dangerous rm operation on critical path: /';
  const cards = [
    [{ description: `cat > check.py <<'PY' print("a line of the script") print("a…`, decision_reason: unsure },
      'Claude Code 看不准这条命令，不能排除它会删东西。请看清命令再决定，看不懂就拒绝。'],
    [{ description: '跑单元测试', decision_reason: other }, `跑单元测试\n${other}`],
    [{ description: command.replace(/\s+/g, ' ') }, undefined],
  ] as const;
  for (const [extra, note] of cards) {
    const from = s.events.length;
    await s.runtime.prompt(`tool ${JSON.stringify({ tool_name: 'Bash', input: { command }, ...extra })}`);
    const { method, title, message, ...card } = await s.event('extension_ui_request', from);
    assert.deepEqual([method, title, message, card.note, card.always], ['confirm', 'claude 请求使用 Bash', command, note, undefined]);
    await s.answer({ id: card.id }, { confirmed: false });
    await s.event('agent_settled', from);
  }
});

test('an approval of another tool shows all its arguments, a command among them', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  const input = { host: 'prod-db-1', command: 'systemctl restart app' };
  await s.runtime.prompt(`tool ${JSON.stringify({ tool_name: 'mcp__ssh__exec', input })}`);
  assert.equal((await s.event('extension_ui_request')).message, JSON.stringify(input));
});

test('confirm offers the whole session only for rules, not when a suggestion adds a directory', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch(presets.ask);
  const rules = { type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'npm run *' }], destination: 'localSettings' };
  const directories = { type: 'addDirectories', directories: ['/extra'], destination: 'session' };
  for (const [permission_suggestions, always] of [[[rules], '本会话都允许'], [[rules, directories], undefined], [[directories], undefined]] as const) {
    const from = s.events.length;
    await s.runtime.prompt(`tool ${JSON.stringify({ tool_name: 'Bash', input: { command: 'npm run check' }, permission_suggestions })}`);
    const card = await s.event('extension_ui_request', from);
    assert.equal(card.always, always);
    await s.answer(card, { confirmed: true, ...(always && { always: true }) });
    await s.event('agent_settled', from);
  }
  const [first] = turns(await h.records()).filter(frame => frame.type === 'control_response').map(frame => frame.response.response);
  assert.deepEqual(first.updatedPermissions, [{ ...rules, destination: 'session' }]);
});

test('allowing once a call the session could be allowed gives Claude no rule', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  await s.runtime.prompt('approve');
  const card = await s.event('extension_ui_request');
  assert.equal(card.always, '本会话都允许');
  await s.answer(card, { confirmed: true });
  await s.event('agent_settled');
  const { response } = turns(await h.records()).find(frame => frame.type === 'control_response')!.response;
  assert.deepEqual([response.behavior, response.decisionClassification, 'updatedPermissions' in response], ['allow', 'user_temporary', false]);
});

test('AskUserQuestion asks all its questions in one request and hands back one answer for each', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  await s.runtime.prompt('question');
  const { method, questions, ...asked } = await s.event('extension_ui_request');
  assert.equal(method, 'questions');
  assert.deepEqual(questions, [
    { question: 'Pick one?', header: 'Choice', options: [{ label: 'A', description: 'Alpha' }] },
    { question: 'Pick several?', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
    { question: 'Custom choice?', options: [{ label: 'Z' }] },
  ]);
  assert.ok(asked.expiresAt > Date.now());
  await s.answer(asked, { answers: ['A', 'X, Y', 'W'] });
  await s.event('agent_settled');
  await assert.rejects(s.answer(asked, { answers: ['A', 'X', 'W'] }), /no longer pending/);
  const replies = turns(await h.records());
  assert.equal(replies.length, 2);
  assert.equal(replies[1].response.response.behavior, 'allow');
  assert.deepEqual(replies[1].response.response.updatedInput.answers, { 'Pick one?': 'A', 'Pick several?': 'X, Y', 'Custom choice?': 'W' });
  assert.deepEqual(s.events.filter(event => event.type === 'extension_ui_request').length, 1);
  assert.deepEqual(s.events.filter(event => event.type === 'extension_ui_closed').map(event => event.id), [asked.id]);
});

test('cancelling the questions refuses the whole ask', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  await s.runtime.prompt('question');
  await s.answer(await s.event('extension_ui_request'), { cancelled: true });
  await s.event('agent_settled');
  const { response } = turns(await h.records())[1].response;
  assert.deepEqual([response.behavior, response.message], ['deny', 'The user denied this in Workstation']);
});

test('withdrawal and interrupt close requests without sending a permission decision', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  await s.runtime.abort();
  await s.runtime.prompt('withdraw');
  const withdrawn = await s.event('extension_ui_request');
  await s.event('agent_settled');
  assert.equal((await s.event('extension_ui_closed')).id, withdrawn.id);
  await assert.rejects(s.answer(withdrawn, { confirmed: true }), /no longer pending/);
  const from = s.events.length;
  await s.runtime.prompt('approve');
  const interrupted = await s.event('extension_ui_request', from);
  await s.runtime.abort();
  await assert.rejects(s.answer(interrupted, { confirmed: true }), /no longer pending/);
  assert.equal((await s.event('agent_settled', from)).aborted, true);
  assert.equal((await s.event('extension_ui_closed', from)).id, interrupted.id);
  assert.equal(s.events.some(event => event.type === 'prompt_error'), false);
  assert.deepEqual(turns(await h.records()).map(frame => frame.type), ['user', 'user', 'control_request']);
});

test('an expired host approval denies even before its timeout callback runs', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  await s.runtime.prompt('approve');
  const dialog = await s.event('extension_ui_request');
  const clock = t.mock.method(Date, 'now', () => dialog.expiresAt);
  try {
    await assert.rejects(s.answer(dialog, { confirmed: true }), /expired/);
  } finally {
    clock.mock.restore();
  }
  await s.event('agent_settled');
  assert.equal((await s.event('extension_ui_closed')).id, dialog.id);
  const { response } = turns(await h.records())[1];
  assert.equal(response.response.behavior, 'deny');
  assert.match(response.response.message, /permission timeout/);
});

test('an approval nobody answers is denied and its dialog closes at the deadline', testOptions, async t => {
  const h = await environment(t);
  const s = await h.launch();
  const timers = t.mock.method(globalThis, 'setTimeout');
  await s.runtime.prompt('approve');
  const dialog = await s.event('extension_ui_request');
  timers.mock.calls.find(call => call.arguments[1] === 30 * 60_000)!.arguments[0]();
  assert.equal((await s.event('extension_ui_closed')).id, dialog.id);
  await s.event('agent_settled');
  assert.match(turns(await h.records())[1].response.response.message, /permission timeout/);
});

test('reports native result and process errors, rejects a missing binary', testOptions, async t => {
  const h = await environment(t);
  process.env.PF_STATION_CLAUDE = join(h.root, 'missing');
  assert.equal(await claude.available(), false);
  await assert.rejects(h.launch(), /not found/);
  process.env.PF_STATION_CLAUDE = h.executable;
  assert.equal(await claude.available(), true);
  const s = await h.launch();
  await s.runtime.prompt('error');
  assert.equal((await s.event('prompt_error')).errorMessage, 'fixture result error');
  await s.event('agent_settled');
  await s.runtime.prompt('exit');
  assert.equal((await s.exit)?.message, 'Claude exited (17)');
});

test('a used-up allowance says when it resets until then; another 429, or one after that, does not', testOptions, async t => {
  const h = claudeAccounts(t);
  await h.use('default');
  const { promise: exit, resolve: onExit } = Promise.withResolvers<Error | undefined>();
  const events: Frame[] = [];
  const runtime = await createClaudeAdapter(() => h.binary, h.state).start({ id: randomUUID(), cwd: h.workspace, stateDir: h.state, access: undefined,
    onEvent: event => events.push(event), onExit });
  later(t, () => { runtime.close(); return exit; });
  const ask = async () => {
    const from = events.length;
    await runtime.prompt('hello');
    await h.until('the end', () => events.slice(from).some(event => event.type === 'agent_settled'));
    return events.slice(from).filter(event => event.type === 'prompt_error').map(event => event.resetsAt);
  };
  const reset = Math.ceil(Date.now() / 1000) * 1000 + 3_600_000;
  h.limit('login of default', reset);
  assert.deepEqual(await ask(), [reset]);
  assert.deepEqual(await ask(), [reset], 'told once, kept for the next refusal');
  h.lift();
  assert.deepEqual(await ask(), []);
  h.limit('login of default');
  assert.deepEqual(await ask(), [undefined]);
  h.limit('login of default', reset);
  assert.deepEqual(await ask(), [reset]);
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 3_700_000);
  assert.deepEqual(await ask(), [undefined]);
});

test('Claude\'s commands come from initialize before a session runs, and from the names each init frame lists once it does', testOptions, async t => {
  const h = await environment(t);
  const described = await claude.commands!(h.cwd);
  assert.deepEqual(described, [
    { name: 'review', description: 'Review a pull request', source: 'command' },
    { name: 'deep-research', description: 'Deep research harness', source: 'command' },
    { name: 'retired', description: 'Only the report names it', source: 'command' },
    { name: 'doctor', description: 'Health-check the Claude Code setup', source: 'command' },
  ]);
  const session = await h.launch();
  assert.equal(await session.runtime.commands!(), undefined);
  await session.runtime.prompt('hello');
  await session.event('agent_settled');
  assert.deepEqual(await session.runtime.commands!(), [
    { name: 'review', source: 'command' }, { name: 'deep-research', source: 'skill' }, { name: 'release-notes', source: 'command' },
  ]);
  await session.close();
});

test("the list of agents goes between the rules and the agent's prompt", testOptions, async t => {
  const h = await environment(t), agents = [{ id: 'coder', name: '写代码', note: '按要求改代码' }], step = { kind: 'step' as const, env: { PF_WI_ID: 'wi', CLAUDE_FIXTURE_LOG: join(h.root, 'step.jsonl') } };
  for (const dispatch of [undefined, undefined, step]) {
    const live = await h.launch(undefined, undefined, undefined, dispatch, '只看不改。', agents);
    await live.runtime.prompt('hello');
    await live.event('agent_settled');
    await live.close();
  }
  const given = (rows: Frame[]) => rows.filter(row => row.kind === 'launch').map(({ args }) => [args.includes('--resume'), args.includes('--append-system-prompt') && args[args.indexOf('--append-system-prompt') + 1]]);
  const rules = sessionRules(undefined, '只看不改。', undefined, agents);
  assert.deepEqual(given(await h.records()), [[false, rules], [true, rules]]);
  const [args] = (await readFile(join(h.root, 'step.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'launch').map(row => row.args);
  assert.ok(!JSON.stringify(args).includes('`coder`'));
});

test('a Claude turn ending with stop_reason max_tokens records a truncation notice and marks settlement truncated', testOptions, async t => {
  const h = await environment(t);
  const live = await h.launch();
  const fromCut = live.events.length;
  await live.runtime.prompt('max-tokens');
  await live.event('agent_settled');
  const cut = live.events.slice(fromCut);
  assert.deepEqual(cut.filter(event => event.type === 'prompt_error'), []);
  assert.deepEqual(
    cut.filter(event => event.type === 'message_end' && (event.message as Record<string, unknown> | undefined)?.role === 'custom')
      .map(event => (event.message as Record<string, unknown>).content),
    [[{ type: 'text', text: '没做完：输出到上限被截断。说一声「继续」就接着做。' }]],
  );
  assert.equal(cut.find(event => event.type === 'agent_settled')?.truncated, true);

  const fromRecovered = live.events.length;
  await live.runtime.prompt('max-tokens-recovered');
  await live.event('agent_settled', fromRecovered);
  const recovered = live.events.slice(fromRecovered);
  assert.deepEqual(
    recovered.filter(event => event.type === 'message_end' && (event.message as Record<string, unknown> | undefined)?.role === 'assistant')
      .flatMap(event => ((event.message as Record<string, unknown>).content as { type: string; text?: string }[]))
      .filter(block => block.type === 'text')
      .map(block => block.text),
    ['补全了'],
  );
  assert.deepEqual(recovered.filter(event => event.type === 'message_end' && (event.message as Record<string, unknown> | undefined)?.role === 'custom'), []);
  assert.equal(recovered.find(event => event.type === 'agent_settled')?.truncated, undefined);
  await live.close();
});

test('close signals the process group when the main Claude process has exited while a child still holds stdout open', testOptions, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-claude-group-'));
  const cwd = join(root, 'work');
  const stateDir = join(root, 'state');
  const fakeBin = join(root, 'claude-exit-holder.mjs');
  const holderPidFile = join(root, 'holder.pid');
  const mainPidFile = join(root, 'main.pid');
  const sigFile = join(root, 'signals.txt');
  let holderPid: number | undefined;
  t.after(async () => {
    if (holderPid !== undefined) {
      try { process.kill(holderPid, 'SIGKILL'); } catch {}
    }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(cwd);
  await mkdir(stateDir);
  const holderScript = [
    `import { appendFileSync, writeFileSync } from 'node:fs';`,
    `process.on('SIGTERM', () => { appendFileSync(${JSON.stringify(sigFile)}, 'SIGTERM\\n'); });`,
    `writeFileSync(${JSON.stringify(holderPidFile)}, String(process.pid));`,
    `setInterval(() => { try { process.stdout.write('\\n'); } catch {} }, 5);`,
  ].join('\n');
  const mainScript = [
    `#!${process.execPath}`,
    `import { spawn } from 'node:child_process';`,
    `import { existsSync, writeFileSync } from 'node:fs';`,
    `import { createInterface } from 'node:readline';`,
    `const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });`,
    `for await (const line of rl) {`,
    `  const frame = JSON.parse(line);`,
    `  if (frame.type === 'control_request') {`,
    `    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } }) + '\\n');`,
    `  } else if (frame.type === 'user') {`,
    `    spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(holderScript)}], { stdio: ['ignore', 'inherit', 'ignore'] });`,
    `    while (!existsSync(${JSON.stringify(holderPidFile)})) await new Promise(r => setTimeout(r, 10));`,
    `    writeFileSync(${JSON.stringify(mainPidFile)}, String(process.pid));`,
    `    process.exit(0);`,
    `  }`,
    `}`,
  ].join('\n');
  await writeFile(fakeBin, mainScript, { mode: 0o700 });
  let onExitCalled = false;
  const { promise: exited, resolve: onExit } = Promise.withResolvers<Error | undefined>();
  const runtime = await createClaudeAdapter(() => fakeBin, stateDir).start({
    id: randomUUID(), cwd, stateDir, access: undefined,
    onEvent() {},
    onExit(error) {
      onExitCalled = true;
      onExit(error);
    },
  });
  await runtime.prompt('trigger');
  const readPid = async (file: string) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try { return Number(await readFile(file, 'utf8')); } catch {}
      await pause(10);
    }
    assert.fail(`missing pid file ${file}`);
  };
  holderPid = await readPid(holderPidFile);
  const mainPid = await readPid(mainPidFile);
  const goneDeadline = Date.now() + 3000;
  while (Date.now() < goneDeadline) {
    try { process.kill(mainPid, 0); } catch { break; }
    await pause(10);
  }
  await pause(50);
  assert.equal(onExitCalled, false);
  await runtime.close();
  await exited;
  assert.equal(await readFile(sigFile, 'utf8'), 'SIGTERM\n');
  assert.throws(() => process.kill(holderPid!, 0), { code: 'ESRCH' });
});
