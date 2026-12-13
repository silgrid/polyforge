// carries: packages/session/src/pi-steer.ts apps/station/src/station.ts packages/session/src/pi-extensions.ts
// The page's steer for a running Pi sub-agent: the inbox exchange with the extension (an answering stand-in here; the
// extension's side is pi-extensions/test/subagents.test.ts), its refusals and unknown outcome, `steerable` on the
// host's background_task, and the route behind the session's auth.
import assert from 'node:assert/strict';
import { GoRawJSON } from '@polyforge/kernel';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { piBackgroundTask } from '../src/pi-extensions.ts';
import { steerMessage, steerPiSubagent } from '../src/pi-steer.ts';
import { backgroundTask } from '../src/tool-projection.ts';

const startTime = (pid: number) => {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
};

/** A private HOME holding one sub-agent's directory as the extension keeps it, with a live process as its guard. */
async function agentHome(t: TestContext, record: Record<string, unknown> = {}, inbox = true) {
  const home = await mkdtemp(join(tmpdir(), 'pf-pi-steer-'));
  const old = process.env.HOME;
  process.env.HOME = home;
  const sleeper = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  sleeper.unref();
  await once(sleeper, 'spawn');
  t.after(async () => {
    sleeper.kill('SIGKILL');
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
    await rm(home, { recursive: true, force: true });
  });
  const sessionId = randomUUID();
  const agentId = randomUUID();
  const dir = join(home, '.pi', 'agent', 'polyforge', 'subagents', sessionId, agentId);
  await mkdir(inbox ? join(dir, 'inbox') : dir, { recursive: true });
  await writeFile(join(dir, 'agent.json'), JSON.stringify({ agentId, sessionId, status: 'running', childPid: sleeper.pid,
    childStart: startTime(sleeper.pid!), ...record }));
  return { home, sessionId, agentId, dir, inbox: join(dir, 'inbox'), sleeper };
}

/** Answers each request in `inbox` as the extension does: takes it, then writes `answer(message)` as its ack. */
function answering(t: TestContext, inbox: string, answer: (message: unknown) => object | undefined, seen: unknown[] = []) {
  const handle = () => {
    let names: string[];
    try { names = readdirSync(inbox); } catch { return; }
    for (const name of names) {
      if (!name.endsWith('.req.json')) continue;
      const path = join(inbox, name);
      let message: unknown;
      try {
        message = JSON.parse(readFileSync(path, 'utf8')).message;
        unlinkSync(path);
      } catch { continue; }
      seen.push(message);
      const reply = answer(message);
      if (!reply) continue;
      const id = name.slice(0, -'.req.json'.length);
      writeFileSync(join(inbox, `${id}.ack.tmp`), JSON.stringify(reply));
      renameSync(join(inbox, `${id}.ack.tmp`), join(inbox, `${id}.ack.json`));
    }
  };
  const watcher = watch(inbox, handle);
  t.after(() => watcher.close());
  return seen;
}

test('a steer is written to the agent\'s inbox and resolves with the extension\'s answer; the answer is removed', async t => {
  const { sessionId, agentId, inbox } = await agentHome(t);
  const seen = answering(t, inbox, () => ({ disposition: 'queued' }));
  assert.deepEqual(await steerPiSubagent(sessionId, agentId, 'look at src/ too'), { disposition: 'queued' });
  assert.deepEqual(seen, ['look at src/ too']);
  assert.deepEqual(readdirSync(inbox), [], 'nothing left behind');
});

test('the extension\'s refusals: ended and not-steerable are 409, invalid is 400; all outcome refused', async t => {
  const { sessionId, agentId, inbox } = await agentHome(t);
  let reply: object = { error: 'ended', message: 'The subagent has finished.' };
  answering(t, inbox, () => reply);
  await assert.rejects(steerPiSubagent(sessionId, agentId, 'x'), { httpStatus: 409, detail: '子 Agent 已经结束，插话未送达。', extra: new GoRawJSON('{"ok":false,"outcome":"refused"}') });
  reply = { error: 'not-steerable', message: 'other process' };
  await assert.rejects(steerPiSubagent(sessionId, agentId, 'x'), { httpStatus: 409, detail: /另一个 Pi 进程/ });
  reply = { error: 'invalid', message: 'steer_subagent: message exceeds 8 KiB.' };
  await assert.rejects(steerPiSubagent(sessionId, agentId, 'x'), { httpStatus: 400, detail: /message exceeds 8 KiB/ });
});

