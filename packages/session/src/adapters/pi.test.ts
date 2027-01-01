import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { compilePiSession, normalize, presets } from '../access/index.ts';
import type { Access } from '../access/index.ts';
import { projectNotice } from '../store.ts';
import type { PiExtensions } from '../pi-extensions.ts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { createPiAdapter, pi } from './pi.ts';
import { SESSION_RULES, WORKFLOW_RULES, sessionRules } from './session-rules.ts';
import { DeliveryRefused } from './types.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-rpc-fixture-'));
  const binary = join(dir, 'pi');
  await copyFile(new URL('./fixtures/pi.mjs', import.meta.url), `${binary}.mjs`);
  await chmod(`${binary}.mjs`, 0o700);
  const old = new Map<string, string | undefined>([['PF_STATION_PI_FIXTURE_ARGS', process.env.PF_STATION_PI_FIXTURE_ARGS]]);
  for (const [key, value] of Object.entries({
    PF_STATION_PI: `${binary}.mjs`, PF_STATION_PASSWORD: 'station-fixture-secret', PI_WEB_PASSWORD: 'web-fixture-secret',
    POLYFORGE_DATA_DIR: join(dir, 'pf data'),
  })) {
    old.set(key, process.env[key]);
    process.env[key] = value;
  }
  later(t, async () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const cwd = join(dir, 'work');
  const stateDir = join(dir, 'state');
  await mkdir(cwd);
  await mkdir(stateDir);
  const events: Record<string, unknown>[] = [];
  const exit = Promise.withResolvers<Error | undefined>();
  const input = { id: randomUUID(), cwd, stateDir, access: undefined, onEvent: (event: Record<string, unknown>) => events.push(event), onExit: exit.resolve };
  return { dir, events, exit: exit.promise, input };
}

const agents = [{ id: 'coder', name: '写代码', note: '按要求改代码' }];

test('a step reports a real Pi exit before the first command, not a failed spawn', async t => {
  const { dir, input } = await fixture(t);
  const binary = join(dir, 'fakepi');
  const exits: string[] = [];
  const adapter = createPiAdapter(() => binary);
  const launch = () => adapter.start({ ...input, dispatch: {
    kind: 'step', env: {}, onStartupExit: cause => exits.push(cause),
  }, onExit: () => assert.fail('no ready runtime') });
  await assert.rejects(launch());
  assert.deepEqual(exits, []);
  await writeFile(binary, '#!/bin/sh\nexit 7\n', { mode: 0o700 });
  await assert.rejects(launch());
  assert.deepEqual(exits, ['exit_other']);
  await writeFile(binary, '#!/bin/sh\necho "rate limit" >&2\nexit 7\n');
  await assert.rejects(launch());
  assert.deepEqual(exits, ['exit_other', 'rate_limited']);
});

test('without a permission profile Pi runs natively: skills load, the shell tool and the Bundle extensions are on, config directory variables stay out', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const log = join(dir, 'args.jsonl');
  const env = { PF_STATION_PI_FIXTURE_ARGS: log, PI_CODING_AGENT_DIR: join(dir, 'stale agent'), CLAUDE_CONFIG_DIR: join(dir, 'stale claude') };
  const old = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  later(t, () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const runtime = await pi.start(input);
  runtime.close();
  assert.equal(await exit, undefined);
  const launches = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const bundled = fileURLToPath(new URL('../pi-extensions/', import.meta.url));
  assert.deepEqual(launches, [{ args: ['--mode', 'rpc', '--session-dir', input.stateDir, '--session-id', input.id,
    '--offline', '--no-approve', '--no-mcp', '--no-prompt-templates',
    '--tools', `${baseTools},bg_run,bg_status,bg_output,bg_stop,Agent,steer_subagent,get_subagent_result`,
    '--append-system-prompt', SESSION_RULES,
    '-e', join(bundled, 'bg-tasks', 'index.ts'), '-e', join(bundled, 'subagents', 'index.ts')],
  configDirs: [] }]);
});

test('a workflow session appends the workflow contract notice beside the host session rules, an agent\'s session its prompt, in one argument', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const log = join(dir, 'args.jsonl');
  const old = process.env.PF_STATION_PI_FIXTURE_ARGS;
  process.env.PF_STATION_PI_FIXTURE_ARGS = log;
  later(t, () => {
    if (old === undefined) delete process.env.PF_STATION_PI_FIXTURE_ARGS;
    else process.env.PF_STATION_PI_FIXTURE_ARGS = old;
  });
  const runtime = await pi.start({ ...input, kind: 'workflow' });
  runtime.close();
  assert.equal(await exit, undefined);
  (await pi.start({ ...input, agentPrompt: '只看不改。' })).close();
  const launches = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line).args as string[]);
  const appended = launches.map(args => {
    const at = args.indexOf('--append-system-prompt');
    assert.equal(args.lastIndexOf('--append-system-prompt'), at);
    return args[at + 1]!;
  });
  assert.deepEqual(appended, [sessionRules('workflow'), sessionRules(undefined, '只看不改。')]);
  assert.ok(appended[0]!.includes(SESSION_RULES) && appended[0]!.includes(WORKFLOW_RULES));
});

test('端口 (PORTS): a native Pi carries its session id in PF_STATION_SESSION for what its tools start', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const marker = join(dir, 'marker.txt');
  const old = process.env.PF_STATION_PI_FIXTURE_MARKER;
  process.env.PF_STATION_PI_FIXTURE_MARKER = marker;
  later(t, () => {
    if (old === undefined) delete process.env.PF_STATION_PI_FIXTURE_MARKER;
    else process.env.PF_STATION_PI_FIXTURE_MARKER = old;
  });
  const runtime = await pi.start(input);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.equal((await readFile(marker, 'utf8')).trim().split('\n').at(-1), input.id);
});

