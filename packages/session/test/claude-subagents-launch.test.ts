// carries: packages/session/src/adapters/claude-subagents.ts, packages/session/src/adapters/claude.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { claude } from '../src/adapters/fixtures/claude-adapter.ts';
import { claudeSubagentArgs, claudeSubagentsFile, readClaudeSubagents } from '../src/adapters/claude-subagents.ts';

const noop = () => {};

test('the published values map onto the Claude options measured in CSA §1', async t => {
  // Owner 12-02: a Claude subagent never starts subagents (Claude's default allows 3 levels, CSA K14/K15b).
  assert.deepEqual(claudeSubagentArgs({ enabled: true, limit: null, model: null }), ['--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1"}}']);
  assert.deepEqual(claudeSubagentArgs({ enabled: false, limit: 4, model: 'inherit' }), ['--disallowedTools=Agent,Workflow']);
  assert.deepEqual(claudeSubagentArgs({ enabled: true, limit: 4, model: null }),
    ['--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1","CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS":"4"}}']);
  assert.deepEqual(claudeSubagentArgs({ enabled: true, limit: null, model: 'inherit' }),
    ['--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1","CLAUDE_CODE_SUBAGENT_MODEL":"inherit","CLAUDE_CODE_SUBAGENT_MODEL_FORCE":"1"}}']);
  assert.deepEqual(claudeSubagentArgs({ enabled: true, limit: 2, model: { model: 'opus', effort: 'low' } }), ['--settings',
    '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1","CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS":"2","CLAUDE_CODE_SUBAGENT_MODEL":"opus","CLAUDE_CODE_SUBAGENT_MODEL_FORCE":"1","CLAUDE_CODE_SUBAGENT_EFFORT":"low"}}']);
  // What a start reads: a missing, unreadable or invalid file (or field) is Claude's own behaviour.
  const root = await mkdtemp(join(tmpdir(), 'station-claude-subagents-read-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(readClaudeSubagents(root), { enabled: true, limit: null, model: null });
  await writeFile(claudeSubagentsFile(root), '{"enabled":');
  assert.deepEqual(readClaudeSubagents(root), { enabled: true, limit: null, model: null });
  await writeFile(claudeSubagentsFile(root), JSON.stringify({ enabled: 'no', limit: 99, model: { model: '--evil' } }));
  assert.deepEqual(readClaudeSubagents(root), { enabled: true, limit: null, model: null });
  // An older release's `tier` field is not read (polyforge#316).
  await writeFile(claudeSubagentsFile(root), JSON.stringify({ enabled: true, limit: 3, model: { model: 'opus', effort: 'minimal', tier: 'x' } }));
  assert.deepEqual(readClaudeSubagents(root), { enabled: true, limit: 3, model: { model: 'opus' } });
});

test('a native Claude start passes the published subagent settings; without them only the nesting limit', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-claude-subagents-launch-'));
  const cwd = join(root, 'work');
  const stateDir = join(root, 'runtime');
  const executable = join(root, 'claude.mjs');
  const log = join(root, 'fixture.jsonl');
  const vars = { PF_STATION_CLAUDE: executable, PF_STATION_CLAUDE_FIXTURE_LOG: log, HOME: join(root, 'home'),
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter) };
  const previous = Object.keys(vars).map(key => [key, process.env[key]] as const);
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  Object.assign(process.env, vars);
  await Promise.all([mkdir(cwd), mkdir(stateDir)]);
  await copyFile(new URL('../src/adapters/fixtures/claude.mjs', import.meta.url), executable);
  await chmod(executable, 0o700);
  const dataRoot = join(root, 'home', '.pi', 'agent', 'polyforge');
  const launches = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(row => row.kind === 'launch');
  async function launchArgs(): Promise<string[]> {
    const before = (await launches()).length;
    const { promise: exit, resolve: onExit } = Promise.withResolvers<Error | undefined>();
    const runtime = await claude.start({ id: randomUUID(), cwd, stateDir, access: undefined, onEvent: noop, onExit });
    const deadline = Date.now() + 5000;
    while ((await launches()).length === before && Date.now() < deadline) await pause(10);
    runtime.close();
    assert.equal(await exit, undefined);
    const args = (await launches()).at(-1)!.args as string[];
    // The subagent options come before the permission options (claude.test.ts compares the last eight arguments).
    assert.deepEqual(args.slice(-8, -2), ['--permission-mode', 'bypassPermissions', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio']);
    return args;
  }
  const subagentArgs = (args: string[]) => args.filter((arg, index) => arg.startsWith('--disallowedTools') || arg === '--settings' ||
    args[index - 1] === '--settings');
  assert.deepEqual(subagentArgs(await launchArgs()), ['--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1"}}']);
  await mkdir(dataRoot, { recursive: true });
  await writeFile(claudeSubagentsFile(dataRoot), JSON.stringify({ enabled: true, limit: 6, model: 'inherit' }));
  assert.deepEqual(subagentArgs(await launchArgs()), ['--settings',
    '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1","CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS":"6","CLAUDE_CODE_SUBAGENT_MODEL":"inherit","CLAUDE_CODE_SUBAGENT_MODEL_FORCE":"1"}}']);
  await writeFile(claudeSubagentsFile(dataRoot), JSON.stringify({ enabled: false, limit: 6, model: 'inherit' }));
  assert.deepEqual(subagentArgs(await launchArgs()), ['--disallowedTools=Agent,Workflow']);
});