test('no answer in time: a request never taken is withdrawn (refused); one taken but unanswered is 504 (unknown)', async t => {
  const { sessionId, agentId, inbox } = await agentHome(t);
  const started = Date.now();
  await assert.rejects(steerPiSubagent(sessionId, agentId, 'x', 300), { httpStatus: 409, detail: '子 Agent 没有响应，插话未送达。', extra: new GoRawJSON('{"ok":false,"outcome":"refused"}') });
  assert.ok(Date.now() - started >= 300);
  assert.deepEqual(readdirSync(inbox), [], 'withdrawn');
  answering(t, inbox, () => undefined);
  await assert.rejects(steerPiSubagent(sessionId, agentId, 'x', 300), (error: any) => error.httpStatus === 504 && error.extra === undefined);
});

test('an agent that is not running, whose process is gone, without an inbox, or outside the data root is refused or not found', async t => {
  const ended = await agentHome(t, { status: 'completed' });
  await assert.rejects(steerPiSubagent(ended.sessionId, ended.agentId, 'x'), { httpStatus: 409, detail: '子 Agent 已经结束，插话未送达。' });
  assert.equal(existsSync(join(ended.inbox)) && readdirSync(ended.inbox).length, 0, 'nothing written');
  const gone = await agentHome(t, { childStart: 1 });
  await assert.rejects(steerPiSubagent(gone.sessionId, gone.agentId, 'x'), { httpStatus: 409 });
  const other = await agentHome(t, { sessionId: 'another-session' });
  await assert.rejects(steerPiSubagent(other.sessionId, other.agentId, 'x'), { httpStatus: 409 });
  const noInbox = await agentHome(t, {}, false);
  await assert.rejects(steerPiSubagent(noInbox.sessionId, noInbox.agentId, 'x'), { httpStatus: 409, detail: '这个子 Agent 不接受插话。' });
  await assert.rejects(steerPiSubagent(noInbox.sessionId, '..', 'x'), { httpStatus: 404 });
  await assert.rejects(steerPiSubagent(noInbox.sessionId, randomUUID(), 'x'), { httpStatus: 404 });
});

test('the body is {message}: trimmed, 1–8192 bytes of UTF-8', () => {
  assert.equal(steerMessage({ message: '  go on  ' }), 'go on');
  assert.equal(steerMessage({ message: '中'.repeat(2730) }).length, 2730);
  for (const body of [{}, { message: '' }, { message: '   ' }, { message: 1 }, { message: 'x'.repeat(8193) }, { message: '中'.repeat(2731) },
    { message: 'ok', extra: true }]) {
    assert.throws(() => steerMessage(body), { httpStatus: 400 }, JSON.stringify(body).slice(0, 40));
  }
});

test('a running sub-agent entry (foreground or background) is steerable; an ended one and a command are not', () => {
  const entry = (customType: string, data: Record<string, unknown>) => ({ type: 'custom', customType, data });
  const running = piBackgroundTask(entry('polyforge.subagent', { agentId: 'a', description: 'scan', status: 'running', background: false }));
  assert.equal(running?.steerable, true);
  assert.deepEqual(backgroundTask(running), { taskId: 'a', kind: 'agent', status: 'running', label: 'scan', detail: 'transcript', steerable: true });
  for (const status of ['completed', 'failed', 'stopped', 'interrupted']) {
    const task = piBackgroundTask(entry('polyforge.subagent', { agentId: 'a', description: 'scan', status }));
    assert.equal(task?.steerable, undefined, status);
  }
  assert.equal(piBackgroundTask(entry('polyforge.bg-task', { id: 'b', command: 'ls', status: 'running' }))?.steerable, undefined);
  // The projection keeps it only on a running agent.
  assert.equal(backgroundTask({ taskId: 'b', kind: 'bash', status: 'running', label: 'ls', steerable: true })?.steerable, undefined);
  assert.equal(backgroundTask({ taskId: 'a', kind: 'agent', status: 'completed', label: 'x', steerable: true })?.steerable, undefined);
  assert.equal(backgroundTask({ taskId: 'a', kind: 'agent', status: 'running', label: 'x', steerable: 'yes' })?.steerable, undefined);
});