test('Pi runs on the node PATH finds (the owner\'s), never the station\'s own; its tools see ~/.local/bin first', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const shimmed = join(dir, 'other-node');
  await mkdir(shimmed);
  await writeFile(join(shimmed, 'node'), `#!/bin/sh\nPF_TEST_OWNER_NODE=1 exec ${process.execPath} "$@"\n`, { mode: 0o700 });
  const env = { HOME: join(dir, 'home'), PATH: `${shimmed}:${process.env.PATH}`, XDG_CONFIG_HOME: join(dir, 'pf config') };
  const old = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  later(t, () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const launches = await wrappedFixture(dir, `appendFileSync(${JSON.stringify(join(dir, 'runtime.jsonl'))}, JSON.stringify({
  owner: process.env.PF_TEST_OWNER_NODE, PATH: process.env.PATH, NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE }) + '\\n');`);
  const runtime = await createPiAdapter(undefined, { launch: async () => undefined, startFailed: async () => false,
    status: async () => ({ state: 'enabled' }) }).start(input);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.equal((await launches()).length, 1);
  const [seen] = (await readFile(join(dir, 'runtime.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(seen.owner, '1');
  const userBin = join(process.env.HOME || homedir(), '.local', 'bin');
  assert.equal(seen.PATH, [userBin, ...process.env.PATH!.split(':').filter(entry => entry && entry !== userBin)].join(':'));
  assert.equal(seen.NODE_COMPILE_CACHE, join(dir, 'pf data', 'cells', 'default', 'node-compile-cache'));
});

const extensionArgs = ['-e', '/bundle/station/pi-extensions/bg-tasks/index.ts', '-e', '/bundle/station/pi-extensions/subagents/index.ts'];
const nativeArgs = (input: { id: string; stateDir: string }, tools: string, extensions: string[] = [], mcp = false) => ['--mode', 'rpc',
  '--session-dir', input.stateDir, '--session-id', input.id, '--offline', '--no-approve', ...(mcp ? [] : ['--no-mcp']), '--no-prompt-templates',
  '--tools', tools, '--append-system-prompt', SESSION_RULES, ...extensions];
const baseTools = 'read,bash,grep,find,ls,edit,write,ask_question';

function checkedExtensions(failed: unknown[] = [], ours = true): PiExtensions {
  return {
    launch: async () => ({ args: extensionArgs, tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop', 'Agent'] }),
    startFailed: async (_binary, error) => { failed.push(error); return ours; },
    status: async () => ({ state: 'enabled' }),
  };
}

async function wrappedFixture(dir: string, prelude: string) {
  const log = join(dir, 'args.jsonl');
  const wrapper = join(dir, 'wrapped-pi.mjs');
  await writeFile(wrapper, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
${prelude}
await import(${JSON.stringify(new URL('./fixtures/pi.mjs', import.meta.url).href)});
`, { mode: 0o700 });
  Object.assign(process.env, { PF_STATION_PI: wrapper, PF_STATION_PI_FIXTURE_ARGS: log });
  return async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line).args as string[]);
}

test('设置 › Harness › 环境变量: a Pi the host starts carries the owner\'s variables over the station\'s own', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const old = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = 'http://station-proxy.example.test:1';
  later(t, () => {
    if (old === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = old;
  });
  const seenLog = join(dir, 'variables.jsonl');
  const launches = await wrappedFixture(dir, `appendFileSync(${JSON.stringify(seenLog)}, JSON.stringify({
  HTTPS_PROXY: process.env.HTTPS_PROXY, OWN_FLAG: process.env.OWN_FLAG }) + '\\n');`);
  let variables: Record<string, string> = { OWN_FLAG: 'first' };
  const adapter = createPiAdapter(undefined, { launch: async () => undefined, startFailed: async () => false,
    status: async () => ({ state: 'enabled' }) }, undefined, () => ({ ...variables, HTTPS_PROXY: 'http://owner-proxy.example.test:3128' }));
  const first = await adapter.start(input);
  first.close();
  assert.equal(await exit, undefined);
  variables = { OWN_FLAG: 'second' };
  const second = await adapter.start({ ...input, onExit: () => {} });
  second.close();
  await setImmediate();
  assert.equal((await launches()).length >= 1, true);
  const seen = (await readFile(seenLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(seen[0], { HTTPS_PROXY: 'http://owner-proxy.example.test:3128', OWN_FLAG: 'first' });
  assert.equal(seen[1]?.OWN_FLAG, 'second');
});

test('a native session loads the checked Bundle extensions with -e, allows their tools and keeps their handshakes out of its events', { timeout: 5_000 }, async t => {
  const { dir, events, exit, input } = await fixture(t);
  const launches = await wrappedFixture(dir, `if (args.includes('-e')) for (const polyforgeExtension of ['bg-tasks', 'subagents']) {
  process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: polyforgeExtension, method: 'notify',
    message: JSON.stringify({ polyforgeExtension, protocol: 1, version: '0.3.0' }) }) + '\\n');
}`);
  const runtime = await createPiAdapter(undefined, checkedExtensions()).start(input);
  later(t, () => runtime.close());
  await runtime.prompt('hello');
  assert.deepEqual(events.map(event => event.type), ['agent_start', 'message_end', 'agent_end', 'agent_settled', 'prompt_done']);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.deepEqual(await launches(), [nativeArgs(input, `${baseTools},bg_run,bg_status,bg_output,bg_stop,Agent`, extensionArgs)]);
});

test('Settings learns the extensions\' state from the adapter, for the Pi it would start', async () => {
  const asked: string[] = [];
  const extensions: PiExtensions = { ...checkedExtensions(),
    status: async binary => { asked.push(binary); return { state: 'degraded', reason: 'fixture' }; } };
  assert.deepEqual(await createPiAdapter(() => '/fixture/pi', extensions).extensionStatus?.(), { state: 'degraded', reason: 'fixture' });
  assert.equal(await createPiAdapter(() => undefined, extensions).extensionStatus?.(), undefined);
  assert.deepEqual(asked, ['/fixture/pi']);
});

const emit = (...events: object[]) => events.map(event => `process.stdout.write(${JSON.stringify(JSON.stringify(event))} + '\\n');`).join('\n');
const customEntry = (customType: string, data: Record<string, unknown>) => ({ type: 'entry_appended', entry: { type: 'custom', customType, data, id: 'e', parentId: null } });

test('the extensions\' entries become background tasks, and an Agent call\'s progress becomes its sub-agent', { timeout: 5_000 }, async t => {
  const { dir, events, input } = await fixture(t);
  const details = (status: string, background = false) => ({ kind: 'polyforge-subagent', agentId: 'agent-1', subagentType: 'explore',
    description: 'Scan the repo', background, status, toolCount: 1, tools: [{ name: 'read', status: 'success' }], startedAt: 1796122475000 });
  const call = { toolCallId: 'call-agent', toolName: 'Agent' }, launched = { ...call, toolCallId: 'call-bg-agent' };
  await wrappedFixture(dir, emit(
    customEntry('polyforge.bg-task', { id: 'task-1', command: 'npm test', status: 'running', startedAt: 1796122475000, toolCallId: 'call-bg',
      logPath: '/home/x/log', wrapperPid: 4242, wrapperStart: 1 }),
    customEntry('polyforge.subagent', { agentId: 'agent-2', description: 'Find callers', status: 'interrupted', startedAt: 1796122475000 }),
    customEntry('other.extension', { id: 'kept', status: 'running' }),
    { type: 'tool_execution_start', ...call, args: { description: 'Scan the repo', prompt: 'scan' } },
    { type: 'tool_execution_update', ...call, partialResult: { content: [{ type: 'text', text: 'reading' }], details: details('running') } },
    { type: 'tool_execution_end', ...launched, isError: false, result: { content: [{ type: 'text', text: 'Started' }], details: details('running', true) } },
    { type: 'extension_ui_request', id: 'progress', method: 'notify', message: JSON.stringify({ polyforgeAgent: launched.toolCallId, ...details('completed', true) }) },
    { type: 'tool_execution_end', ...call, isError: false, result: { content: [{ type: 'text', text: 'x'.repeat(20_000) }], details: details('completed') } },
  ));
  const runtime = await createPiAdapter(undefined, checkedExtensions()).start(input);
  later(t, () => runtime.close());
  const shape = (event: Record<string, unknown>) => event.type === 'subagent_update'
    ? `subagent_update:${(event.agent as { status: string }).status}` : String(event.type);
  assert.deepEqual(events.map(shape), ['background_task', 'background_task', 'tool_execution_start',
    'tool_execution_update', 'subagent_update:running', 'subagent_update:running', 'tool_execution_end', 'subagent_update:completed',
    'subagent_update:completed', 'tool_execution_end']);
  assert.deepEqual(events.slice(0, 2), [
    { type: 'background_task', status: 'running', toolCallId: 'call-bg', startedAt: 1796122475000, taskId: 'task-1', kind: 'bash',
      label: 'npm test', detail: 'output' },
    { type: 'background_task', status: 'failed', startedAt: 1796122475000, taskId: 'agent-2', kind: 'agent', label: 'Find callers',
      detail: 'transcript' },
  ]);
  assert.deepEqual(events[4], { type: 'subagent_update', ...call, agent: details('running') });
  assert.deepEqual(events[5], { type: 'subagent_update', ...launched, agent: details('running', true) });
  assert.deepEqual(events[7], { type: 'subagent_update', ...launched, agent: { polyforgeAgent: launched.toolCallId, ...details('completed', true) } });
  assert.equal(runtime.permissionsBusy?.(), true);
});

test('running background commands and sub-agents of the extensions hold the session against a retiring change', { timeout: 10_000 }, async t => {
  const { dir, input } = await fixture(t);
  const entry = (customType: string, data: Record<string, unknown>) =>
    JSON.stringify({ type: 'entry_appended', entry: { type: 'custom', customType, data, id: 'e', parentId: null } });
  const bg = (status: string, id = 'task-1') => entry('polyforge.bg-task', { id, status, command: 'npm test' });
  const agent = (status: string) => entry('polyforge.subagent', { agentId: 'task-1', status, description: 'Scan the repo' });
  for (const [lines, busy] of [
    [[bg('running')], true],
    [[bg('running'), bg('succeeded')], false],
    [[agent('running')], true],
    [[agent('running'), agent('completed')], false],
    [[bg('interrupted', 'task-2'), entry('polyforge.other', { id: 'task-3', status: 'running' })], false],
    [[bg('running'), agent('running'), bg('stopped')], true],
  ] as const) {
    await wrappedFixture(dir, lines.map(line => `process.stdout.write(${JSON.stringify(line)} + '\\n');`).join('\n'));
    const runtime = await createPiAdapter(undefined, checkedExtensions()).start(input);
    later(t, () => runtime.close());
    assert.equal(runtime.permissionsBusy?.(), busy, lines.join('\n'));
    runtime.close();
  }
});

const policyPath = '/bundle/station/pi-extensions/policy/index.ts';
async function policyFixture(dir: string) {
  const envLog = join(dir, 'policy-env.jsonl');
  const launches = await wrappedFixture(dir, `appendFileSync(${JSON.stringify(envLog)},
  JSON.stringify({ policy: process.env.PF_PI_POLICY ?? null }) + '\\n');`);
  const envs = async () => (await readFile(envLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { policy: string | null });
  return { launches, envs };
}

test('a soft point runs the native Pi under the policy extension: compiled tools, -e policy last, the policy in its environment', { timeout: 5_000 }, async t => {
  const { dir, events, exit, input } = await fixture(t);
  const { launches, envs } = await policyFixture(dir);
  const runtime = await createPiAdapter(undefined, checkedExtensions(), policyPath).start({ ...input, access: presets.guard });
  later(t, () => runtime.close());
  assert.deepEqual(runtime.access?.(), presets.guard);
  await runtime.prompt('hello');
  assert.deepEqual(events.map(event => event.type), ['agent_start', 'message_end', 'agent_end', 'agent_settled', 'prompt_done']);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.deepEqual(await launches(), [nativeArgs(input, `${baseTools},bg_run,bg_status,bg_output,bg_stop,Agent`, [...extensionArgs, '-e', policyPath])]);
  const [env] = await envs();
  assert.equal(env!.policy, JSON.stringify(compilePiSession(presets.guard, { cwd: input.cwd, readOnlyTools: ['bg_status', 'bg_output'] }).policy));
});

test('a soft point starts in a directory whose name holds parentheses or brackets: its write root is that path', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const { envs } = await policyFixture(dir);
  const cwd = join(dir, 'demo (2) [x]');
  await mkdir(cwd);
  const runtime = await createPiAdapter(undefined, checkedExtensions(), policyPath).start({ ...input, cwd, access: presets.guard });
  later(t, () => runtime.close());
  assert.deepEqual(runtime.access?.(), presets.guard);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.deepEqual(JSON.parse((await envs())[0]!.policy!).writeRoots, [cwd]);
});

test('a read-only soft point leaves edit and write out of --tools; without the Bundle extensions only the policy is loaded', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const { launches } = await policyFixture(dir);
  const none: PiExtensions = { launch: async () => undefined, startFailed: async () => false, status: async () => ({ state: 'enabled' }) };
  const access = normalize({ ...presets['allow-all'], files: 'read-only' });
  const runtime = await createPiAdapter(undefined, none, policyPath).start({ ...input, access });
  later(t, () => runtime.close());
  assert.deepEqual(runtime.access?.(), access);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.deepEqual(await launches(), [nativeArgs(input, 'read,bash,grep,find,ls,ask_question', ['-e', policyPath])]);
});

test('with MCP servers configured a native session leaves --no-mcp out and gets codemode; without servers, without network and as a step it stays as before', { timeout: 10_000 }, async t => {
  const { dir, input } = await fixture(t);
  const { launches } = await policyFixture(dir);
  const bundle = 'bg_run,bg_status,bg_output,bg_stop,Agent,steer_subagent,get_subagent_result';
  const extensions: PiExtensions = { ...checkedExtensions(), launch: async () => ({ args: extensionArgs, tools: bundle.split(',') }) };
  const launched = async (access: Access | undefined, hasMcp: boolean) => {
    const exit = Promise.withResolvers<Error | undefined>();
    const runtime = await createPiAdapter(undefined, extensions, policyPath, undefined, undefined, () => hasMcp)
      .start({ ...input, access, onExit: exit.resolve });
    runtime.close();
    assert.equal(await exit.promise, undefined);
    return (await launches()).at(-1);
  };
  const policy = [...extensionArgs, '-e', policyPath];
  assert.deepEqual(await launched(undefined, true), nativeArgs(input, `${baseTools},${bundle},codemode`, extensionArgs, true));
  assert.deepEqual(await launched(presets.ask, true), nativeArgs(input, `${baseTools},${bundle},codemode`, policy, true));
  assert.deepEqual(await launched(normalize({ ...presets['allow-all'], files: 'read-only' }), true),
    nativeArgs(input, `read,bash,grep,find,ls,ask_question,${bundle},codemode`, policy, true));
  assert.deepEqual(await launched(undefined, false), nativeArgs(input, `${baseTools},${bundle}`, extensionArgs));
  assert.deepEqual(await launched(normalize({ ...presets['allow-all'], network: 'off' }), true), nativeArgs(input, `${baseTools},${bundle}`, policy));

  const step = await createPiAdapter(undefined, extensions, policyPath, undefined, undefined, () => true)
    .start({ ...input, dispatch: { kind: 'step', env: {} } });
  later(t, () => step.close());
  const args = (await launches()).at(-1)!;
  assert.ok(args.includes('--no-mcp'));
  assert.ok(!args[args.indexOf('--tools') + 1]!.split(',').includes('codemode'));
});

test('a soft start that dies loading the policy or a Bundle extension is the session\'s failure: never a start without the policy', { timeout: 5_000 }, async t => {
  const { dir, input } = await fixture(t);
  const launches = await wrappedFixture(dir, `if (args.includes('-e')) {
  appendFileSync(log, JSON.stringify({ args }) + '\\n');
  process.stderr.write('Error: Failed to load extension "' + args[args.lastIndexOf('-e') + 1] + '": boom\\n');
  process.exit(1);
}`);
  const failed: unknown[] = [];
  await assert.rejects(createPiAdapter(undefined, checkedExtensions(failed, false), policyPath).start({ ...input, access: presets.ask }),
    /Failed to load extension "\/bundle\/station\/pi-extensions\/policy\/index\.ts": boom/);
  await assert.rejects(createPiAdapter(undefined, checkedExtensions(failed, true), policyPath).start({ ...input, access: presets.ask }),
    /Failed to load extension/);
  assert.equal(failed.length, 2);
  assert.equal((await launches()).length, 2);
});

test('a policy in the station\'s own environment never reaches a Pi: only a soft launch sets it', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const { envs } = await policyFixture(dir);
  const old = process.env.PF_PI_POLICY;
  Object.assign(process.env, { PF_PI_POLICY: '{"stale":true}' });
  later(t, () => {
    if (old === undefined) delete process.env.PF_PI_POLICY; else process.env.PF_PI_POLICY = old;
  });
  const runtime = await createPiAdapter(undefined, checkedExtensions(), policyPath).start(input);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.deepEqual(await envs(), [{ policy: null }]);
});

test('every point can start on this host, none without Pi but 全部放行', { timeout: 10_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-soft-capability-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'pi');
  await writeFile(binary, `#!/bin/sh\nprintf '%s\\n' '1.4.0'\n`, { mode: 0o700 });
  const capability = await createPiAdapter(() => binary).accessCapability!(dir);
  for (const access of [presets['allow-all'], presets.ask, presets.guard, normalize({ ...presets['allow-all'], files: 'read-only', deny: ['push'] })]) {
    assert.equal(capability.refusal(access), undefined, JSON.stringify(access));
  }
  const missing = await createPiAdapter(() => undefined).accessCapability!(dir);
  assert.equal(missing.refusal(presets.ask), '需要已安装的 Pi 1.x（不低于 1.4.0）。');
  assert.equal(missing.refusal(presets['allow-all']), undefined);
});

test('a native start that dies loading a Bundle extension starts the same session once more without them', { timeout: 5_000 }, async t => {
  const { dir, events, exit, input } = await fixture(t);
  const launches = await wrappedFixture(dir, `if (args.includes('-e')) {
  appendFileSync(log, JSON.stringify({ args }) + '\\n');
  process.stderr.write('Error: Failed to load extension "' + args[args.indexOf('-e') + 1] + '": boom\\n');
  process.exit(1);
}`);
  const failed: unknown[] = [];
  const runtime = await createPiAdapter(undefined, checkedExtensions(failed)).start(input);
  later(t, () => runtime.close());
  await runtime.prompt('hello');
  assert.equal(events.at(-1)?.type, 'prompt_done');
  runtime.close();
  assert.equal(await exit, undefined);
  assert.deepEqual(await launches(), [nativeArgs(input, `${baseTools},bg_run,bg_status,bg_output,bg_stop,Agent`, extensionArgs),
    nativeArgs(input, baseTools)]);
  assert.equal(failed.length, 1);
  assert.match((failed[0] as Error).message, /^Pi RPC exited \(1\): Error: Failed to load extension "\/bundle\/station\/pi-extensions\/bg-tasks\/index\.ts": boom$/);

  const unowned: unknown[] = [];
  const silent = await createPiAdapter(undefined, checkedExtensions(unowned, false)).start(input);
  later(t, () => silent.close());
  silent.close();
  assert.equal(await exit, undefined);
  assert.equal(unowned.length, 1);
  assert.deepEqual((await launches()).slice(2), [nativeArgs(input, `${baseTools},bg_run,bg_status,bg_output,bg_stop,Agent`, extensionArgs),
    nativeArgs(input, baseTools)]);
});

test('a native start that dies without the extensions too stays the session\'s failure', { timeout: 5_000 }, async t => {
  const { dir, input } = await fixture(t);
  const launches = await wrappedFixture(dir, `appendFileSync(log, JSON.stringify({ args }) + '\\n');
process.exit(7);`);
  await assert.rejects(createPiAdapter(undefined, checkedExtensions()).start(input), /Pi RPC exited \(7\)/);
  assert.equal((await launches()).length, 2);
});

test('accepts a split UTF-8/CRLF stream, ignores unmatched responses, and settles a fast prompt once', { timeout: 5_000 }, async t => {
  const { events, exit, input } = await fixture(t);
  assert.equal(await pi.available(), true);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  assert.deepEqual(events, []);
  const prompt = '你好\u2028pi';
  await runtime.prompt(prompt);
  assert.deepEqual(events, [
    { type: 'agent_start' },
    { type: 'message_end', message: { role: 'user', content: prompt } },
    { type: 'agent_end' },
    { type: 'agent_settled', aborted: false },
    { type: 'prompt_done' },
  ]);
  runtime.close();
  runtime.close();
  assert.equal(await exit, undefined);
});

test('preserves native Pi execution order, IDs and error flags while bounding results', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  await runtime.prompt('tool sequence');

  const toolEvents = events.filter(event => String(event.type).startsWith('tool_execution_'));
  assert.deepEqual(toolEvents.map(event => [event.type, event.toolCallId, event.toolName, event.isError]), [
    ['tool_execution_start', 'pi-read-1', 'read', undefined],
    ['tool_execution_start', 'pi-read-2', 'read', undefined],
    ['tool_execution_update', 'pi-read-1', 'read', undefined],
    ['tool_execution_end', 'pi-read-2', 'read', true],
    ['tool_execution_end', 'pi-read-1', 'read', false],
    ['tool_execution_start', 'pi-incomplete', 'grep', undefined],
  ]);
  assert.deepEqual(toolEvents[0].args, { path: 'fixture-a.txt' });
  assert.deepEqual(toolEvents[3].result, { content: [{ type: 'text', text: 'not found' }] });
  for (const value of [toolEvents[2].partialResult, toolEvents[4].result]) {
    assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 8192);
    const { content: [{ text }] } = value as { content: [{ text: string }] };
    assert.ok(text.startsWith('🧰\n"') && text.endsWith('[tool output truncated]') && text.isWellFormed());
  }
  assert.deepEqual(events.slice(-2), [{ type: 'agent_settled', aborted: true }, { type: 'prompt_done', aborted: true }]);
});

