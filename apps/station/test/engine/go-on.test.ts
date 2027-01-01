// carries: apps/station/src/services.ts packages/session/src/host*.ts packages/execution/src/station/ticket-mail.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Connection } from '@polyforge/execution';
import type { Adapter } from '@polyforge/session/host';
import { formatLane } from '@polyforge/workflow/host';
import { eventually, later } from '../../../../test/fixtures/teardown.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { owner, stationServices } from '../../src/services.ts';

const goOn = '主机刚重启过，后台任务已停。先看做到哪一步，再接着做；做完的不要重做。';

// A prompt says what the fake agent does: 「后台」 leaves a background task, 「定时」 a scheduled one, 「提问」 asks, 「答完」 ends the turn.
type Stall = 'start' | 'prompt';
function agent(prompts: { id: string; text: string }[], events: Map<string, (event: Record<string, unknown>) => void>, stall?: Stall, stalled?: () => void): Adapter {
  return { available: async () => true, async start({ id, onEvent, onExit }) {
    events.set(id, onEvent);
    if (stall === 'start') {
      stalled!();
      await delay(500);
    }
    const closed = Promise.withResolvers<void>();
    return {
      async prompt(text) {
        if (stall === 'prompt') {
          stalled!();
          await closed.promise;
          throw new Error('closed');
        }
        prompts.push({ id, text });
        onEvent({ type: 'agent_start' });
        onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        if (text.includes('后台：')) onEvent({ type: 'background_task', taskId: 'b1', kind: 'bash', status: 'running', label: 'build' });
        if (text.includes('定时：')) onEvent({ type: 'background_task', taskId: 'c1', kind: 'cron', status: 'running', label: 'daily' });
        if (text.includes('提问：')) onEvent({ type: 'extension_ui_request', id: 'q1', method: 'input', title: '用哪个？' });
        if (text.includes('答完')) onEvent({ type: 'agent_settled' });
      },
      async deliver() {}, async abort() { onEvent({ type: 'agent_settled', aborted: true }); }, close() { closed.resolve(); setImmediate(() => onExit()); },
    };
  } };
}

async function host(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-go-on-'));
  later(t, () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const ws = join(dir, 'ws'), lanes = join(dir, 'lanes'), config = join(dir, 'config.toml');
  for (const path of [ws, join(dir, 'remote')]) await mkdir(path);
  await mkdir(join(lanes, 'demo'), { recursive: true });
  await writeFile(join(lanes, 'demo/LANE.md'), formatLane({ format: 1, lane: 'demo', summary: 'fixture', acceptance: 'none', steps: [{ id: 'sync', run: 'tool:sync' }] }, 'body'));
  const tickets = ['wi_wait', 'wi_run'].map((id, index) => ({ id, slug: `p#${index + 1}`, seq: index + 1, project: 'p', bundle_name: 'demo', goal: 'g', status: 'ready' }));
  for (const { id } of tickets) execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(dir, 'remote', `${id}.git`)]);
  const hub = await recordingHub(t, ({ uri, body }) => {
    const answer = (value: unknown) => ({ status: 200, body: JSON.stringify(value) });
    if (uri === '/api/v1/projects/p') return answer({ id: 'p', name: 'p', status: 'active' });
    const ticket = tickets.find(({ id }) => uri.includes(id));
    if (!ticket) return answer({ view: 'items', items: uri.includes('/ready-queue') ? tickets.filter(({ status }) => status === 'ready') : [], total: 0, next_cursor: '', machines: [] });
    if (uri.endsWith('/session-verify')) return answer({ matches: true, status: ticket.status });
    if (!uri.endsWith('/claim')) return answer(ticket);
    ticket.status = 'running';
    return answer({ claim: { repos: [] }, work_item: { ...ticket, lane_pin: JSON.parse(body.toString()).lane_pin } });
  });
  await writeFile(config, `[hub.default]\nserver = "${hub.url}"\n[workspace."${ws}"]\nname = "ws"\nproject.p.hub = "default"\n`, { mode: 0o600 });
  const launch = parseEngineArgs(['--config', config, '--server', hub.url, '--api-key', 'fixture', '--socket', join(dir, 's'), '--machine-id', 'here',
    '--data-dir', join(dir, 'data'), '--workflows-dir', lanes, '--heartbeat-every', '0', '--pi-bin', '/nonexistent/pi', '--git-remote-base', join(dir, 'remote')]);
  return { ws, async boot(paused: boolean, stall?: Stall) {
    const prompts: { id: string; text: string }[] = [], events = new Map<string, (event: Record<string, unknown>) => void>();
    const { promise: stalled, resolve } = Promise.withResolvers<void>(), adapter = agent(prompts, events, stall, resolve);
    const services = stationServices({ workspace: ws, state: join(dir, 'state'), adapters: { pi: adapter, claude: adapter, antigravity: adapter } }, undefined, () => {});
    const engine = await createEngine(launch, { cwd: dir, home: dir, env: { HOME: dir, PATH: process.env.PATH }, log() {}, hostPausedOnStart: () => paused }, services);
    void services.reconcile();
    await engine.start();
    let stopping: Promise<unknown> | undefined;
    const stop = () => stopping ??= engine.shutdown('test').then(() => Promise.all([...services.sessions.hosts.values()].map(host => host.close())));
    later(t, stop);
    return { services, prompts, events, stalled, stop, c: services.hub('default') as Connection };
  } };
}

