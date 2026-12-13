import { Guard, Slots } from '@polyforge/execution';

const [root, point, json] = process.argv.slice(2);
const guard = new Guard({ root, hub: 'local', slots: new Slots({ job: 1, task: 1, heavy: 1 }),
  stepTimeoutMs: 30000, async stop() {}, bus: { publish() {} }, pendingwrites: { async enqueue() {} } });
await guard.recover();
if (point) {
  await guard.open('W1', { project: 'scenario', header: JSON.parse(json) }, {});
  const run = await guard.apply('W1', point === 'session'
    ? { kind: 'step.started', step: 'a', session: 's' }
    : { kind: 'tool.started', tool: 'merge' });
  process.on('message', () => {});
  process.send({ point: run.tool ?? run.awaiting, seq: run.seq });
}