test('a prompt\'s images and a tool result\'s go to the host to keep; the events carry their references, never the bytes', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const image = { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5xkAAAAASUVORK5CYII=', mimeType: 'image/png' } as const;
  const saved: unknown[] = [];
  const reference = (index: number) => ({ type: 'image', sha256: String(index).repeat(64), mimeType: 'image/png', size: 70 }) as const;
  const saveImage = (raw: unknown) => {
    saved.push(raw);
    return (raw as { mimeType: string }).mimeType === 'image/png' ? reference(saved.length) : { type: 'image' } as const;
  };
  const runtime = await pi.start({ ...input, saveImage });
  later(t, () => runtime.close());
  await runtime.prompt('image sequence', [image]);
  assert.deepEqual(saved, [{ mimeType: 'image/png', data: image.data }, { mimeType: 'image/png', data: image.data },
    { mimeType: 'image/svg+xml', data: 'PHN2Zy8+' }]);
  const users = events.filter(event => (event.message as { role?: string } | undefined)?.role === 'user');
  assert.deepEqual(users.map(event => [event.type, (event.message as { content: unknown }).content]), [
    ['message_start', [{ type: 'text', text: 'image sequence' }, { type: 'image' }]],
    ['message_end', [{ type: 'text', text: 'image sequence' }, reference(1)]],
  ]);
  const end = events.find(event => event.type === 'tool_execution_end');
  assert.deepEqual(end?.images, [reference(2)]);
  assert.deepEqual(end?.result, { content: [{ type: 'text', text: 'Read image file [image/png]' }, { type: 'image' }, { type: 'image' }] });
  assert.ok(!JSON.stringify(events).includes(image.data));

  const plain = await fixture(t);
  const bare = await pi.start(plain.input);
  later(t, () => bare.close());
  await bare.prompt('image sequence', [image]);
  const bareEnd = plain.events.find(event => event.type === 'tool_execution_end');
  assert.equal(bareEnd?.images, undefined);
  assert.deepEqual(plain.events.find(event => event.type === 'message_end')?.message,
    { role: 'user', content: [{ type: 'text', text: 'image sequence' }, { type: 'image' }] });
  assert.ok(!JSON.stringify(plain.events).includes(image.data));
});

