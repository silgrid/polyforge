import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { harnessFacts } from '@polyforge/contract';
import { sessions, type Adapter, type RuntimeInput } from '@polyforge/session/service';

const principal = { kind: 'butler' } as const;

test('a step delivers and resumes on one durable timeline without persisting its launch environment', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  let started!: RuntimeInput;
  const adapter: Adapter = {
    available: async () => true,
    taskLaunch: async () => ({ binary: process.execPath }),
    async start(input) {
      started = input;
      return {
        async prompt(text) {
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          input.onEvent({ type: 'prompt_done' });
        },
        async abort() {}, close() {},
      };
    },
  };
  const options = { state, workspace: state, adapters: { pi: adapter, claude: adapter } };
  const operatorAgentDir = join(state, 'operator');
  mkdirSync(operatorAgentDir);
  writeFileSync(join(operatorAgentDir, 'models.json'), '{}');
  writeFileSync(join(operatorAgentDir, 'auth.json'), '{}');
  const harnessRoot = join(state, 'cells', 'demo');
  const bin = join(state, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'pf'), '', { mode: 0o755 });
  const profile = { kind: 'step', env: { PF_STEP: 'build' }, stepAgent: { harnessRoot, operatorAgentDir },
    commandPath: `/tools:${bin}`, stationPath: `${bin}:/other` } as const;
  const first = sessions(options);
  const { id } = await first.start(principal, { harness: 'pi', cwd: state, profile });
  assert.equal(started.dispatch?.env.PF_STEP, 'build');
  assert.equal(started.dispatch?.env.PATH, `${bin}:${dirname(process.execPath)}:/tools`);
  const agent = join(harnessRoot, 'step-agent');
  assert.equal(started.dispatch?.env.PI_CODING_AGENT_DIR, agent);
  assert.equal(readFileSync(join(agent, 'models.json'), 'utf8'), '{}');
  await first.deliver(principal, { id, text: 'first' });
  first.stop(principal, { id });
  const next = sessions(options);
  assert.doesNotMatch(JSON.stringify(next.list(principal)), /PF_STEP/);
  await assert.rejects(next.resume(principal, { id }));
  writeFileSync(join(operatorAgentDir, 'models.json'), '{"providers":{}}');
  await next.resume(principal, { id, profile: { ...profile, commandPath: '/changed' } });
  assert.equal(readFileSync(join(agent, 'models.json'), 'utf8'), '{"providers":{}}');
  assert.equal(started.dispatch?.env.PATH, `${bin}:${dirname(process.execPath)}:/changed`);
  await next.deliver(principal, { id, text: 'continued' });
  const page = next.history(principal, { id, tail: 1 });
  assert.equal(page.hasMore, true);
  assert.equal(page.rows[0]?.kind, 'message');
  assert.match(JSON.stringify(page.rows), /continued/);
  assert.match(JSON.stringify(next.history(principal, { id, before: page.before })), /first/);
  next.stop(principal, { id });
});

test('task admission refuses a harness whose facts deny task use before taskLaunch', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-task-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  let launches = 0;
  const adapter: Adapter = {
    available: async () => true,
    taskLaunch: async () => { launches++; return { binary: process.execPath }; },
    async start() { throw new Error('task admission should refuse before start'); },
  };
  const facts = {
    ...harnessFacts,
    claude: { ...harnessFacts.claude, uses: { ...harnessFacts.claude.uses, task: false } },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter }, facts });
  await assert.rejects(service.tasks.run(principal, { harness: 'claude', cwd: state, env: {}, text: 'x' }),
    /does not support task/);
  assert.equal(launches, 0);
});
