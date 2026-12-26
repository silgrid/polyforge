import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TokenRegistry } from '@polyforge/identity';
import { createClaudeAdapter, createPiAdapter, sessions } from '@polyforge/session/service';
import { claudeDispatch } from '../src/driver.ts';
import { parseCandidate } from '../src/harness/index.ts';
import { SUBAGENT_ENTRY_TYPE, SUBAGENT_ENV } from '../src/pi-extensions/subagents/runtime.ts';
import { registerSubagents } from '../src/pi-extensions/subagents/index.ts';
import { fakePi } from '../src/pi-extensions/test/helpers.ts';
import { ExecRunner } from '../src/task/index.ts';
import { taskArgs } from '../src/task/dispatch.ts';

const fixtureSource = fileURLToPath(new URL('./fixtures/pi-rule-probe.mjs', import.meta.url));

type ProbeLaunch = {
  argv: string[];
  cwd: string;
  env: Record<string, string | null>;
  markers: Record<string, string | null>;
  appendSystemPrompt: { value?: string; content: string | null }[];
};

function setupMarkers(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'step-rule-markers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const homePi = join(home, '.pi', 'agent');
  const homeClaude = join(home, '.claude');
  const workspace = join(root, 'workspace');
  const otherWorkspace = join(root, 'other-workspace');
  const capsule = join(root, 'station', 'cells', 'local', 'capsules', 'wi');
  const repo = join(capsule, 'repos', 'repo');
  const ancestor = join(root, 'ancestor-workspace');
  const ancestorCapsule = join(ancestor, 'capsules', 'demo-1');
  const ancestorRepo = join(ancestorCapsule, 'repos', 'repo');
  for (const dir of [homePi, homeClaude, workspace, otherWorkspace, repo, ancestorRepo]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(homePi, 'AGENTS.md'), 'HOME_RULE_X\n');
  writeFileSync(join(homePi, 'auth.json'), '{"fixture":true}\n');
  writeFileSync(join(homeClaude, 'CLAUDE.md'), 'CLAUDE_HOME_RULE_X\n');
  writeFileSync(join(workspace, 'AGENTS.md'), 'WORKSPACE_RULE_A\n');
  writeFileSync(join(otherWorkspace, 'AGENTS.md'), 'OTHER_WORKSPACE_RULE_B\n');
  writeFileSync(join(ancestor, 'AGENTS.md'), 'ANCESTOR_WORKSPACE_RULE_C\n');
  writeFileSync(join(ancestor, 'CLAUDE.md'), '@AGENTS.md\n');
  writeFileSync(join(repo, 'AGENTS.md'), 'REPO_RULE_R\n');
  writeFileSync(join(ancestorRepo, 'AGENTS.md'), 'ANCESTOR_REPO_RULE_S\n');
  const harnessRoot = join(root, 'harness-root');
  const stepAgent = join(harnessRoot, 'step-agent');
  const state = join(root, 'state');
  mkdirSync(state, { recursive: true });
  const probeBin = join(root, 'probe-pi.mjs');
  writeFileSync(probeBin, `#!${process.execPath}\nimport ${JSON.stringify(pathToFileURL(fixtureSource).href)};\n`, { mode: 0o755 });
  return {
    root, home, homePi, homeClaude, workspace, otherWorkspace, capsule, repo, ancestor, ancestorCapsule, ancestorRepo,
    harnessRoot, stepAgent, state, probeBin, workspaceRules: join(workspace, 'AGENTS.md'),
    otherWorkspaceRules: join(otherWorkspace, 'AGENTS.md'), ancestorRules: join(ancestor, 'AGENTS.md'),
  };
}

const logPath = (cwd: string) => join(cwd, '.pi-rule-probe.jsonl');
const clearLog = (cwd: string) => rmSync(logPath(cwd), { force: true });
function probeLaunches(cwd: string): ProbeLaunch[] {
  if (!existsSync(logPath(cwd))) return [];
  return readFileSync(logPath(cwd), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as ProbeLaunch);
}

function assertNoContextExclusion(argv: string[]) {
  assert.equal(argv.includes('--no-context-files'), false);
  for (const flag of ['--no-extensions', '--no-skills', '--offline']) assert.ok(argv.includes(flag), flag);
}