test('forwards an applied edit patch, builds a write patch and reports context usage after a settled run', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  await runtime.prompt('edit sequence');
  const ends = events.filter(event => event.type === 'tool_execution_end');
  assert.deepEqual(ends.map(event => [event.toolCallId, event.diff]), [
    ['pi-edit-1', '--- notes.md\n+++ notes.md\n@@ -1,2 +1,2 @@\n # Notes\n-old line\n+new line\n'],
    ['pi-write-1', '@@\n+first\n+second'],
    ['pi-write-2', undefined],
  ]);
  await runtime.prompt('report usage');
  assert.deepEqual(runtime.options!().model, { id: 'pi-routed', provider: 'fixture' });
  const deadline = Date.now() + 2_000;
  while (!events.some(event => event.type === 'context_usage') && Date.now() < deadline) await setImmediate();
  assert.deepEqual(events.filter(event => event.type === 'context_usage'), [{ type: 'context_usage', usedTokens: 4321, contextWindow: 200000,
    stats: { model: 'fixture/pi-standard', totals: { input: 100, output: 50, cacheRead: 3000, cacheWrite: 2000, cost: 0.00945 } } }]);
});

test('a reply\'s frames stay small however long it grows: text deltas as Pi sends them, a call\'s arguments as a throttled size', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  await runtime.prompt('tool input stream');
  const deadline = Date.now() + 2_000;
  while (!events.some(event => event.type === 'agent_settled') && Date.now() < deadline) await setImmediate();
  const updates = events.filter(event => event.type === 'message_update');
  const of = (type: string) => updates.filter(event => (event.assistantMessageEvent as Record<string, unknown>).type === type);
  const texts = of('text_delta');
  assert.equal(texts.length, 200);
  assert.equal(JSON.stringify(texts.at(-1)).length, JSON.stringify(texts[0]).length);
  const calls = updates.filter(event => String((event.assistantMessageEvent as Record<string, unknown>).type).startsWith('toolcall_'));
  assert.ok(calls.length <= 3, `${calls.length} call frames`);
  assert.deepEqual(calls[0].assistantMessageEvent, { type: 'toolcall_start', contentIndex: 1, id: 'pi-stream-write', toolName: 'write' });
  assert.deepEqual(calls.at(-1)!.assistantMessageEvent, { type: 'toolcall_end', contentIndex: 1, id: 'pi-stream-write', toolName: 'write' });
  for (const frame of [...texts, ...calls]) assert.ok(JSON.stringify(frame).length < 400, `${JSON.stringify(frame).length} bytes`);
  assert.equal(((events.find(event => event.type === 'tool_execution_start')?.args as Record<string, string>).content).length, 20_000);
});

