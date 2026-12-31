import assert from 'node:assert/strict';
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { candidateHarnesses, harnessFacts, isCandidateHarness } from '@polyforge/contract';
import { TokenRegistry } from '@polyforge/identity';
import { createAcpAdapter } from '../src/adapters/acp.ts';
import { ANTIGRAVITY_RULES, ASK_IN_REPLY_RULES, sessionRules } from '../src/adapters/session-rules.ts';
import type { RuntimeInput } from '../src/adapters/types.ts';
import { normalize, presets } from '../src/access/index.ts';
import {
  agyPermission, agySessionRefusal, agyStepRefusal, agyToolClass, antigravityPolicy,
} from '../src/access/antigravity.ts';
import {
  agyCatalogCleanup, antigravityFacts, antigravityDefaultMode, createAntigravityAdapter, createAntigravityRegistration,
} from '../src/harness/antigravity.ts';
import { AgyTaskParser, AgyTaskTranslator } from '../src/parse/agy-task.ts';
import { RecSink } from './parse/helpers.ts';
import { Tracker, judgeTask } from '../src/supervise/index.ts';
import { StreamParser, supportsUsage } from '../src/parse/usage.ts';
import { ContextReader } from '../src/sessionjsonl/contextusage.ts';
import { ExecRunner, Manager, Store, type RunSpec } from '../src/task/index.ts';
import { parseCandidate } from '../src/harness/index.ts';
import { later } from '../../../test/fixtures/teardown.ts';


const T = { timeout: 30_000 };
const noState = '/nonexistent-test-state';
const fixture = new URL('../src/adapters/fixtures/acp.mjs', import.meta.url);

async function tmp(t: TestContext, prefix = 'pf-agy-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  later(t, () => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function fakeAgy(t: TestContext, body: string): Promise<string> {
  const dir = await tmp(t, 'pf-agy-bin-');
  const bin = join(dir, 'agy');
  await writeFile(bin, '#!/bin/sh\n' + body, { mode: 0o755 });
  return bin;
}

async function acpFixture(t: TestContext) {
  const root = await tmp(t, 'pf-agy-acp-');
  const cwd = join(root, 'work'); const bin = join(root, 'acp.mjs'); const log = join(root, 'fixture.jsonl');
  await mkdir(cwd); await copyFile(fixture, bin); await chmod(bin, 0o755);
  return { root, cwd, bin, log };
}

type FixtureEntry = Record<string, any>;