/** The text Pi would use as context: native ancestor markers plus appended system prompt sources. */
function contextText(launch: ProbeLaunch): string {
  const native = Object.values(launch.markers).filter((value): value is string => typeof value === 'string').join('\n');
  const appended = launch.appendSystemPrompt.map(entry => entry.content ?? entry.value ?? '').join('\n');
  return `${native}\n${appended}`;
}

function markerCount(launch: ProbeLaunch, marker: string): number {
  return contextText(launch).split(marker).length - 1;
}

function assertNoMarkerInTree(dir: string, marker: string) {
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) assert.ok(!readFileSync(path, 'utf8').includes(marker), path);
    }
  };
  if (existsSync(dir)) walk(dir);
}

function assertWorkspaceRuleOnce(launch: ProbeLaunch, marker: string) {
  assert.equal(markerCount(launch, marker), 1);
  for (const other of ['HOME_RULE_X', 'CLAUDE_HOME_RULE_X', 'REPO_RULE_R', 'ANCESTOR_REPO_RULE_S']) {
    assert.equal(markerCount(launch, other), 0, other);
  }
}

test('Pi step sessions receive mapped workspace rules once from a production capsule cwd while interactive stays unrestricted', { timeout: 15_000 }, async t => {
  const fx = setupMarkers(t);
  const oldHome = process.env.HOME;
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  const oldStep = process.env.PF_STEP;
  const oldStepRules = process.env.PF_STEP_WORKSPACE_RULES;
  process.env.HOME = fx.home;
  process.env.PI_CODING_AGENT_DIR = fx.homePi;
  delete process.env.PF_STEP;
  delete process.env.PF_STEP_WORKSPACE_RULES;
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    if (oldStep === undefined) delete process.env.PF_STEP;
    else process.env.PF_STEP = oldStep;
    if (oldStepRules === undefined) delete process.env.PF_STEP_WORKSPACE_RULES;
    else process.env.PF_STEP_WORKSPACE_RULES = oldStepRules;
  });
  const service = sessions({
    state: fx.state, workspace: fx.workspace,
    adapters: { pi: createPiAdapter(() => fx.probeBin), claude: createClaudeAdapter(() => fx.probeBin, fx.state) },
  });
  const principal = { kind: 'butler' };
  const profile = {
    kind: 'step' as const,
    env: { PF_STEP: 'build', PF_STEP_WORKSPACE_RULES: fx.workspaceRules },
    stepAgent: { harnessRoot: fx.harnessRoot, operatorAgentDir: fx.homePi },
  };

  clearLog(fx.capsule);
  const step = await service.start(principal, { harness: 'pi', cwd: fx.capsule, profile });
  await service.stop(principal, step);
  const [stepLaunch] = probeLaunches(fx.capsule);
  assert.ok(stepLaunch);
  assertNoContextExclusion(stepLaunch.argv);
  assert.equal(stepLaunch.cwd, fx.capsule);
  assert.equal(stepLaunch.argv[stepLaunch.argv.indexOf('--mode') + 1], 'rpc');
  assert.ok(stepLaunch.argv.some((arg, index, all) => arg === '-e' && all[index + 1]?.endsWith('/pi-extensions/subagents/index.ts')));
  assert.equal(stepLaunch.env.PF_STEP, 'build');
  assert.equal(stepLaunch.env.PF_STEP_WORKSPACE_RULES, fx.workspaceRules);
  assert.equal(stepLaunch.env.PI_CODING_AGENT_DIR, fx.stepAgent);
  assert.notEqual(stepLaunch.env.PI_CODING_AGENT_DIR, fx.homePi);
  assert.equal(stepLaunch.env.HOME, fx.home);
  assert.ok(stepLaunch.appendSystemPrompt.some(entry => entry.value === fx.workspaceRules));
  assertWorkspaceRuleOnce(stepLaunch, 'WORKSPACE_RULE_A');
  assert.equal(markerCount(stepLaunch, 'OTHER_WORKSPACE_RULE_B'), 0);
  assert.equal(markerCount(stepLaunch, 'REPO_RULE_R'), 0);
  assert.equal(readFileSync(join(fx.homePi, 'AGENTS.md'), 'utf8').trim(), 'HOME_RULE_X');
  assertNoMarkerInTree(fx.stepAgent, 'HOME_RULE_X');
  assert.equal(existsSync(join(fx.stepAgent, 'AGENTS.md')), false);

  clearLog(fx.capsule);
  await service.resume(principal, { id: step.id, profile });
  await service.stop(principal, step);
  const [resumed] = probeLaunches(fx.capsule);
  assert.ok(resumed);
  assert.ok(resumed.appendSystemPrompt.some(entry => entry.value === fx.workspaceRules));
  assertWorkspaceRuleOnce(resumed, 'WORKSPACE_RULE_A');

  clearLog(fx.ancestorCapsule);
  const ancestorStep = await service.start(principal, {
    harness: 'pi', cwd: fx.ancestorCapsule, profile: { ...profile, env: { PF_STEP: 'build', PF_STEP_WORKSPACE_RULES: fx.ancestorRules } },
  });
  await service.stop(principal, ancestorStep);
  const [ancestorLaunch] = probeLaunches(fx.ancestorCapsule);
  assert.ok(ancestorLaunch);
  assert.equal(ancestorLaunch.appendSystemPrompt.some(entry => entry.value === fx.ancestorRules), false);
  assertWorkspaceRuleOnce(ancestorLaunch, 'ANCESTOR_WORKSPACE_RULE_C');

  clearLog(fx.capsule);
  const otherStep = await service.start(principal, {
    harness: 'pi', cwd: fx.capsule, profile: { ...profile, env: { PF_STEP: 'build', PF_STEP_WORKSPACE_RULES: fx.otherWorkspaceRules } },
  });
  await service.stop(principal, otherStep);
  const [otherLaunch] = probeLaunches(fx.capsule);
  assert.ok(otherLaunch);
  assertWorkspaceRuleOnce(otherLaunch, 'OTHER_WORKSPACE_RULE_B');
  assert.equal(markerCount(otherLaunch, 'WORKSPACE_RULE_A'), 0);
  assert.equal(markerCount(otherLaunch, 'REPO_RULE_R'), 0);

  clearLog(fx.workspace);
  const chat = await service.start(principal, { harness: 'pi', cwd: fx.workspace });
  await service.stop(principal, chat);
  const [chatLaunch] = probeLaunches(fx.workspace);
  assert.ok(chatLaunch);
  for (const flag of ['--no-extensions', '--no-skills', '--no-context-files']) {
    assert.equal(chatLaunch.argv.includes(flag), false, flag);
  }
  assert.ok(chatLaunch.argv.includes('--append-system-prompt'));
  assert.equal(chatLaunch.env.PI_CODING_AGENT_DIR, null);
  assert.equal(chatLaunch.env.PF_STEP_WORKSPACE_RULES, null);
  assert.equal(chatLaunch.appendSystemPrompt.some(entry => entry.value === fx.workspaceRules), false);
  assertWorkspaceRuleOnce(chatLaunch, 'WORKSPACE_RULE_A');
});