test('after a pause and a restart each session cut short is told to go on, once', { timeout: 60_000 }, async t => {
  const { ws, boot } = await host(t);
  const first = await boot(false);
  const { sessions } = first.services;
  const say = (id: string, text: string) => sessions.deliver(owner, { id, text });
  const session = async (text: string) => {
    const { id } = await sessions.start(owner, { cwd: ws, harness: 'pi' });
    await say(id, text);
    return id;
  };
  const workflow = sessions.store.create('pi', ws, undefined, { kind: 'workflow', workflow: { id: 'wf_0123456789abcdef' } }).id;
  await sessions.resume(owner, { id: workflow });
  await say(workflow, '改一下');
  const ids: Record<string, string> = { answering: await session('做吧'), background: await session('后台：答完'), workflow, asking: await session('提问：'),
    stopped: await session('后台：做吧'), again: await session('做吧'), woken: await session('后台：做吧'), scheduled: await session('定时：答完'), idle: await session('答完') };
  await sessions.hosts.get(ids.stopped!)!.abort();
  await sessions.hosts.get(ids.again!)!.abort();
  await say(ids.again!, '接着做');
  await sessions.hosts.get(ids.woken!)!.abort();
  first.events.get(ids.woken!)!({ type: 'agent_start' });
  const step = await sessions.start(owner, { cwd: ws, harness: 'pi', profile: { kind: 'step', env: {} } });
  await say(step.id, '做这一步');
  assert.deepEqual([step.dispatch, sessions.hosts.get(step.id)!.status().running], ['step', true]);
  for (const [name, wi] of [['butlerWaiting', 'wi_wait'], ['butlerRunning', 'wi_run']] as const) {
    await first.c.submit(wi);
    await eventually(() => assert.ok(first.prompts.some(({ text }) => text.includes('run.opened') && text.includes(wi)), first.c.starts.failure(wi)));
    ids[name] = first.c.projects.rowFor('p', wi)!.view().sessionId!;
  }
  await first.c.guard.apply('wi_wait', { kind: 'decision', action: 'park', why: 'env: 等用户' }, first.c.guard.get('wi_wait'));
  await first.c.guard.apply('wi_run', { kind: 'tool.started', tool: 'sync', step: 'sync' });
  await first.c.guard.apply('wi_run', { kind: 'tool.done', tool: 'sync', result: { status: 'ff' } });
  assert.deepEqual([sessions.hosts.get(ids.butlerWaiting!)!.status().running, sessions.hosts.get(ids.butlerRunning!)!.status().running], [true, true]);

  first.services.slots.pause();
  const before = first.prompts.length;
  first.services.leaveGoOn();
  const cut = ['answering', 'background', 'workflow', 'again', 'woken', 'butlerWaiting'];
  assert.deepEqual(first.services.mailbox.pending().map(({ address }) => address).sort(), cut.map(name => `session:${ids[name]}`).sort(), 'one letter each, and none for the step session');
  await sessions.stop(owner, { id: step.id });
  await first.stop();
  assert.equal(first.prompts.length, before, 'nothing is delivered to a session about to stop');

  const { services, prompts, c } = await boot(true);
  const told = () => Object.entries(ids).flatMap(([name, id]) => prompts.filter(prompt => prompt.id === id).map(({ text }) => [name, text.includes(goOn)]));
  const once = cut.map(name => [name, true]);
  await eventually(() => assert.deepEqual(told(), once));
  for (const name of cut) assert.equal(services.sessions.hosts.get(ids[name]!)!.status().running, true, `${name} works on it`);
  assert.match(prompts.find(({ id }) => id === ids.answering)!.text, / source=system\]\n/);
  await delay(300);
  assert.deepEqual(told(), once, 'no one else is told');
  services.slots.resume();
  await eventually(() => assert.deepEqual(told(), [...once, ['butlerRunning', false]]));
  assert.ok(prompts.find(({ id }) => id === ids.butlerRunning)!.text.includes('run.recovered'));
  assert.equal(c.guard.get('wi_wait').status, 'needs_owner');
});

for (const [stall, when] of [['start', 'its process was still starting'], ['prompt', 'the letter was being written to it']] as const) {
  test(`a session is told once when the host stops again while ${when}`, { timeout: 60_000 }, async t => {
    const { ws, boot } = await host(t);
    const first = await boot(false);
    const { id } = await first.services.sessions.start(owner, { cwd: ws, harness: 'pi' });
    await first.services.sessions.deliver(owner, { id, text: '做吧' });
    first.services.slots.pause();
    first.services.leaveGoOn();
    await first.stop();

    const second = await boot(true, stall);
    await second.stalled;
    second.services.leaveGoOn();
    await second.stop();
    assert.deepEqual(second.prompts, []);

    const third = await boot(true);
    await eventually(() => assert.equal(third.prompts.length, 1));
    await delay(300);
    assert.deepEqual(third.prompts.map(prompt => [prompt.id, prompt.text.includes(goOn)]), [[id, true]]);
  });
}
