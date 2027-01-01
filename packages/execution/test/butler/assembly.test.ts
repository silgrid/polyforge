import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createBus, topics } from '@polyforge/events';
import { pendingwrites } from '@polyforge/hub';
import { butlerAddress, createMailbox } from '@polyforge/messaging';
import { sessions, type Adapter } from '@polyforge/session/host';
import { workflow, formatLane } from '@polyforge/workflow/host';
import { Guard, Slots, ticketButler, ticketRepoRulesLine, type ButlerTurn, type DecisionComment } from '../../src/index.ts';

test('the scoped session gets frozen lane paths on workflow events without handbook or lane text, leaving mailbox unread untouched', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'butler-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const factory = join(import.meta.dirname, '../../../../workflows');
  const { handbook, lanes, stepHeader } = workflow({ factory, custom: join(workspace, 'custom-workflows') });
  assert.match(await handbook.read('common'), /取消必须先得到用户明确同意/);
  const ticketOpening = await stepHeader('step-header.md', ticketRepoRulesLine);
  assert.ok(ticketOpening.startsWith(
    '## 工作原则\n\nFirst read each `repos/<repo>/AGENTS.md` (else `CLAUDE.md`): '
    + 'its project rules bind too and win any conflict, noted in your artifact.\n\n1. **Simple.**',
  ));
  await mkdir(join(workspace, 'custom-workflows', '_butler'), { recursive: true });
  await writeFile(join(workspace, 'custom-workflows', '_butler', 'common.md'), 'synthetic instructions');
  const root = join(workspace, 'runs');
  const scope = { hub: 'local', project: 'toy' };
  const address = butlerAddress(scope);
  const wi = 'w';
  const md = formatLane({ lane: 'tiny', format: 1, summary: 'toy',
    steps: [{ id: 'probe', run: 'session', brief: 'probe.md' }] }, '## 硬底线\nfrozen instruction');
  const copy = await lanes.openCopy({ kind: 'new', name: 'tiny' });
  await lanes.writeCopy(copy.id, { path: 'LANE.md', content: md });
  await lanes.writeCopy(copy.id, { path: 'probe.md', content: 'test' });
  await lanes.saveCopy(copy.id);
  const lane = await lanes.snapshot('tiny', join(root, wi, 'lane'));
  const edit = await lanes.openCopy({ kind: 'edit', name: 'tiny' });
  await lanes.writeCopy(edit.id, { path: 'LANE.md', content: md.replace('frozen', 'edited') });
  await lanes.writeCopy(edit.id, { path: 'probe.md', content: 'test' });
  await lanes.saveCopy(edit.id);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const bus = createBus();
  const principal = { kind: 'user' } as const;
  const prompts: string[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start({ onEvent }) {
      return {
        async prompt(text) {
          prompts.push(text);
          onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          onEvent({ type: 'prompt_done' });
        },
        async abort() {}, close() {},
      };
    },
  };
  const service = sessions({ state: workspace, workspace, adapters: { pi: adapter, claude: adapter }, publish: bus.publish });
  const { id } = await service.start(principal, { harness: 'pi', cwd: workspace, profile: { kind: 'step', env: {} } });
  t.after(() => service.stop(principal, { id }));
  const mailbox = createMailbox({ state: workspace, bus, projectOf: () => scope,
    async admitMail({ address, message }) {
      const result = await service.deliver(principal, { id: address.slice('session:'.length), text: message.text, sendId: message.id });
      return { outcome: 'accepted', queued: result === 'queued' || result.accepted === false };
    } });
  const box = mailbox.for({ kind: 'butler' }, scope);
  const comments: { body: string }[] = [];
  let attempts = 0;
  const client = {
    async getWorkItemRaw() { return Buffer.from(JSON.stringify({ comments })); },
    async addComment(ticket: string, entry: { body: string }) {
      assert.equal(ticket, wi);
      attempts++;
      comments.push(entry);
      throw new Error('lost reply');
    },
  };
  const makeGuard = () => {
    const sink = pendingwrites.decisionWrites(root, client);
    const written = Promise.withResolvers<void>();
    const guard = new Guard({ root, bus, hub: scope.hub, slots: new Slots({ job: 1, task: 1, heavy: 1 }, bus),
      stepTimeoutMs: 60_000,
      async stop(_, session) { service.stop(principal, { id: session }); },
      pendingwrites: { async enqueue(input: DecisionComment) {
        try { await sink.enqueue(input); written.resolve(); }
        catch (e) { written.reject(e); throw e; }
      } },
    });
    return { guard, written: written.promise };
  };
  const first = makeGuard();
  await first.guard.open(wi, { project: scope.project, ...lane }, {});
  await first.guard.apply(wi, { kind: 'step.started', step: 'probe', session: id });
  const turns: ButlerTurn[] = [];
  let turn = Promise.withResolvers<void>();
  const start = async (guard: Guard) => {
    const b = ticketButler({ ...scope, wi, root, guard, bus, async park() {},
      async turn(input) { turns.push(input); turn.resolve(); }, onError(e) { turn.reject(e); },
    });
    await b.start();
    t.after(() => b.stop());
    return b;
  };
  async function flush() {
    t.mock.timers.tick(1_000);
    await turn.promise;
    await setImmediate();
    turn = Promise.withResolvers<void>();
  }
  const b = await start(first.guard);
  assert.deepEqual(prompts, []);
  bus.publish(topics.wi('other', scope.project), 'wi.submitted', { wi });
  bus.publish(topics.run(scope.hub, wi), 'step.progress', {});
  await first.guard.apply(wi, { kind: 'step.handed_off', session: id });
  await flush();
  assert.deepEqual(turns[0].events.map(e => e.kind), ['step.handed_off']);
  assert.ok(turns[0].prompt.includes(`# ${wi} — ${join(root, wi, 'lane', 'LANE.md')}`));
  assert.doesNotMatch(turns[0].prompt, /synthetic instructions|frozen instruction|edited instruction/);
  const decided = await first.guard.apply(wi, { kind: 'decision', action: 'next', target: 'probe', why: 'retry' }, first.guard.get(wi));
  await assert.rejects(first.written, /lost reply/);
  b.stop();
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await mailbox.for(principal, scope).send('owner', address, { text: 'resume toy', ref: { wi } });
  const second = makeGuard();
  await second.guard.recover();
  await second.written;
  await start(second.guard);
  await flush();
  assert.deepEqual(turns[1].events.map(e => e.kind), ['run.recovered']);
  assert.ok(turns[1].prompt.includes(`# ${wi} — ${join(root, wi, 'lane', 'LANE.md')}`));
  assert.doesNotMatch(turns[1].prompt, /取消必须先得到用户明确同意|resume toy/);
  assert.equal((await box.inbox(address, { unread: true })).length, 1);
  assert.equal(attempts, 1);
  assert.ok(comments[0].body.startsWith(`[ledgerSeq=${decided.seq}]`));
});