async function usageReports(t: TestContext, compaction: 'on' | 'off') {
  const setup = await fixture(t);
  const home = join(setup.dir, 'home');
  const env = { HOME: home, PF_STATION_PI_FIXTURE_COMPACTION: compaction };
  const old = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  later(t, () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const runtime = await pi.start(setup.input);
  later(t, () => runtime.close());
  const report = async () => {
    const before = setup.events.filter(event => event.type === 'context_usage').length;
    await runtime.prompt('report usage');
    const deadline = Date.now() + 2_000;
    let reports = setup.events.filter(event => event.type === 'context_usage');
    while (reports.length === before && Date.now() < deadline) {
      await setImmediate();
      reports = setup.events.filter(event => event.type === 'context_usage');
    }
    return (reports.at(-1)?.stats ?? {}) as Record<string, unknown>;
  };
  return { ...setup, home, report };
}

test('the auto-compaction threshold follows the reserve in Pi global settings; project compaction settings leave it out', { timeout: 5_000 }, async t => {
  const { home, input, report } = await usageReports(t, 'on');
  assert.equal((await report()).autoCompact, 200000 - 16384);
  const settings = join(home, '.pi', 'agent', 'settings.json');
  await mkdir(dirname(settings), { recursive: true });
  await writeFile(settings, JSON.stringify({ compaction: { reserveTokens: 20000 } }));
  assert.equal((await report()).autoCompact, 180000);
  await writeFile(settings, `\uFEFF${JSON.stringify({ compaction: { reserveTokens: 20000, modelOverrides: { 'fixture/pi-standard': { reserveTokens: 50000 } } } })}`);
  assert.equal((await report()).autoCompact, 150000);
  await writeFile(settings, '{ not json');
  assert.equal(Object.hasOwn(await report(), 'autoCompact'), false);
  await writeFile(settings, '{}');
  await mkdir(join(input.cwd, '.pi'));
  await writeFile(join(input.cwd, '.pi', 'settings.json'), JSON.stringify({ compaction: { enabled: true } }));
  const stats = await report();
  assert.equal(Object.hasOwn(stats, 'autoCompact'), false);
  assert.deepEqual(stats, { model: 'fixture/pi-standard', totals: { input: 100, output: 50, cacheRead: 3000, cacheWrite: 2000, cost: 0.00945 } });
});

test('Pi reporting auto-compaction off is reported as off, unless the project has compaction settings of its own', { timeout: 5_000 }, async t => {
  const { input, report } = await usageReports(t, 'off');
  assert.equal((await report()).autoCompact, false);
  await mkdir(join(input.cwd, '.pi'));
  await writeFile(join(input.cwd, '.pi', 'settings.json'), JSON.stringify({ compaction: { reserveTokens: 1000 } }));
  assert.equal(Object.hasOwn(await report(), 'autoCompact'), false);
  await writeFile(join(input.cwd, '.pi', 'settings.json'), '{ not json');
  assert.equal(Object.hasOwn(await report(), 'autoCompact'), false);
  await writeFile(join(input.cwd, '.pi', 'settings.json'), JSON.stringify({ defaultThinkingLevel: 'off' }));
  assert.equal((await report()).autoCompact, false);
});

test('reports a rejected prompt without mistaking it for a run', { timeout: 5_000 }, async t => {
  const { events, exit, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  await assert.rejects(runtime.prompt('refuse'), /fixture prompt refused/);
  assert.deepEqual(events, [
    { type: 'prompt_error', errorMessage: 'fixture prompt refused' },
    { type: 'prompt_done' },
  ]);
  runtime.close();
  assert.equal(await exit, undefined);
});

test('correlates concurrent delivery responses and leaves the prompt running after a refusal', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const queued = Promise.withResolvers<void>();
  const runtime = await pi.start({ ...input, onEvent(event) {
    input.onEvent(event);
    if (event.type === 'queue_update') queued.resolve();
  } });
  later(t, () => runtime.close());
  await assert.rejects(runtime.deliver!('steering', 'steer'), /not running/);
  await runtime.prompt('hold before agent_start');
  let acknowledged = false;
  const steer = runtime.deliver!('steering', 'steer', [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }]);
  void steer.then(() => { acknowledged = true; }, () => undefined);
  await queued.promise;
  await setImmediate();
  assert.equal(acknowledged, false);
  const followUp = runtime.deliver!('refused follow-up', 'followUp');
  await Promise.all([steer, assert.rejects(followUp, /fixture follow-up refused/)]);
  assert.deepEqual(events, [{ type: 'queue_update', steering: ['steering'], followUp: [] }]);
  await assert.rejects(runtime.prompt('duplicate'), /busy/);
  await runtime.abort();
  assert.deepEqual(events.slice(-2), [{ type: 'agent_settled', aborted: true }, { type: 'prompt_done', aborted: true }]);
});

