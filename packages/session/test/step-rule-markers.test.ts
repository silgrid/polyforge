import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TokenRegistry } from '@polyforge/identity';
import { createClaudeAdapter, createPiAdapter, draftChat, sessions } from '@polyforge/session/service';
import { parseCandidate } from '../src/harness/index.ts';
import { SUBAGENT_ENV } from '../src/pi-extensions/subagents/runtime.ts';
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
};

function setupMarkers(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'step-rule-markers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const homePi = join(home, '.pi', 'agent');
  const homeClaude = join(home, '.claude');
  const workspace = join(root, 'workspace');
  const capsule = join(workspace, 'capsules', 'wi');
  const repo = join(capsule, 'repos', 'repo');
  for (const dir of [homePi, homeClaude, repo]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(homePi, 'AGENTS.md'), 'HOME_MARKER\n');
  writeFileSync(join(homePi, 'auth.json'), '{"fixture":true}\n');
  writeFileSync(join(homeClaude, 'CLAUDE.md'), 'CLAUDE_HOME_MARKER\n');
  writeFileSync(join(workspace, 'AGENTS.md'), 'WS_MARKER\n');
  writeFileSync(join(capsule, 'AGENTS.md'), 'CAPSULE_MARKER\n');
  writeFileSync(join(repo, 'AGENTS.md'), 'REPO_MARKER\n');
  const harnessRoot = join(root, 'harness-root');
  const stepAgent = join(harnessRoot, 'step-agent');
  const state = join(root, 'state');
  mkdirSync(state, { recursive: true });
  const probeBin = join(root, 'probe-pi.mjs');
  writeFileSync(probeBin, `#!${process.execPath}\nimport ${JSON.stringify(pathToFileURL(fixtureSource).href)};\n`, { mode: 0o755 });
  return { root, home, homePi, homeClaude, workspace, capsule, repo, harnessRoot, stepAgent, state, probeBin };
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

function assertMarkersReadable(launch: ProbeLaunch, repo: string) {
  assert.equal(launch.cwd, repo);
  assert.equal(launch.markers['AGENTS.md'], 'REPO_MARKER');
  assert.equal(launch.markers['../../AGENTS.md'], 'CAPSULE_MARKER');
  assert.equal(launch.markers['../../../../AGENTS.md'], 'WS_MARKER');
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

test('Pi step sessions read workspace rules while interactive launches stay unrestricted', { timeout: 15_000 }, async t => {
  const fx = setupMarkers(t);
  const oldHome = process.env.HOME;
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fx.home;
  process.env.PI_CODING_AGENT_DIR = fx.homePi;
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  });
  const service = sessions({
    state: fx.state, workspace: fx.workspace,
    adapters: { pi: createPiAdapter(() => fx.probeBin), claude: createClaudeAdapter(() => fx.probeBin) },
  });
  const principal = { kind: 'butler' };

  clearLog(fx.repo);
  const step = await service.start(principal, {
    harness: 'pi', cwd: fx.repo,
    profile: { kind: 'step', env: { PF_STEP: 'build' }, stepAgent: { harnessRoot: fx.harnessRoot, operatorAgentDir: fx.homePi } },
  });
  await service.stop(principal, step);
  const [stepLaunch] = probeLaunches(fx.repo);
  assert.ok(stepLaunch);
  assertNoContextExclusion(stepLaunch.argv);
  assert.equal(stepLaunch.argv[stepLaunch.argv.indexOf('--mode') + 1], 'rpc');
  assert.ok(stepLaunch.argv.some((arg, index, all) => arg === '-e' && all[index + 1]?.endsWith('/pi-extensions/subagents/index.ts')));
  assert.equal(stepLaunch.env.PF_STEP, 'build');
  assert.equal(stepLaunch.env.PI_CODING_AGENT_DIR, fx.stepAgent);
  assert.notEqual(stepLaunch.env.PI_CODING_AGENT_DIR, fx.homePi);
  assert.equal(stepLaunch.env.HOME, fx.home);
  assertMarkersReadable(stepLaunch, fx.repo);
  assert.equal(readFileSync(join(fx.homePi, 'AGENTS.md'), 'utf8').trim(), 'HOME_MARKER');
  assertNoMarkerInTree(fx.stepAgent, 'HOME_MARKER');
  assert.equal(existsSync(join(fx.stepAgent, 'AGENTS.md')), false);

  clearLog(fx.repo);
  const chat = await service.start(principal, { harness: 'pi', cwd: fx.repo });
  await service.stop(principal, chat);
  const [chatLaunch] = probeLaunches(fx.repo);
  assert.ok(chatLaunch);
  for (const flag of ['--no-extensions', '--no-skills', '--no-context-files']) {
    assert.equal(chatLaunch.argv.includes(flag), false, flag);
  }
  assert.ok(chatLaunch.argv.includes('--append-system-prompt'));
  assert.equal(chatLaunch.env.PI_CODING_AGENT_DIR, null);
  assertMarkersReadable(chatLaunch, fx.repo);
});