test('Pi managed subagents receive the mapped workspace rules once without HOME rules', { timeout: 15_000 }, async t => {
  const fx = setupMarkers(t);
  const path = process.env.PATH ?? '/usr/bin:/bin';
  const runAgent = async (name: string, env: Record<string, string | undefined>, cwd = fx.capsule) => {
    const dataRoot = join(fx.root, name);
    mkdirSync(dataRoot, { recursive: true });
    clearLog(cwd);
    const fake = fakePi();
    const agents = registerSubagents(fake.pi, {
      root: dataRoot, workspaceRoot: cwd, env,
      invocation: { command: process.execPath, args: [fixtureSource] },
      graceMs: 2_000, wakePollMs: 10, inboxScanMs: 50, hostEnv: {},
    })!;
    const ctx = fake.ctx('session-1', cwd);
    await fake.emit('session_start', ctx);
    try {
      const result = await fake.tools.get('Agent')!.execute('tool-1',
        { description: 'probe', prompt: 'ok', subagent_type: 'explore' }, undefined, undefined, ctx);
      assert.equal((result.details as { status?: string }).status, 'running');
      await agents.settled();
      assert.deepEqual(fake.entriesOf(SUBAGENT_ENTRY_TYPE).map(entry => entry.status), ['running', 'completed']);
    } finally {
      await fake.emit('session_shutdown', ctx);
      await agents.settled();
    }
    const launches = probeLaunches(cwd);
    assert.equal(launches.length, 1);
    return launches[0];
  };

  const stepLaunch = await runAgent('step-agent', {
    PATH: path, HOME: fx.home, PI_CODING_AGENT_DIR: fx.stepAgent, PF_STEP: 'build', PF_STEP_WORKSPACE_RULES: fx.workspaceRules,
  });
  assertNoContextExclusion(stepLaunch.argv);
  for (const flag of ['--no-prompt-templates', '--no-mcp', '--no-approve']) assert.ok(stepLaunch.argv.includes(flag), flag);
  assert.equal(stepLaunch.env.PF_STEP, 'build');
  assert.equal(stepLaunch.env.PF_STEP_WORKSPACE_RULES, fx.workspaceRules);
  assert.equal(stepLaunch.env.PI_CODING_AGENT_DIR, fx.stepAgent);
  assert.equal(stepLaunch.env[SUBAGENT_ENV], '1');
  assert.ok(stepLaunch.appendSystemPrompt.some(entry => entry.value === fx.workspaceRules));
  assertWorkspaceRuleOnce(stepLaunch, 'WORKSPACE_RULE_A');
  assert.equal(markerCount(stepLaunch, 'REPO_RULE_R'), 0);
  assertNoMarkerInTree(fx.stepAgent, 'HOME_RULE_X');

  const ordinaryLaunch = await runAgent('ordinary-agent', { PATH: path, HOME: fx.home });
  assertNoContextExclusion(ordinaryLaunch.argv);
  for (const flag of ['--no-prompt-templates', '--no-mcp', '--no-approve']) assert.ok(ordinaryLaunch.argv.includes(flag), flag);
  assert.equal(ordinaryLaunch.env.PF_STEP, null);
  assert.equal(ordinaryLaunch.env[SUBAGENT_ENV], '1');
  assert.equal(markerCount(ordinaryLaunch, 'WORKSPACE_RULE_A'), 0);

  const ancestorLaunch = await runAgent('ancestor-agent', {
    PATH: path, HOME: fx.home, PI_CODING_AGENT_DIR: fx.stepAgent, PF_STEP: 'build', PF_STEP_WORKSPACE_RULES: fx.ancestorRules,
  }, fx.ancestorCapsule);
  assert.equal(ancestorLaunch.appendSystemPrompt.some(entry => entry.value === fx.ancestorRules), false);
  assertWorkspaceRuleOnce(ancestorLaunch, 'ANCESTOR_WORKSPACE_RULE_C');
});