test('does not assign a completed native run to a prompt submitted from its settlement listener', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const next = Promise.withResolvers<void>();
  const runtime = await pi.start({ ...input, onEvent(event) {
    input.onEvent(event);
    if (event.type === 'agent_settled' && event.aborted === false) {
      void runtime.prompt('hold before agent_start').then(next.resolve, next.reject);
    }
  } });
  later(t, () => runtime.close());
  await runtime.prompt('handled before native run');
  await next.promise;
  assert.deepEqual(events.map(event => event.type), ['prompt_done', 'agent_start', 'agent_end', 'agent_settled']);
  await assert.rejects(runtime.prompt('duplicate'), /busy/);
  await runtime.abort();
  assert.deepEqual(events.filter(event => event.type === 'prompt_done'), [
    { type: 'prompt_done' }, { type: 'prompt_done', aborted: true },
  ]);
});

test('preserves a normal settlement when abort races a pending prompt response', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  let stop: Promise<void> | undefined;
  const runtime = await pi.start({ ...input, onEvent(event) {
    input.onEvent(event);
    if (event.type === 'agent_start') stop = runtime.abort();
  } });
  later(t, () => runtime.close());
  await runtime.prompt('settle normally before abort');
  assert.ok(stop);
  await stop;
  assert.deepEqual(events.filter(event => event.type === 'prompt_done'), [{ type: 'prompt_done' }]);
});