test('Pi step and ordinary subagents keep isolation flags without the context-file exclusion', { timeout: 15_000 }, async t => {
  const fx = setupMarkers(t);
  const path = process.env.PATH ?? '/usr/bin:/bin';
  const runAgent = async (name: string, env: Record<string, string | undefined>) => {
    const dataRoot = join(fx.root, name);
    mkdirSync(dataRoot, { recursive: true });
    clearLog(fx.repo);
    const fake = fakePi();
    const agents = registerSubagents(fake.pi, {
      root: dataRoot, workspaceRoot: fx.repo, env,
      invocation: { command: process.execPath, args: [fixtureSource] },
      graceMs: 2_000, wakePollMs: 10, inboxScanMs: 50, hostEnv: {},
    })!;
    const ctx = fake.ctx('session-1', fx.repo);
    await fake.emit('session_start', ctx);
    try {
      const result = await fake.tools.get('Agent')!.execute('tool-1',
        { description: 'probe', prompt: 'ok', subagent_type: 'explore' }, undefined, undefined, ctx);
      assert.equal((result.details as { status?: string }).status, 'completed');
    } finally {
      await fake.emit('session_shutdown', ctx);
      await agents.settled();
    }
    const launches = probeLaunches(fx.repo);
    assert.equal(launches.length, 1);
    return launches[0];
  };

  const stepLaunch = await runAgent('step-agent', {
    PATH: path, HOME: fx.home, PI_CODING_AGENT_DIR: fx.stepAgent, PF_STEP: 'build',
  });
  assertNoContextExclusion(stepLaunch.argv);
  for (const flag of ['--no-prompt-templates', '--no-mcp', '--no-approve']) assert.ok(stepLaunch.argv.includes(flag), flag);
  assert.equal(stepLaunch.env.PF_STEP, 'build');
  assert.equal(stepLaunch.env.PI_CODING_AGENT_DIR, fx.stepAgent);
  assert.equal(stepLaunch.env[SUBAGENT_ENV], '1');
  assertMarkersReadable(stepLaunch, fx.repo);
  assertNoMarkerInTree(fx.stepAgent, 'HOME_MARKER');

  const ordinaryLaunch = await runAgent('ordinary-agent', { PATH: path, HOME: fx.home });
  assertNoContextExclusion(ordinaryLaunch.argv);
  for (const flag of ['--no-prompt-templates', '--no-mcp', '--no-approve']) assert.ok(ordinaryLaunch.argv.includes(flag), flag);
  assert.equal(ordinaryLaunch.env.PF_STEP, null);
  assert.equal(ordinaryLaunch.env[SUBAGENT_ENV], '1');
  assertMarkersReadable(ordinaryLaunch, fx.repo);
});

test('Pi task omits the context-file exclusion while Pi draft keeps it', { timeout: 15_000 }, async t => {
  const fx = setupMarkers(t);
  const baseEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: fx.home };

  clearLog(fx.repo);
  const runner = new ExecRunner({
    piBin: fx.probeBin, claudeConfigDir: '', piAgentDir: fx.stepAgent, daemonID: 'd', socketPath: '', hub: 'default',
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
  assertMarkersReadable(taskLaunch, fx.repo);

  clearLog(fx.repo);
  const result = await draftChat({
    candidates: ['pi:m'], system: 'system', prompt: 'prompt', cwd: fx.repo, signal: new AbortController().signal,
    executable: harness => harness === 'pi' ? fx.probeBin : undefined,
    baseEnv: { ...baseEnv, PI_CODING_AGENT_DIR: fx.homePi }, state: join(fx.root, 'draft-state'),
  });
  assert.deepEqual(result, { text: 'probe draft', candidate: 'pi:m' });
  const [draftLaunch] = probeLaunches(fx.repo);
  assert.ok(draftLaunch);
  assert.deepEqual(draftLaunch.argv, ['-p', '--mode', 'json', '--no-session', '--offline', '--no-extensions',
    '--no-approve', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-tools', '--no-context-files',
    '--model', 'm', '--system-prompt', 'system']);
  assertMarkersReadable(draftLaunch, fx.repo);
});
