import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBus, topics, type Message } from '@polyforge/events';
import { Guard, Slots } from '@polyforge/execution';
import { sessions, type Adapter } from '@polyforge/session/service';
import { bindEventSources, pollEvents } from '../src/events.ts';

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
  const service = sessions({ state: root, workspace: root, adapters: { pi: adapter, claude: adapter }, publish: bus.publish });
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
  for (const kind of ['wi.submitted', 'wi.closed', 'slots.changed', 'run.opened', 'step.progress', 'session.row', 'step.ended']) {
    assert.ok(messages.some(e => 'kind' in e && e.kind === kind), kind);
  }
  const [reset] = await pollEvents(bus, new URLSearchParams({ topics: selection.join(',') }));
  assert.ok('reset' in reset);
  assert.deepEqual(reset.snapshot[run], guard.get('w'));
  assert.deepEqual(reset.snapshot[session], service.history(principal, { id }));
  assert.deepEqual(reset.snapshot.host, { paused: false, job: 1, task: 0, heavy: 0 });
});
