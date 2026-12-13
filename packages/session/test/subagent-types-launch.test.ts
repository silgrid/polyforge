// carries: packages/session/src/adapters/claude-subagents.ts, packages/session/src/adapters/claude.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { claude } from '../src/adapters/fixtures/claude-adapter.ts';
import { claudeAgentsFile, claudeSubagentArgs, readClaudeSubagents } from '../src/adapters/claude-subagents.ts';

const noop = () => {};

test('a native Claude start passes the compiled types as --agents; nothing when there are none or subagents are off', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-subagent-types-launch-'));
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
  async function agentsArg(): Promise<string | undefined> {
    const before = (await launches()).length;
    const { promise: exit, resolve: onExit } = Promise.withResolvers<Error | undefined>();
    const runtime = await claude.start({ id: randomUUID(), cwd, stateDir, access: undefined, onEvent: noop, onExit });
    const deadline = Date.now() + 5000;
    while ((await launches()).length === before && Date.now() < deadline) await pause(10);
    runtime.close();
    assert.equal(await exit, undefined);
    const args = (await launches()).at(-1)!.args as string[];
    return args.includes('--agents') ? args[args.indexOf('--agents') + 1] : undefined;
  }
  assert.equal(await agentsArg(), undefined);
  await mkdir(dataRoot, { recursive: true });
  await writeFile(claudeAgentsFile(dataRoot), '{"reviewer":{"description":"d","prompt":"p","tools":["Read"]}}\n');
  assert.equal(await agentsArg(), claudeAgentsFile(dataRoot));
  assert.deepEqual(readClaudeSubagents(dataRoot), { enabled: true, limit: null, model: null, agents: claudeAgentsFile(dataRoot) });
  assert.deepEqual(claudeSubagentArgs({ enabled: true, limit: 2, model: null, agents: '/x.json' }),
    ['--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1","CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS":"2"}}', '--agents', '/x.json']);
  assert.deepEqual(claudeSubagentArgs({ enabled: false, limit: null, model: null, agents: '/x.json' }), ['--disallowedTools=Agent,Workflow']);
});