test('Pi task omits the context-file exclusion', { timeout: 15_000 }, async t => {
  const fx = setupMarkers(t);
  const baseEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: fx.home };

  clearLog(fx.repo);
  const runner = new ExecRunner({
    piBin: fx.probeBin, claudeConfigDir: '', state: fx.state, piAgentDir: fx.stepAgent, daemonID: 'd', socketPath: '', hub: 'default',
    tokens: new TokenRegistry(), baseEnv: () => baseEnv,
  });
  const outcome = await runner.run(new AbortController().signal, {
    candidate: parseCandidate('pi:m'), prompt: 'hi', maxTokens: 1_000, workDir: fx.repo,
    taskID: 'task_0123456789abcdef', workItem: '', attempt: 1, scratchTaskDir: '', scratchRawDir: '', limits: {},
  });
  assert.equal(outcome.err, null);
  assert.equal(outcome.result.report, 'probe task');
  const [taskLaunch] = probeLaunches(fx.repo);
  assert.ok(taskLaunch);
  assert.deepEqual(taskLaunch.argv, taskArgs(parseCandidate('pi:m')));
  assert.equal(taskLaunch.argv.includes('--no-context-files'), false);
  assert.equal(taskLaunch.env.PI_CODING_AGENT_DIR, fx.stepAgent);
  assert.equal(taskLaunch.env.PF_STEP_WORKSPACE_RULES, null);
  assert.equal(markerCount(taskLaunch, 'WORKSPACE_RULE_A'), 0);
});

test('a Claude step in a capsule of the workspace is started to read none of its instructions and settings', () => {
  const capsuleDir = '/ws/capsules/demo-1';
  const args = claudeDispatch({ kind: 'step', env: {}, capsuleDir, access: { files: 'read-only' } }, capsuleDir);
  assert.ok(args.includes('--safe-mode'), 'no CLAUDE.md or AGENTS.md of a parent directory');
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user', 'no .claude/settings.json of the workspace');
  assert.ok(args[args.indexOf('--settings') + 1]!.includes(`Edit(/${capsuleDir}/repos/**)`));
});