test('rejects a wrong native state directory and a missing executable', { timeout: 5_000 }, async t => {
  const { dir, input } = await fixture(t);
  const wrong = join(dir, 'wrong');
  await mkdir(wrong);
  await assert.rejects(pi.start({ ...input, cwd: wrong }), /different session or session directory/);
  process.env.PF_STATION_PI = join(dir, 'absent');
  assert.equal(await pi.available(), false);
  await assert.rejects(pi.start(input), /ENOENT/);
});


for (const { prompt, error } of [
  { prompt: 'exit', error: /Pi RPC exited \(11\): fixture child failed/ },
  { prompt: 'malformed', error: /invalid JSONL/ },
]) {
  test(`rejects a pending prompt on child failure (${prompt})`, { timeout: 5_000 }, async t => {
    const { events, exit, input } = await fixture(t);
    const runtime = await pi.start(input);
    later(t, () => runtime.close());
    await assert.rejects(runtime.prompt(prompt), error);
    assert.match((await exit)?.message ?? '', error);
    assert.deepEqual(events, []);
    await assert.rejects(runtime.prompt('unreachable'), /closed/);
  });
}

test('a Pi session lists its extension commands and skills, never a prompt template', { timeout: 5_000 }, async t => {
  const { exit, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  assert.deepEqual(await runtime.commands!(), [
    { name: 'review', description: 'Review the working tree', source: 'extension' },
    { name: 'skill:polyforge', description: '把自然语言路由到 pf 动词', source: 'skill' },
  ]);
  runtime.close();
  assert.equal(await exit, undefined);
});

test('/compact is Pi\'s manual compaction with the rest of the line as its instructions; any other slash line is a prompt', { timeout: 5_000 }, async t => {
  const { dir, events, exit, input } = await fixture(t);
  const log = join(dir, 'args.jsonl');
  process.env.PF_STATION_PI_FIXTURE_ARGS = log;
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  const turn = async (text: string) => {
    const from = events.length;
    await runtime.prompt(text);
    const deadline = Date.now() + 3000;
    while (!events.slice(from).some(event => event.type === 'prompt_done')) {
      if (Date.now() > deadline) assert.fail(`the turn of ${JSON.stringify(text)} did not end: ${events.slice(from).map(event => event.type).join(', ')}`);
      await setImmediate();
    }
    return events.slice(from).map(event => event.type);
  };
  const compactedTurn = ['agent_start', 'compaction_start', 'compaction_end', 'message_end', 'prompt_done'];
  const first = events.length;
  assert.deepEqual(await turn('/compact'), compactedTurn);
  const notice = events.slice(first).find(event => event.type === 'message_end')?.message;
  assert.deepEqual(projectNotice(notice), { role: 'notice', source: 'compaction', content: [{ type: 'text', text: '上下文已压缩' }] });
  assert.deepEqual(await turn('  /compact  保留计划\n和待办 '), compactedTurn);
  const from = events.length;
  assert.deepEqual(await turn('/compact refuse'), ['agent_start', 'compaction_start', 'compaction_end', 'prompt_error', 'prompt_done']);
  assert.equal(events.slice(from).find(event => event.type === 'prompt_error')?.errorMessage, 'Nothing to compact (session too small)');
  assert.ok((await turn('/skill:polyforge 列出工单')).includes('agent_settled'));
  assert.ok(!(await turn('/compacted')).includes('compaction_start'));
  const compacted = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(row => 'compact' in row);
  assert.deepEqual(compacted, [{ compact: null }, { compact: '保留计划\n和待办' }, { compact: 'refuse' }]);
  runtime.close();
  assert.equal(await exit, undefined);
});

test('a compaction refuses a steer or follow-up by its reason, and a stop cancels it', { timeout: 5_000 }, async t => {
  const { events, exit, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  await runtime.prompt('/compact hold');
  const deadline = Date.now() + 3000;
  while (!events.some(event => event.type === 'compaction_start')) {
    if (Date.now() > deadline) assert.fail(`no compaction: ${events.map(event => event.type).join(', ')}`);
    await setImmediate();
  }
  for (const mode of ['steer', 'followUp'] as const) {
    await assert.rejects(runtime.deliver!('等压缩完再说', mode),
      (error: unknown) => error instanceof DeliveryRefused && error.reason === 'pi-compacting', mode);
  }
  await runtime.abort();
  while (!events.some(event => event.type === 'prompt_done')) {
    if (Date.now() > deadline) assert.fail(`the compaction did not end: ${events.map(event => event.type).join(', ')}`);
    await setImmediate();
  }
  assert.deepEqual(events.map(event => event.type), ['agent_start', 'compaction_start', 'queue_update', 'compaction_end', 'prompt_done']);
  assert.equal(events.at(-1)?.aborted, true);
  await assert.rejects(runtime.deliver!('idle', 'steer'), (error: unknown) => !(error instanceof DeliveryRefused) && /not running/.test(String(error)));
  runtime.close();
  assert.equal(await exit, undefined);
});

test("a compaction that ended without a new round leaves the session's options unlocked", { timeout: 5_000 }, async t => {
  const { events, exit, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  await runtime.prompt('/compact hold');
  const deadline = Date.now() + 3000;
  while (!events.some(event => event.type === 'compaction_start')) {
    if (Date.now() > deadline) assert.fail(`no compaction: ${events.map(event => event.type).join(', ')}`);
    await setImmediate();
  }
  await assert.rejects(runtime.configure!({ model: { provider: 'fixture', id: 'pi-fast' } }), /Pi session is busy/);
  assert.equal(runtime.options!().busy, true);
  await writeFile(join(input.cwd, '.fixture-compact-release'), '');
  while (!events.some(event => event.type === 'prompt_done')) {
    if (Date.now() > deadline) assert.fail(`the compaction did not end: ${events.map(event => event.type).join(', ')}`);
    await setImmediate();
  }
  assert.ok(!events.some(event => event.type === 'agent_settled'), 'no round may start');
  assert.equal(runtime.options!().busy, false);
  await runtime.configure!({ model: { provider: 'fixture', id: 'pi-fast' } });
  assert.deepEqual(runtime.options!().model, { provider: 'fixture', id: 'pi-fast' });
  runtime.close();
  assert.equal(await exit, undefined);
});

test("the list of agents goes between the rules and the agent's prompt", { timeout: 10_000 }, async t => {
  const { dir, input } = await fixture(t), log = join(dir, 'args.jsonl');
  process.env.PF_STATION_PI_FIXTURE_ARGS = log;
  const binary = join(dir, 'step'), session = { ...input, agentPrompt: '只看不改。', agents };
  for (let run = 0; run < 2; run++) (await pi.start(session)).close();
  await writeFile(binary, `#!/bin/sh\nprintf '%s\\n' "$@" > '${binary}.txt'\nexit 7\n`, { mode: 0o700 });
  await assert.rejects(createPiAdapter(() => binary).start({ ...session, dispatch: { kind: 'step', env: {} } }));
  const given = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line).args as string[]).map(args => args[args.indexOf('--append-system-prompt') + 1]);
  const rules = sessionRules(undefined, '只看不改。', undefined, agents);
  assert.deepEqual(given, [rules, rules]);
  const step = await readFile(`${binary}.txt`, 'utf8');
  assert.ok(step.includes('--session-id') && !step.includes('`coder`'));
});

test('a Pi turn ending with stopReason length records a truncation notice and marks settlement truncated', { timeout: 5_000 }, async t => {
  const { events, exit, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  const runTurn = async (text: string) => {
    const from = events.length;
    await runtime.prompt(text);
    const deadline = Date.now() + 3000;
    while (!events.slice(from).some(event => event.type === 'prompt_done')) {
      if (Date.now() > deadline) assert.fail(`turn ${text} did not settle`);
      await setImmediate();
    }
    return events.slice(from);
  };
  const cut = await runTurn('truncated');
  assert.deepEqual(cut.filter(event => event.type === 'prompt_error'), []);
  const notices = cut.filter(event => event.type === 'message_end').map(event => projectNotice(event.message)).filter(Boolean);
  assert.deepEqual(notices, [{ role: 'notice', source: 'error', content: [{ type: 'text', text: '没做完：输出到上限被截断。说一声「继续」就接着做。' }] }]);
  assert.equal(cut.find(event => event.type === 'agent_settled')?.truncated, true);
  assert.equal(cut.find(event => event.type === 'prompt_done')?.truncated, true);

  const recovered = await runTurn('truncated then done');
  assert.deepEqual(recovered.filter(event => event.type === 'message_end').map(event => projectNotice(event.message)).filter(Boolean), []);
  assert.equal(recovered.find(event => event.type === 'agent_settled')?.truncated, undefined);
  assert.equal(recovered.find(event => event.type === 'prompt_done')?.truncated, undefined);
  runtime.close();
  assert.equal(await exit, undefined);
});
