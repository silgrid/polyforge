// carries: packages/session/src/adapters/session-rules.ts packages/session/src/adapters/claude.ts packages/session/src/adapters/codex.ts packages/session/src/adapters/pi.ts packages/session/src/access/antigravity.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { later } from '../../../../test/fixtures/teardown.ts';
import { antigravityPolicy } from '../access/antigravity.ts';
import { createAcpAdapter } from './acp.ts';
import { createCodexAdapter } from './codex.ts';
import { claude } from './fixtures/claude-adapter.ts';
import { createPiAdapter } from './pi.ts';
import type { Adapter } from './types.ts';

type Row = Record<string, any>;
const agentPrompt = '只看不改。', carried = `这个会话中途换了 Harness。\n\n用户：\n${'代号是蓝鲸。'.repeat(2_000)}`;

/** What each harness was given as its rules at every start, as its own process saw it. */
const harnesses: Record<string, { file: string; vars?(binary: string, log: string): Record<string, string>; adapter(binary: string, state: string, log: string): Adapter; given(row: Row): string | undefined;
  /** Whether a second start took up what the first left. */
  resumed(rows: Row[], state: string): unknown }> = {
  'Claude Code': { file: 'claude.mjs', vars: (binary, log) => ({ PF_STATION_CLAUDE: binary, PF_STATION_CLAUDE_FIXTURE_LOG: log }), adapter: () => claude,
    given: ({ args = [] }) => args[args.indexOf('--append-system-prompt') + 1], resumed: rows => rows.some(({ args }) => args?.includes('--resume')) },
  Codex: { file: 'codex.mjs', adapter: (binary, state) => createCodexAdapter(() => binary, state, () => true), given: ({ params }) => params?.developerInstructions,
    resumed: rows => rows.some(({ method }) => method === 'thread/resume') },
  Pi: { file: 'pi.mjs', vars: (_, log) => ({ PF_STATION_PI_FIXTURE_ARGS: log, PF_STATION_PI_FIXTURE_TRANSCRIPT: '1' }), adapter: binary => createPiAdapter(() => binary),
    given: ({ args = [] }) => args[args.indexOf('--append-system-prompt') + 1],
    resumed(_, state) {
      const messages = readFileSync(join(state, 'runtime', 'native.jsonl'), 'utf8').trim().split('\n').slice(1).map(line => JSON.parse(line));
      assert.equal(messages.length, 2);
      return messages.every(({ parentId }, at) => parentId === (messages[at - 1]?.id ?? null));
    } },
  Antigravity: { file: 'acp.mjs', adapter: (binary, _, log) => createAcpAdapter(() => binary, { env: { S4_ACP_FIXTURE_LOG: log }, policy: antigravityPolicy }),
    given: ({ message }) => message?.params?._meta?.antigravity?.systemPrompt?.append,
    resumed: rows => rows.some(({ message }) => message?.method === 'session/resume') },
};

async function starts(t: TestContext, { file, vars, adapter, given, resumed }: typeof harnesses[string]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-carried-'))), binary = join(root, file), log = join(root, 'log.jsonl');
  const input = { id: randomUUID(), cwd: join(root, 'work'), stateDir: join(root, 'state', 'runtime'), access: undefined, agentPrompt, carried };
  for (const dir of [input.cwd, input.stateDir]) await mkdir(dir, { recursive: true });
  await copyFile(new URL(`./fixtures/${file}`, import.meta.url), binary);
  await chmod(binary, 0o700);
  const env = { HOME: join(root, 'home'), POLYFORGE_DATA_DIR: join(root, 'data'), ...vars?.(binary, log) }, saved = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  later(t, async () => {
    for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  for (let start = 0; start < 2; start++) {
    const settled = Promise.withResolvers<void>(), exit = Promise.withResolvers<Error | undefined>();
    const runtime = await adapter(binary, join(root, 'state'), log).start({ ...input, onExit: exit.resolve, onEvent(event) { if (event.type === 'agent_settled') settled.resolve(); } });
    await runtime.prompt('你好', []);
    await settled.promise;
    runtime.close();
    await exit.promise;
  }
  const rows = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Row);
  assert.ok(resumed(rows, join(root, 'state')), 'the second start took up the first');
  return rows.flatMap(row => given(row) ?? []);
}

for (const [name, harness] of Object.entries(harnesses)) {
  test(`${name} is told the agent's prompt and what was carried, when a session begins and when it goes on`, { timeout: 30_000 }, async t => {
    const rules = await starts(t, harness);
    assert.equal(rules.length, 2);
    for (const given of rules) assert.ok(given.includes(agentPrompt) && given.endsWith(carried), given.slice(-200));
  });
}
