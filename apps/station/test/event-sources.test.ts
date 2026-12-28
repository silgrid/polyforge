import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBus, topics, type Message } from '@polyforge/events';
import { Guard, Slots } from '@polyforge/execution';
import type { Adapter } from '@polyforge/session/service';
import { bindEventSources, pollEvents } from '../src/events.ts';
import { owner, stationServices } from '../src/services.ts';

test('session and guard state feed both in-process notifications and socket resets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'events-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bus = createBus();
  const slots = new Slots({ job: 1, task: 1, heavy: 1 }, bus);
  const guard = new Guard({
    hub: 'local', root, slots, stepTimeoutMs: 0, bus,
    pendingwrites: { enqueue: async () => {} }, stop: async () => {},
  });
  const adapter: Adapter = {
    available: async () => true,
    async start({ onEvent }) {
      return {
        async prompt(text) {
          onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          onEvent({ type: 'prompt_done' });
        },
        async abort() {}, close() {},
      };
    },
  };
  const principal = { kind: 'user' };
  const { sessions: service } = stationServices({ state: root, workspace: root, adapters: { pi: adapter, claude: adapter } }, bus);
  const { id } = await service.start(principal, { harness: 'pi', cwd: root, profile: { kind: 'step', env: {} } });
  t.after(() => service.stop(principal, { id }));
  const events = bindEventSources(bus, { sessions: service, guard: () => guard, slots, principal });
  const run = topics.run('local', 'w');
  const session = topics.session(id);
  const project = topics.wi('local', 'lib');
  const selection = [run, session, project, 'host'];
  const messages: Message[] = [];
  const stop = bus.subscribe(selection, { epoch: bus.epoch, seq: 0 }, event => messages.push(event));
  events.submitted('local', 'lib', 'w');
  events.closed('local', 'lib', 'w');
  await slots.acquire('job', 'local/w');
  await guard.open('w', { project: 'lib', header: { lane: 'build', steps: [{ id: 'test', run: 'session' }] } }, {});
  events.progress('local', 'w', { step: 'test' });
  await service.deliver(principal, { id, text: 'test' });
  stop();
  for (const kind of ['wi.submitted', 'wi.closed', 'slots.changed', 'run.opened', 'step.progress', 'step.ended']) {
    assert.ok(messages.some(e => 'kind' in e && e.kind === kind), kind);
  }
  assert.ok(!messages.some(e => 'kind' in e && e.kind === 'session.row'));
  const [reset] = await pollEvents(bus, new URLSearchParams({ topics: selection.join(',') }));
  assert.ok('reset' in reset);
  assert.deepEqual(reset.snapshot[run], guard.get('w'));
  assert.deepEqual(reset.snapshot[session], service.history(principal, { id }));
  assert.deepEqual(reset.snapshot.host, { paused: false, job: 1, task: 0, heavy: 0 });
});

test('会话行不进事件环，信箱照旧收到', async t => {
  const root = await mkdtemp(join(tmpdir(), 'events-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapter: Adapter = {
    available: async () => true,
    async start({ onEvent }) {
      return {
        async prompt(text, _images, requestId) {
          onEvent({ type: 'message_end', message: { role: 'user', requestId, content: [{ type: 'text', text }] } });
          for (let n = 0; n < 50; n++) onEvent({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(n) }] } });
          onEvent({ type: 'prompt_done' });
        },
        async abort() {}, close() {},
      };
    },
  };
  const { bus, sessions, mailbox } = stationServices({ state: root, workspace: root, adapters: { pi: adapter, claude: adapter } });
  const { id } = await sessions.start(owner, { harness: 'pi', cwd: root });
  t.after(() => sessions.stop(owner, { id }));
  const topic = topics.session(id), kinds: string[] = [], before = { epoch: bus.epoch, seq: 0 };
  t.after(bus.subscribe([topic], before, event => { if ('kind' in event) kinds.push(event.kind); }));
  const human = mailbox.local({ kind: 'user' });
  const letter = await human.send({ to: `session:${id}`, text: 'hello' });
  assert.equal((await human.status(letter.id)).state, 'delivered', 'the session line of its message reached the mailbox');
  assert.ok(sessions.history(owner, { id }).rows.length > 0);
  assert.deepEqual(kinds, []);
});
