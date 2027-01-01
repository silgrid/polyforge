// carries: packages/session/src/agent-listeners.ts packages/session/src/service/agent-delivery.ts apps/station/src/services.ts packages/automation/src/events.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { run } from '@polyforge/pf/kernel';
import { eventually, later } from '../../../../test/fixtures/teardown.ts';

const hostEntry = fileURLToPath(new URL('./agent-listeners-kill9-host.ts', import.meta.url));
const T = { timeout: 60_000 };

function setupDir(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'listeners-kill9-'));
  later(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const state = join(root, 'state');
  const workspace = join(root, 'workspace');
  mkdirSync(state, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(state, 'agents.json'), JSON.stringify({
    builtin: { migrated: { retiredBuiltins: true } },
    own: [{ id: 'review', name: '代审', note: '', prompt: '收到就处理。' }],
  }, null, 2));
  writeFileSync(join(state, 'agent-listeners.json'), JSON.stringify({
    review: {
      on: true,
      listeners: [{
        id: 'l-kill9',
        topic: 'kill9.topic',
        workspace,
        text: '收到就处理',
      }],
    },
  }, null, 2));
  return { root, state, workspace, socket: join(root, 'station.sock'), delivered: join(root, 'delivered.jsonl'), ready: join(root, 'ready') };
}

function startHost(t: TestContext, root: string, mode: 'pause-before-prompt' | 'hold-after-echo' | 'normal') {
  const ready = join(root, 'ready');
  if (existsSync(ready)) unlinkSync(ready);
  const child = spawn(process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning', hostEntry], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TEST_ROOT: root, TEST_MODE: mode },
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  later(t, () => {
    try { child.kill('SIGKILL'); } catch {}
  });
  return {
    child,
    stderr: () => stderr,
    async waitReady() {
      await eventually(() => assert.equal(existsSync(ready), true, stderr));
    },
    async kill9() {
      const exiting = once(child, 'exit');
      process.kill(child.pid!, 'SIGKILL');
      const [, signal] = await exiting;
      assert.equal(signal, 'SIGKILL');
    },
  };
}

async function sendEvent(root: string, socket: string, id: string, title: string) {
  let stdout = '';
  let stderr = '';
  const code = await run(['event', 'send', '--topic', 'kill9.topic', '--id', id, '--title', title, '--json'], {
    stdin: { readAll: () => Buffer.alloc(0) },
    cwd: root,
    stdout: { write: (text: string) => { stdout += text; return true; } },
    stderr: { write: (text: string) => { stderr += text; return true; } },
    env: {
      PATH: process.env.PATH ?? '',
      HOME: root,
      XDG_CONFIG_HOME: join(root, 'config'),
      POLYFORGE_DATA_DIR: join(root, 'data'),
      PF_DAEMON_SOCKET: socket,
    },
  } as never);
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout) as { eventId: string };
}

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
}

test('SIGKILL after event is saved but before delivery delivers exactly once after restart', T, async t => {
  const { root, state, socket, delivered } = setupDir(t);
  const first = startHost(t, root, 'pause-before-prompt');
  await first.waitReady();

  const { eventId } = await sendEvent(root, socket, 'k1', 'Before delivery');
  await eventually(() => {
    const rows = readJsonl<{ op: string; event?: { eventId: string } }>(join(state, 'events.jsonl'));
    assert.ok(rows.some(r => r.op === 'event' && r.event?.eventId === eventId));
    assert.ok(rows.some(r => r.op === 'assign'));
  });
  assert.equal(readJsonl(delivered).length, 0);

  await first.kill9();

  const second = startHost(t, root, 'normal');
  await second.waitReady();
  await eventually(() => {
    const rows = readJsonl<{ op: string; eventId?: string }>(join(state, 'events.jsonl'));
    assert.ok(rows.some(r => r.op === 'consume' && r.eventId === eventId));
  });
  await delay(250);
  const prompts = readJsonl<{ sessionId: string; text: string }>(delivered);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!.text, /Before delivery/);
  await second.kill9();
});

test('SIGKILL after session echoes prompt but before consumed is recorded does not deliver a second time after restart', T, async t => {
  const { root, state, socket, delivered } = setupDir(t);
  const first = startHost(t, root, 'hold-after-echo');
  await first.waitReady();

  const { eventId } = await sendEvent(root, socket, 'k2', 'After echo before consumed');
  let sessionId = '';
  await eventually(() => {
    const rows = readJsonl<{ op: string; eventId?: string; sessionId?: string }>(join(state, 'events.jsonl'));
    const assigned = rows.find(r => r.op === 'assign' && r.eventId === eventId);
    assert.ok(assigned?.sessionId);
    sessionId = assigned.sessionId;
    const history = readFileSync(join(state, 'sessions', sessionId, 'history.jsonl'), 'utf8');
    assert.ok(history.includes(`event:l-kill9:${eventId}`));
  });
  assert.equal(readJsonl<{ op: string }>(join(state, 'events.jsonl')).some(r => r.op === 'consume'), false);
  assert.equal(readJsonl(delivered).length, 1);

  await first.kill9();

  const second = startHost(t, root, 'normal');
  await second.waitReady();
  await eventually(() => {
    const rows = readJsonl<{ op: string; eventId?: string }>(join(state, 'events.jsonl'));
    assert.ok(rows.some(r => r.op === 'consume' && r.eventId === eventId));
  });
  await delay(300);
  const prompts = readJsonl<{ sessionId: string; text: string }>(delivered);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.sessionId, sessionId);
  await second.kill9();
});