async function fixtureEntries(log: string): Promise<FixtureEntry[]> {
  const text = await readFile(log, 'utf8').catch(() => '');
  return text.trim() ? text.trim().split('\n').map(line => JSON.parse(line) as FixtureEntry) : [];
}

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) assert.fail(`missing ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function saveEnv(t: TestContext, vars: Record<string, string | undefined>): void {
  const saved = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  later(t, () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

async function cleanupRun(log: string, what: string) {
  await waitFor(async () => (await fixtureEntries(log)).some(entry => entry.kind === 'cleanup'), what);
  const entries = await fixtureEntries(log);
  const launch = entries.find(entry => entry.kind === 'launch');
  const created = entries.filter(entry => entry.kind === 'send' && entry.pid === launch?.pid)
    .map(entry => entry.message?.result?.sessionId).find(id => typeof id === 'string');
  const cleanups = entries.filter(entry => entry.kind === 'cleanup');
  return { entries, launch, created, cleanups };
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

function spec(workDir: string, maxTokens = 1000, extra: Partial<RunSpec> = {}): RunSpec {
  return {
    candidate: { harness: 'antigravity' as never, model: 'gemini-test', effort: '' }, prompt: 'hello', maxTokens,
    taskID: 'task_0123456789abcdef', attempt: 1, workDir, scratchTaskDir: '', scratchRawDir: '',
    limits: {}, ...extra,
  };
}

function agyRunner(bin: string, facts = { ...harnessFacts, antigravity: antigravityFacts }): ExecRunner {
  return new ExecRunner({
    piBin: '', claudeConfigDir: '', state: '/nonexistent-test-state', piAgentDir: '', daemonID: 'd', socketPath: '', hub: 'default', agyBin: () => bin,
    facts: facts as never, tokens: new TokenRegistry(),
    baseEnv: () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/h' }),
  });
}

test('the public Antigravity facts keep task off; command/policy/default mode are registered', async t => {
  assert.deepEqual([...candidateHarnesses], ['pi', 'claude', 'antigravity', 'codex']);
  assert.equal(isCandidateHarness('antigravity'), true);
  assert.equal(harnessFacts.antigravity, antigravityFacts);
  assert.equal(antigravityFacts.command, 'agy');
  assert.equal(antigravityFacts.install, 'agy');
  assert.deepEqual(antigravityFacts.account, { signOut: true, ownerOnly: true, several: true });
  assert.equal(antigravityFacts.uses.task, false, 'task tool restriction stays closed');
  assert.equal(antigravityDefaultMode, 'default');
  const reg = createAntigravityRegistration(() => '/fake/agy', noState);
  assert.equal(reg.id, 'antigravity');
  assert.deepEqual(reg.args, ['acp']);
  assert.equal(reg.policy, antigravityPolicy);
  assert.equal(reg.adapter.available ? await reg.adapter.available() : false, true);
});

async function rulesGiven(t: TestContext) {
  const fx = await acpFixture(t);
  saveEnv(t, { S4_ACP_FIXTURE_LOG: fx.log });
  const adapter = createAntigravityAdapter(() => fx.bin, noState), step = { dispatch: { kind: 'step' as const, env: { S4_ACP_FIXTURE_LOG: fx.log }, access: { network: 'open' as const }, capsuleDir: fx.cwd } };
  return { step, given: async (state: string, over: Partial<RuntimeInput> = {}) => {
    const runtime = await adapter.start({ id: 'agy-rules', cwd: fx.cwd, stateDir: join(fx.root, state), access: presets['allow-all'],
      onEvent() {}, onExit() {}, ...over });
    await runtime.close();
    const { method, params } = (await fixtureEntries(fx.log)).findLast(entry => entry.kind === 'recv' && /^session\/(new|resume)$/.test(entry.message?.method))!.message;
    return [method, params._meta.antigravity.systemPrompt.append];
  } };
}

test("a session gets the session rules and its agent's prompt, a step its one line", T, async t => {
  const { step, given } = await rulesGiven(t);
  assert.deepEqual(await given('plain'), ['session/new', ANTIGRAVITY_RULES]);
  const agent = sessionRules(undefined, '只看不改', ANTIGRAVITY_RULES);
  assert.ok(agent.startsWith(ANTIGRAVITY_RULES) && agent.endsWith('\n只看不改') && !agent.includes('AskUserQuestion'));
  assert.deepEqual(await given('agent', { agentPrompt: '只看不改' }), ['session/new', agent]);
  assert.deepEqual(await given('agent', { agentPrompt: '只看不改' }), ['session/resume', agent]);
  assert.deepEqual(await given('step', step), ['session/new', 'Follow the instructions in the prompt.']);
});

test('a ticket butler, which can start no session, is not told to', T, async t => {
  const { given } = await rulesGiven(t);
  assert.deepEqual(await given('butler', { kind: 'butler' }), ['session/new', ASK_IN_REPLY_RULES]);
});

test("the list of agents goes between the rules and the agent's prompt", T, async t => {
  const { step, given } = await rulesGiven(t), agents = [{ id: 'coder', name: '写代码', note: '按要求改代码' }], input = { agentPrompt: '只看不改', agents };
  const rules = sessionRules(undefined, '只看不改', ANTIGRAVITY_RULES, agents);
  assert.deepEqual([await given('agent', input), await given('agent', input)], [['session/new', rules], ['session/resume', rules]]);
  assert.deepEqual(await given('step', { ...input, ...step }), ['session/new', 'Follow the instructions in the prompt.']);
});

test('access policy: network off refused for session and default Step; explicit open Step allowed; actions by command/path', () => {
  assert.match(agySessionRefusal(normalize({ network: 'off' })) ?? '', /network: off/);
  assert.equal(agySessionRefusal(presets.guard), undefined);
  assert.equal(agySessionRefusal(presets['allow-all']), undefined);
  assert.match(agyStepRefusal(undefined) ?? '', /network: off/);
  assert.match(agyStepRefusal({}) ?? '', /network: off/);
  assert.match(agyStepRefusal({ network: 'off' }) ?? '', /network: off/);
  assert.equal(agyStepRefusal({ network: 'open' }), undefined);

  const ctx = (access: Parameters<typeof agyPermission>[0]['access'], toolCall: Record<string, unknown>, extra = {}) => ({
    access, cwd: '/work/proj', toolCall, options: [], unattended: false, ...extra,
  });
  const guard = presets.guard;
  assert.equal(agyToolClass({ kind: 'execute' }), 'execute');
  assert.equal(agyPermission(ctx(normalize({ autonomy: 'ask' }), { kind: 'read', rawInput: { path: '/outside' } })), 'allow');
  assert.equal(agyPermission(ctx(guard, { kind: 'edit', rawInput: { path: '../outside.ts' } })), 'deny');
  assert.equal(agyPermission(ctx(guard, { kind: 'edit', rawInput: { path: 'src/a.ts' } })), 'allow');
  assert.equal(agyPermission(ctx(normalize({ files: 'read-only' }), { kind: 'write', rawInput: { path: 'a.ts' } })), 'deny');
  assert.equal(agyPermission(ctx(guard, { kind: 'execute', rawInput: { command: 'git push origin main' } })), 'confirm');
  assert.equal(agyPermission(ctx(normalize({ deny: ['push'] }), { kind: 'execute', rawInput: { command: 'cd app && git push' } })), 'deny');
  assert.equal(agyPermission(ctx(normalize({ autonomy: 'edits' }), { kind: 'execute', rawInput: { command: 'make' } })), 'confirm');
  assert.equal(agyPermission(ctx(normalize({ autonomy: 'edits' }), { kind: 'execute', rawInput: { command: 'make' } }, { unattended: true })), 'deny');
  assert.equal(agyPermission(ctx(guard, { kind: 'mystery' }, { unattended: true })), 'deny');
  assert.equal(agyPermission(ctx(guard, { kind: 'search_web' }, { access: normalize({ network: 'off' }) })), 'deny');
  const step = { kind: 'step' as const, step: { network: 'open' as const, files: 'workspace' as const, deny: ['push' as const] }, cwd: '/caps', unattended: true };
  assert.equal(agyPermission({ ...ctx(guard, { kind: 'execute', rawInput: { command: 'git push' } }), ...step }), 'deny');
  assert.equal(agyPermission({ ...ctx(guard, { kind: 'edit', rawInput: { path: '/escape' } }), ...step }), 'deny');
  assert.equal(agyPermission({ ...ctx(guard, { kind: 'execute', rawInput: { command: 'pf step' } }), ...step }), 'allow');
});

test('agy permission reads real tool fields and limits read-only Step writes to capsule artifacts', () => {
  const guard = presets.guard;
  const check = (kind: string, rawInput: Record<string, unknown>, files: 'workspace' | 'read-only' = 'workspace') =>
    agyPermission({ access: guard, step: { network: 'open', files }, cwd: '/caps', options: [], unattended: true,
      toolCall: { kind, rawInput } });
  assert.equal(check('execute', { CommandLine: 'pf step note' }), 'allow');
  assert.equal(check('edit', { Path: '/caps/artifacts/a.txt', Content: 'fixture' }), 'allow');
  assert.equal(check('edit', { path: 'artifacts/a.txt' }, 'read-only'), 'allow');
  assert.equal(check('edit', { Path: '/caps/artifacts/a.txt' }, 'read-only'), 'allow');
  assert.equal(check('edit', { path: 'repos/app/a.txt' }, 'read-only'), 'deny');
  assert.equal(check('edit', { Path: '/caps/repos/app/a.txt' }, 'read-only'), 'deny');
  assert.equal(check('edit', { path: '../outside.txt' }, 'read-only'), 'deny');
  assert.equal(check('edit', { path: '/outside.txt' }, 'read-only'), 'deny');
  assert.equal(agyPermission({ access: guard, step: { network: 'open', files: 'workspace', deny: ['push'] },
    cwd: '/caps', options: [], unattended: true, toolCall: { kind: 'execute', rawInput: { CommandLine: 'git push' } } }), 'deny');
  assert.equal(check('edit', { file: '/caps/a.txt', Path: '/outside.txt' }), 'deny');
  assert.equal(check('edit', { file: '/outside.txt', Path: '/caps/a.txt' }), 'allow');
  const session = (access: Parameters<typeof agyPermission>[0]['access'], rawInput: Record<string, unknown>, kind = 'edit') =>
    agyPermission({ access, cwd: '/caps', options: [], unattended: false, toolCall: { kind, rawInput } });
  assert.equal(session(normalize({ files: 'read-only' }), { Path: '/caps/artifacts/a.txt' }), 'deny');
  assert.equal(session(normalize({ network: 'off' }), {}, 'search_web'), 'deny');
  assert.equal(check('execute', { CommandLine: 'pf step note' }, 'workspace'), 'allow');
  assert.equal(agyPermission({ access: guard, step: { network: 'off', files: 'read-only' }, cwd: '/caps',
    options: [], unattended: true, toolCall: { kind: 'edit', rawInput: { Path: '/caps/artifacts/a.txt' } } }), 'deny');
  assert.match(agyStepRefusal({ network: 'off', files: 'read-only' }) ?? '', /network: off/);
});

test('agy task supervision: init and usage-only updates wait for the model and silence becomes model_hung', () => {
  for (const frame of [
    { type: 'init' }, { type: 'step_update', usage: { input: 12, output: 2 } },
    { event: 'init', init: { model: 'm', cwd: '/w', tools: [] } },
    { event: 'step_update', step_update: { step_type: 'agent_response', usage: { input_tokens: 12, output_tokens: 2 } } },
  ]) {
    const now = new Date(100000);
    const tr = new Tracker(1, () => now);
    tr.begin({ kind: 'step_started', step: 'test', spawnN: 1, harness: 'antigravity', thresholds: { silenceMs: 100, toolMs: 1000 } });
    new AgyTaskTranslator(tr).feed(JSON.stringify(frame));
    const end = new Date(now.getTime() + 5000);
    const snap = tr.snapshot();
    assert.equal(snap.waiting, true);
    assert.equal(judgeTask(snap, end)?.cause, 'model_hung');
  }
  let now = new Date(100000);
  const tr = new Tracker(1, () => now);
  tr.begin({ kind: 'step_started', step: 'test', spawnN: 1, harness: 'antigravity', thresholds: { silenceMs: 100, toolMs: 1000 } });
  const tl = new AgyTaskTranslator(tr);
  tl.feed(JSON.stringify({ type: 'init' }));
  now = new Date(100050);
  tl.feed(JSON.stringify({ type: 'step_update', text_delta: 'working' }));
  const snap = tr.snapshot();
  assert.equal(snap.waiting, true);
  assert.equal(judgeTask(snap, now), null);
  now = new Date(now.getTime() + 60);
  tl.feed(JSON.stringify({ type: 'step_update', text_delta: 'still' }));
  const later = tr.snapshot();
  assert.equal(judgeTask(later, now), null);
});

test('ACP adapter enforces policy at start and permission request: off refused even on resume; explicit open Step runs', async t => {
  const root = await tmp(t);
  const cwd = join(root, 'work'); const stateDir = join(root, 'state'); const bin = join(root, 'acp.mjs');
  await mkdir(cwd); await mkdir(stateDir); await copyFile(fixture, bin); await chmod(bin, 0o755);
  const adapter = createAntigravityAdapter(() => bin, noState);
  const started: { close(): unknown }[] = [];
  later(t, async () => { for (const r of started) await Promise.resolve(r.close()).catch(() => {}); });
  const launch = async (over: Record<string, unknown> = {}) => {
    const events: Record<string, any>[] = [];
    const exited = Promise.withResolvers<Error | undefined>();
    const runtime = await adapter.start({
      id: 'agy-test', cwd, stateDir, access: presets['allow-all'], onEvent: e => events.push(e as Record<string, any>),
      onExit: e => exited.resolve(e), ...over,
    });
    started.push(runtime);
    return { runtime, events, exited: exited.promise };
  };
  await assert.rejects(launch({ access: normalize({ network: 'off' }) }), /network/);
  const seeded = await launch();
  await seeded.runtime.close();
  await assert.rejects(launch({ access: normalize({ network: 'off' }) }), /network/);

  await assert.rejects(launch({
    stateDir: join(root, 'state-off'),
    dispatch: { kind: 'step', env: {}, capsuleDir: cwd },
  }), /network: off/);
  const step = await launch({
    stateDir: join(root, 'state-step'),
    dispatch: { kind: 'step', env: {}, access: { network: 'open', files: 'workspace' }, capsuleDir: cwd },
  });
  await step.runtime.prompt('permission');
  for (let i = 0; i < 300 && step.runtime.options!().busy; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(step.events.some(e => e.type === 'message_end' && String(e.message?.content?.[0]?.text).includes('reject_once')));
  assert.ok(!step.events.some(e => e.type === 'extension_ui_request'));
  await step.runtime.close();
});

test('agy ACP permission picks only once-options and cancels persistent-only offers without a dialog', async t => {
  const fx = await acpFixture(t);
  const savedLog = process.env.S4_ACP_FIXTURE_LOG;
  process.env.S4_ACP_FIXTURE_LOG = fx.log;
  later(t, () => { if (savedLog === undefined) delete process.env.S4_ACP_FIXTURE_LOG; else process.env.S4_ACP_FIXTURE_LOG = savedLog; });
  const adapter = createAntigravityAdapter(() => fx.bin, noState);
  const launched: { close(): unknown }[] = [];
  later(t, async () => { for (const runtime of launched) await Promise.resolve(runtime.close()).catch(() => {}); });
  const settle = async (runtime: { options?(): { busy?: boolean } }, events: Record<string, any>[]) => {
    for (let i = 0; i < 300; i++) {
      if (!runtime.options?.().busy || events.some(e => e.type === 'extension_ui_request')) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const run = async (scenario: string, over: Record<string, unknown> = {}) => {
    const events: Record<string, any>[] = [];
    const runtime = await adapter.start({ id: `agy-${scenario}`, cwd: fx.cwd, stateDir: join(fx.root, `state-${scenario}`),
      access: presets['allow-all'], onEvent: e => events.push(e as Record<string, any>), onExit() {}, ...over });
    launched.push(runtime);
    await runtime.prompt(scenario);
    await settle(runtime, events);
    await runtime.close();
    return events;
  };
  const step = (deny: readonly string[] = []) => ({ dispatch: {
    kind: 'step', env: { S4_ACP_FIXTURE_LOG: fx.log }, access: { network: 'open', files: 'workspace', deny }, capsuleDir: fx.cwd,
  } });
  const allow = await run('permission-allow', step());
  assert.ok(allow.some(e => e.type === 'message_end' && String(e.message?.content?.[0]?.text).includes('permission allow_once')));
  assert.ok(!allow.some(e => e.type === 'extension_ui_request'));
  const deny = await run('permission', step());
  assert.ok(deny.some(e => e.type === 'message_end' && String(e.message?.content?.[0]?.text).includes('permission reject_once')));
  assert.ok(!deny.some(e => e.type === 'extension_ui_request'));
  for (const [scenario, denied] of [['permission-persistent', []], ['permission-persistent-deny', ['push']]] as const) {
    const events = await run(scenario, step(denied));
    assert.ok(events.some(e => e.type === 'message_end' && String(e.message?.content?.[0]?.text).includes('permission cancelled')), scenario);
    assert.ok(!events.some(e => e.type === 'extension_ui_request'));
  }
  const butler = await run('permission', { access: presets.guard, env: { PF_ACTOR: 'butler' } });
  assert.ok(butler.some(e => e.type === 'message_end' && String(e.message?.content?.[0]?.text).includes('permission reject_once')));
  assert.ok(!butler.some(e => e.type === 'extension_ui_request'));
  const log = (await readFile(fx.log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(log.some(entry => entry.kind === 'recv' && entry.message?.result?.outcome?.optionId === 'allow_always'), false);
  assert.equal(log.some(entry => entry.kind === 'recv' && entry.message?.result?.outcome?.optionId === 'reject_always'), false);
});

test('agy ACP cached usage aliases accumulate across processes without double counting a turn', async t => {
  const fx = await acpFixture(t);
  const saved = Object.fromEntries(['S4_ACP_FIXTURE_LOG', 'S4_ACP_FIXTURE_CACHED_USAGE']
    .map(key => [key, process.env[key]]));
  Object.assign(process.env, { S4_ACP_FIXTURE_LOG: fx.log, S4_ACP_FIXTURE_CACHED_USAGE: '1' });
  later(t, () => { for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const adapter = createAntigravityAdapter(() => fx.bin, noState);
  const run = async (state: string) => {
    const events: Record<string, any>[] = [];
    const runtime = await adapter.start({ id: `agy-usage-${state}`, cwd: fx.cwd, stateDir: join(fx.root, state),
      access: presets['allow-all'], onEvent: e => events.push(e as Record<string, any>), onExit() {} });
    await runtime.prompt('rich');
    for (let i = 0; i < 300 && runtime.options!().busy; i++) await new Promise(r => setTimeout(r, 10));
    await runtime.close();
    return events.filter(e => e.type === 'context_usage').at(-1)!.stats.totals;
  };
  assert.deepEqual(await run('state'), { input: 12, output: 4, cacheRead: 10191, cacheWrite: 2 });
  assert.deepEqual(await run('state'), { input: 24, output: 8, cacheRead: 20382, cacheWrite: 4 });
});

test('agy ACP config option projection keeps strength model IDs', async t => {
  const fx = await acpFixture(t);
  const keys = ['S4_ACP_FIXTURE_LOG', 'S4_ACP_FIXTURE_STRENGTH_MODELS', 'S4_ACP_FIXTURE_MODEL_RESULT'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { S4_ACP_FIXTURE_LOG: fx.log, S4_ACP_FIXTURE_STRENGTH_MODELS: '1',
    S4_ACP_FIXTURE_MODEL_RESULT: 'empty' });
  later(t, () => { for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const adapter = createAntigravityAdapter(() => fx.bin, noState);
  const start = async (state: string, requested?: { model: { id: string } }) => {
    const runtime = await adapter.start({
      id: `agy-model-${state}`, cwd: fx.cwd, stateDir: join(fx.root, state), access: presets['allow-all'],
      ...(requested ? { requested } : {}), onEvent() {}, onExit() {},
    });
    later(t, () => runtime.close());
    return runtime;
  };
  const wait = async (runtime: { options?(): { busy?: boolean } }) => {
    for (let i = 0; i < 300 && runtime.options?.().busy; i++) await new Promise(r => setTimeout(r, 10));
  };
  const selected = await start('selected', { model: { id: 'acp-fixture-model-low' } });
  assert.equal(selected.options!().model?.id, 'acp-fixture-model-low');
  await selected.prompt('model-config'); await wait(selected);
  assert.equal(selected.options!().model?.id, 'acp-fixture-model-low');
  await selected.close();
  const defaulted = await start('default');
  assert.equal(defaulted.options!().model?.id, 'acp-fixture-model-high');
  await defaulted.prompt('model-config'); await wait(defaulted);
  assert.equal(defaulted.options!().model?.id, 'acp-fixture-model-high');
  await defaulted.close();
});

test('agy ACP spawn environment filters station secrets, keeps the Step whitelist and forces managed switches', async t => {
  const fx = await acpFixture(t);
  const keys = ['PF_STATION_PASSWORD', 'PI_WEB_PASSWORD', 'PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR',
    'ACP_POLICY_MARKER', 'UNLISTED_BASE_MARKER', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'AGY_CLI_DISABLE_AUTO_UPDATE',
    'S4_ACP_FIXTURE_LOG'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, {
    PF_STATION_PASSWORD: 'fixture-station', PI_WEB_PASSWORD: 'fixture-web', PI_CODING_AGENT_DIR: '/fixture/pi',
    CLAUDE_CONFIG_DIR: '/fixture/claude', ACP_POLICY_MARKER: 'base-marker', UNLISTED_BASE_MARKER: 'base-only',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0', AGY_CLI_DISABLE_AUTO_UPDATE: '0', S4_ACP_FIXTURE_LOG: fx.log,
  });
  later(t, () => { for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const adapter = createAntigravityAdapter(() => fx.bin, noState);
  const launches = async () => (await readFile(fx.log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, any>).filter(entry => entry.kind === 'launch');
  const launch = async (state: string, over: Record<string, unknown> = {}) => {
    const runtime = await adapter.start({ id: `agy-env-${state}`, cwd: fx.cwd, stateDir: join(fx.root, state),
      access: presets['allow-all'], onEvent() {}, onExit() {}, ...over });
    await runtime.close();
    return (await launches()).at(-1)!;
  };
  const forbidden = ['PF_STATION_PASSWORD', 'PI_WEB_PASSWORD', 'PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR'];
  const interactive = await launch('interactive');
  assert.equal(interactive.session, 'agy-env-interactive');
  assert.ok(interactive.envKeys.includes('ACP_POLICY_MARKER'));
  assert.ok(interactive.envKeys.includes('UNLISTED_BASE_MARKER'));
  for (const key of forbidden) assert.equal(interactive.envKeys.includes(key), false, key);
  assert.equal(interactive.agyForce, '1'); assert.equal(interactive.agyUpdate, '1');
  const butler = await launch('butler', { env: { PF_ACTOR: 'butler', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0', AGY_CLI_DISABLE_AUTO_UPDATE: '0' } });
  assert.equal(butler.session, 'agy-env-butler');
  assert.ok(butler.envKeys.includes('PF_ACTOR'));
  for (const key of forbidden) assert.equal(butler.envKeys.includes(key), false, key);
  assert.equal(butler.agyForce, '1'); assert.equal(butler.agyUpdate, '1');
  const step = await launch('step', { dispatch: { kind: 'step', capsuleDir: fx.cwd,
    access: { network: 'open', files: 'workspace' }, env: {
      S4_ACP_FIXTURE_LOG: fx.log, PF_STEP: 'verify', PF_WI_ID: 'wi_fixture',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0', AGY_CLI_DISABLE_AUTO_UPDATE: '0',
    } } });
  assert.equal(step.PF_STEP, 'verify');
  assert.equal(step.session, null);
  assert.ok(step.envKeys.includes('PF_WI_ID'));
  for (const key of [...forbidden, 'ACP_POLICY_MARKER', 'UNLISTED_BASE_MARKER']) {
    assert.equal(step.envKeys.includes(key), false, key);
  }
  assert.equal(step.agyForce, '1'); assert.equal(step.agyUpdate, '1');
});

test('agy catalog cleans only the session it created with the official clean command', async t => {
  const fx = await acpFixture(t);
  saveEnv(t, { S4_ACP_FIXTURE_LOG: fx.log });
  const adapter = createAntigravityAdapter(() => fx.bin, noState);
  assert.deepEqual(await adapter.catalog!(fx.cwd), {
    models: [
      { id: 'acp-fixture-model', name: 'ACP Fixture Model' },
      { id: 'acp-fixture-alt', name: 'ACP Fixture Alternate' },
    ],
    defaultModel: { id: 'acp-fixture-model' },
  });
  const { launch, created, cleanups } = await cleanupRun(fx.log, 'the catalog session cleanup');
  assert.ok(launch);
  assert.match(String(created), /^acp-fixture-\d+-1$/);
  assert.equal(cleanups.length, 1);
  assert.deepEqual(cleanups[0]!.args, ['conversations', 'clean', '--yes', created]);
  assert.equal(cleanups[0]!.cwd, fx.cwd);
  assert.notEqual(cleanups[0]!.pid, launch.pid);
  assert.equal(await createAcpAdapter(() => fx.bin, { args: ['--no-models'] }).catalog!(fx.cwd), null);
});

test('agy catalog still cleans the created session when the model list is empty', async t => {
  const fx = await acpFixture(t);
  saveEnv(t, { S4_ACP_FIXTURE_LOG: fx.log, S4_ACP_FIXTURE_NO_MODELS: '1' });
  assert.equal(await createAntigravityAdapter(() => fx.bin, noState).catalog!(fx.cwd), null);
  const { created, cleanups } = await cleanupRun(fx.log, 'cleanup after an empty model list');
  assert.equal(cleanups.length, 1);
  assert.deepEqual(cleanups[0]!.args, ['conversations', 'clean', '--yes', created]);
});

test('agy catalog still cleans the created session when the agent exits right after session/new', async t => {
  const fx = await acpFixture(t);
  saveEnv(t, { S4_ACP_FIXTURE_LOG: fx.log, S4_ACP_FIXTURE_CLOSE_STDIN_AFTER: 'session/new' });
  const got = await createAntigravityAdapter(() => fx.bin, noState).catalog!(fx.cwd);
  assert.ok(got === null || (got.models.length === 2 && got.defaultModel?.id === 'acp-fixture-model'));
  const { created, cleanups } = await cleanupRun(fx.log, 'cleanup after the agent closed stdin');
  assert.equal(cleanups.length, 1);
  assert.deepEqual(cleanups[0]!.args, ['conversations', 'clean', '--yes', created]);
  assert.equal(cleanups[0]!.cwd, fx.cwd);
});

test('agy catalog still cleans the created session when setting its mode fails', async t => {
  const fx = await acpFixture(t);
  saveEnv(t, { S4_ACP_FIXTURE_LOG: fx.log });
  const adapter = createAcpAdapter(() => fx.bin, {
    args: ['acp'], policy: { defaultMode: 'no-such-mode' }, cleanupSession: agyCatalogCleanup,
  });
  assert.equal(await adapter.catalog!(fx.cwd), null);
  const { entries, created, cleanups } = await cleanupRun(fx.log, 'cleanup after the refused mode');
  assert.ok(entries.some(entry => entry.kind === 'recv' && entry.message?.method === 'session/set_mode'));
  assert.equal(cleanups.length, 1);
  assert.deepEqual(cleanups[0]!.args, ['conversations', 'clean', '--yes', created]);
});

test('agy catalog does not clean when initialize fails before a session is created', async t => {
  const fx = await acpFixture(t);
  saveEnv(t, { S4_ACP_FIXTURE_LOG: fx.log, S4_ACP_FIXTURE_INIT_ERROR: 'refuse' });
  assert.equal(await createAntigravityAdapter(() => fx.bin, noState).catalog!(fx.cwd), null);
  await new Promise(resolve => setTimeout(resolve, 150));
  const entries = await fixtureEntries(fx.log);
  assert.ok(entries.some(entry => entry.kind === 'launch'));
  assert.equal(entries.some(entry => entry.kind === 'cleanup'), false);
  assert.equal(entries.some(entry => entry.kind === 'recv' && entry.message?.method === 'session/new'), false);
});

test('agy catalog returns the model list before a failing cleanup ends and logs one line', async t => {
  const fx = await acpFixture(t);
  const marker = join(fx.root, 'cleanup-finished');
  saveEnv(t, { S4_ACP_FIXTURE_LOG: fx.log, S4_ACP_FIXTURE_CLEANUP_EXIT: '1',
    S4_ACP_FIXTURE_CLEANUP_DELAY_MS: '300', S4_ACP_FIXTURE_CLEANUP_MARKER: marker });
  const warns: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warns.push(args.map(String).join(' ')); });
  assert.deepEqual(await createAntigravityAdapter(() => fx.bin, noState).catalog!(fx.cwd), {
    models: [
      { id: 'acp-fixture-model', name: 'ACP Fixture Model' },
      { id: 'acp-fixture-alt', name: 'ACP Fixture Alternate' },
    ],
    defaultModel: { id: 'acp-fixture-model' },
  });
  assert.equal(await exists(marker), false, 'the catalog returned before cleanup finished');
  await waitFor(() => exists(marker), 'the cleanup command to finish');
  await waitFor(() => warns.length > 0, 'the cleanup failure log');
  assert.equal(warns.length, 1);
  const entries = await fixtureEntries(fx.log);
  assert.equal(entries.filter(entry => entry.kind === 'cleanup').length, 1);
});

test('agy catalog returns the model list while a hanging cleanup is killed at its timeout', async t => {
  const fx = await acpFixture(t);
  saveEnv(t, { S4_ACP_FIXTURE_LOG: fx.log, S4_ACP_FIXTURE_CLEANUP_HANG: '1' });
  const warns: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warns.push(args.map(String).join(' ')); });
  const adapter = createAntigravityAdapter(() => fx.bin, noState, undefined, { cleanupTimeoutMs: 1500 });
  const started = Date.now();
  assert.deepEqual(await adapter.catalog!(fx.cwd), {
    models: [
      { id: 'acp-fixture-model', name: 'ACP Fixture Model' },
      { id: 'acp-fixture-alt', name: 'ACP Fixture Alternate' },
    ],
    defaultModel: { id: 'acp-fixture-model' },
  });
  assert.ok(Date.now() - started < 1200, 'catalog did not wait for the cleanup timeout');
  const { created, cleanups } = await cleanupRun(fx.log, 'the hanging cleanup to start');
  assert.equal(cleanups.length, 1);
  assert.deepEqual(cleanups[0]!.args, ['conversations', 'clean', '--yes', created]);
  const pid = cleanups[0]!.pid as number;
  await waitFor(() => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  }, 'the hanging cleanup process to be gone', 5000);
  await waitFor(() => warns.length > 0, 'the cleanup timeout log');
  assert.equal(warns.length, 1);
  assert.match(warns[0]!, /超过 1\.5 秒没结束，已停掉$/);
});

test('agy task parser: real event frames, snake_case usage, response and denied_actions visibility', () => {
  const frames = [
    { event: 'init', conversation_id: 'c1', init: { model: 'gemini-4-neon-low', cwd: '/w', tools: ['read_file'], permission_mode: 'request-review' } },
    { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 1, state: 'done', step_type: 'user_input' } },
    { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 2, state: 'done', step_type: 'agent_response',
      duration_seconds: 1, usage: { input_tokens: 12401, output_tokens: 202, thinking_tokens: 146, cache_read_tokens: 0, total_tokens: 12603 } } },
    { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 3, state: 'done', step_type: 'tool',
      tool_name: 'read_file', tool_info: { name: 'read_file', parameters: {} } } },
    { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 4, state: 'done', step_type: 'agent_response', text_delta: 'working' } },
    { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 5, state: 'done', step_type: 'agent_response',
      text_delta: '', duration_seconds: 1, usage: { input_tokens: 2476, output_tokens: 24, thinking_tokens: 17, cache_read_tokens: 10163, total_tokens: 2500 } } },
    { event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'real report', duration_seconds: 2, num_turns: 2,
      usage: { input_tokens: 14877, output_tokens: 226, thinking_tokens: 163, cache_read_tokens: 10163, total_tokens: 15103 },
      denied_actions: [{ tool: 'write_file' }] } },
    { event: 'result', result: { status: 'SUCCESS', response: 'ignored', usage: { input_tokens: 999, output_tokens: 999 } } },
  ];
  const p = new AgyTaskParser();
  for (const frame of frames) p.feed(JSON.stringify(frame));
  assert.equal(p.tokens(), 15103);
  assert.equal(p.text(), 'real report');
  assert.match(p.error(), /write_file/);
  const fallback = new AgyTaskParser();
  fallback.feed(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'fallback',
    usage: { input_tokens: 14877, output_tokens: 226, cache_read_tokens: 10163, total_tokens: 15103 }, denied_actions: [] } }));
  assert.equal(fallback.tokens(), 15103);
  assert.equal(fallback.error(), '');
  assert.equal(fallback.text(), 'fallback');
  const deniedOnly = new AgyTaskParser();
  deniedOnly.feed(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '',
    usage: { input_tokens: 12404, output_tokens: 285 }, denied_actions: [{ tool: 'write_file' }, 'run_command',
      { name: 'write_file' }, { action: 'delete_knowledge' }] } }));
  assert.equal(deniedOnly.tokens(), 12689);
  assert.equal(deniedOnly.text(), '');
  assert.match(deniedOnly.error(), /write_file.*run_command.*delete_knowledge/);
  const emptyDenied = new AgyTaskParser();
  emptyDenied.feed(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok',
    usage: { input_tokens: 1, output_tokens: 1 }, denied_actions: [] } }));
  assert.equal(emptyDenied.text(), 'ok');
  assert.equal(emptyDenied.error(), '');
  const sp = new StreamParser('antigravity');
  for (const frame of frames) sp.feed(JSON.stringify(frame));
  assert.equal(sp.tokens(), 15103);
  assert.equal(sp.text(), 'real report');
  assert.match(sp.error(), /write_file/);
  const cr = new ContextReader('antigravity', () => new Date('2026-01-01T00:00:00Z'));
  let folded = null;
  for (const frame of frames.slice(0, 7)) folded = cr.feed(JSON.stringify(frame));
  assert.equal(folded?.tokens, 15103);
  assert.equal(folded?.model, 'gemini-4-neon-low');
  const sink = new RecSink();
  const translator = new AgyTaskTranslator(sink);
  translator.feed(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [{ tool: 'write_file' }] } }));
  translator.feed(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok', denied_actions: [] } }));
  assert.deepEqual(sink.log, ['turn_end:false:Antigravity denied actions: write_file', 'turn_end:true:']);
});

test('agy task parser: two incremental updates, cumulative result once, repeated final ignored, invalid/zero usage and errors', () => {
  const p = new AgyTaskParser();
  p.feed(JSON.stringify({ type: 'step_update', text_delta: 'Hel' }));
  p.feed(JSON.stringify({ type: 'step_update', text_delta: 'lo', usage: { input: 10, output: 5 } }));
  p.feed(JSON.stringify({ type: 'step_update', usage: { input: 20, output: 3 } }));
  p.feed(JSON.stringify({ type: 'result', status: 'success', result: 'Hello', usage: { input: 99, output: 99 } }));
  p.feed(JSON.stringify({ type: 'result', status: 'success', result: 'ignored', usage: { input: 99, output: 99 } }));
  assert.equal(p.tokens(), 38, 'result snapshot is not added on top of step updates');
  assert.equal(p.text(), 'Hello');
  p.feed('{bad'); p.feed(JSON.stringify({ type: 'step_update', usage: { input: -1, output: 'x' } }));
  assert.equal(p.tokens(), 38);

  const onlyResult = new AgyTaskParser();
  onlyResult.feed(JSON.stringify({ type: 'step_update', usage: {} }));
  onlyResult.feed(JSON.stringify({ type: 'result', status: 'success', result: 'x', usage: { input: 7, output: 3 } }));
  assert.equal(onlyResult.tokens(), 10);
  const dup = new AgyTaskParser();
  dup.feed(JSON.stringify({ type: 'result', status: 'success', result: 'x', usage: { input: 7, output: 3 } }));
  dup.feed(JSON.stringify({ type: 'result', status: 'success', result: 'x', usage: { input: 7, output: 3 } }));
  assert.equal(dup.tokens(), 10);
  const bad = new AgyTaskParser();
  bad.feed(JSON.stringify({ type: 'result', status: 'failed', errors: ['boom'] }));
  assert.equal(bad.tokens(), 0);
  assert.match(bad.error(), /boom/);
  assert.equal(supportsUsage('antigravity'), true);

  const sp = new StreamParser('antigravity');
  sp.feed(JSON.stringify({ type: 'step_update', text_delta: 'ok', usage: { input: 2, output: 1 } }));
  assert.equal(sp.tokens(), 3);
  assert.equal(sp.text(), 'ok');
  const cr = new ContextReader('antigravity', () => new Date('2026-01-01T00:00:00Z'));
  const folded = cr.feed(JSON.stringify({ type: 'step_update', model: 'gemini-test', usage: { input: 4, output: 2 } }));
  assert.equal(folded?.tokens, 6);
  assert.equal(folded?.model, 'gemini-test');
});

test('agy task run: argv/env, usage/report/context, over-limit kill, cancel, no usage and failed result', async t => {
  const work = await tmp(t);
  const ok = await fakeAgy(t, `cat >/dev/null
echo '{"type":"init","model":"gemini-test"}'
echo '{"type":"step_update","text_delta":"done","usage":{"input":4,"output":2}}'
echo '{"type":"result","status":"success","result":"all done","usage":{"input":4,"output":2}}'
`);
  const facts = { ...harnessFacts, antigravity: { ...antigravityFacts, uses: { ...antigravityFacts.uses, task: true } } };
  const r = agyRunner(ok, facts);
  const args = await r.innerArgv({ harness: 'antigravity' as never, model: 'gemini-test', effort: '' });
  assert.equal(args[0], ok);
  assert.deepEqual(args.slice(1), ['--input-format', 'stream-json', '--output-format', 'stream-json',
    '--model', 'gemini-test', '--no-server', '--disable-slash-commands']);
  const cmd = await r.command(spec(work), 'pftk_x');
  assert.equal(cmd.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  assert.equal(cmd.env.AGY_CLI_DISABLE_AUTO_UPDATE, '1');
  const seen: unknown[] = [];
  const out = await r.run(new AbortController().signal, spec(work), n => seen.push(n));
  assert.equal(out.err, null);
  assert.deepEqual(out.result, { report: 'all done', tokens: 6, tokenCapped: false });
  assert.ok(seen.includes(6));
  assert.ok(out.result.tokens <= 1000);

  const over = await fakeAgy(t, `cat >/dev/null
echo '{"type":"step_update","usage":{"input":10,"output":1}}'
sleep 30
`);
  const capped = await agyRunner(over, facts).run(new AbortController().signal, spec(work, 5));
  assert.equal(capped.result.tokenCapped, true);
  assert.equal(capped.result.tokens, 11);
  assert.equal(capped.err, null);

  const slow = await fakeAgy(t, `cat >/dev/null
echo '{"type":"step_update","usage":{"input":1,"output":1}}'
sleep 30
`);
  const ctl = new AbortController();
  setTimeout(() => ctl.abort('cancel'), 150);
  const canceled = await agyRunner(slow, facts).run(ctl.signal, spec(work, 100));
  assert.equal(canceled.err, null);
  assert.equal(canceled.result.tokens, 2);

  const none = await fakeAgy(t, `cat >/dev/null
echo '{"type":"result","status":"success","result":"no tokens"}'
`);
  const noUse = await agyRunner(none, facts).run(new AbortController().signal, spec(work));
  assert.match(noUse.err?.message ?? '', /no token usage/);
  const failed = await fakeAgy(t, `cat >/dev/null
echo '{"type":"result","status":"failed","errors":["upstream down"]}'
`);
  const fail = await agyRunner(failed, facts).run(new AbortController().signal, spec(work));
  assert.match(fail.err?.message ?? '', /upstream down/);

  const off = await agyRunner(ok).run(new AbortController().signal, spec(work));
  assert.match(off.err?.message ?? '', /does not support task/);
  const data = await tmp(t); const ws = await tmp(t);
  const m = new Manager({
    store: new Store(data), facts: facts as never, resolve: async () => ['antigravity:gemini-test'],
    workDir: async () => ws, runner: { run: async () => ({ result: { report: 'ok', tokens: 2, tokenCapped: false }, err: null }) },
  });
  later(t, () => m.close());
  const tk = await m.spawn({ project: 'p', prompt: 'hi' });
  for (let i = 0; i < 200; i++) {
    const got = await m.show(tk.id);
    if (got.state === 'completed') { assert.equal(got.tokens_consumed, 2); break; }
    if (i === 199) assert.fail(`task stayed ${got.state}`);
    await new Promise(r => setTimeout(r, 10));
  }
});

test('agy task run keeps report and usage while making denied_actions visible', async t => {
  const work = await tmp(t);
  const stdin = join(work, 'stdin.txt');
  const bin = await fakeAgy(t, `cat > '${stdin}'
cat <<'EOF'
{"event":"init","conversation_id":"c1","init":{"model":"gemini-4-neon-low","cwd":"/w","tools":["read_file"],"permission_mode":"request-review"}}
{"event":"step_update","step_update":{"conversation_id":"c1","step_index":1,"state":"done","step_type":"agent_response","text_delta":"real done","usage":{"input_tokens":12401,"output_tokens":202,"thinking_tokens":146,"cache_read_tokens":0,"total_tokens":12603}}}
{"event":"step_update","step_update":{"conversation_id":"c1","step_index":2,"state":"done","step_type":"agent_response","usage":{"input_tokens":2476,"output_tokens":24,"thinking_tokens":17,"cache_read_tokens":10163,"total_tokens":2500}}}
{"event":"result","result":{"conversation_id":"c1","status":"SUCCESS","response":"real report","usage":{"input_tokens":14877,"output_tokens":226,"thinking_tokens":163,"cache_read_tokens":10163,"total_tokens":15103},"denied_actions":[{"tool":"write_file"}]}}
EOF
`);
  const facts = { ...harnessFacts, antigravity: { ...antigravityFacts, uses: { ...antigravityFacts.uses, task: true } } };
  const run = await agyRunner(bin, facts).run(new AbortController().signal, { ...spec(work, 20_000), prompt: 'real prompt' });
  assert.match(run.err?.message ?? '', /denied actions: write_file/);
  assert.deepEqual(run.result, { report: 'real report', tokens: 15103, tokenCapped: false });
  assert.equal(await readFile(stdin, 'utf8'), `${JSON.stringify({ event: 'user', message: { content: 'real prompt' } })}\n`);
});
