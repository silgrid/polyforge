import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { FakeAihub } from '../../../../test/fixtures/fake-aihub.ts';
import { owner } from '../../src/services.ts';
import { agentWorld } from './agent-world.ts';

const MATE = '9faf1898-ea66-41bb-8a09-6fa48381bdee';

export async function liaisonWorld(t: TestContext) {
  const world = await agentWorld(t), hubs = { red: new FakeAihub(), blue: new FakeAihub() };
  const app = join(world.root, 'app'), other = join(world.root, 'other'), side = join(world.root, 'side');
  for (const dir of [app, other, side]) mkdirSync(dir);
  world.bound.set(app, ['red/demo', 'blue/ops']).set(side, ['red/secret']);
  world.places.push(other);
  function connect() {
    for (const [hub, fake] of Object.entries(hubs)) {
      const projectsAt = (cwd: string) => [...world.bound].flatMap(([dir, names]) => cwd.startsWith(dir) ? names.filter(name => name.startsWith(`${hub}/`)).map(name => name.slice(hub.length + 1)) : []);
      world.services.hubs.set(hub, { hub, machine: 'm-one', projectOf: () => undefined, projectsAt, directory: () => ({}), reconcile: async () => {},
        guard: { list: () => [], ledger: () => [], members: () => ({ agents: {}, woken: {} }) } } as never);
      world.services.office.attach(hub, fake.line('m-one'));
    }
  }
  for (const [hub, fake] of Object.entries(hubs)) {
    fake.machines.set('m-one', 'usr_1').set('m-two', 'usr_2');
    fake.primary.set('usr_1', 'm-one');
    fake.projects.set('demo', ['usr_1', 'usr_2']).set('ops', ['usr_1', 'usr_2']).set('secret', ['usr_1']);
    await fake.line('m-two').client.reportAgents({ agents: [{ id: MATE, name: '接口联调', projects: [hub === 'red' ? 'demo' : 'ops'], last_active_at: '2026-12-30T00:00:00Z' }] as never });
  }
  connect();
  t.after(() => { for (const hub of ['red', 'blue']) world.services.office.detach(hub); });
  async function session(cwd: string, name: string) {
    const { sessionId } = await world.services.sessions.ensure(owner, { cwd, harness: 'claude' });
    await world.services.sessions.patch(owner, { id: sessionId, name });
    return sessionId;
  }
  return { ...world, hubs, app, other, side, mate: MATE, session, connect,
    get services() { return world.services; },
    async turn(hub: 'red' | 'blue' = 'red') {
      await world.services.liaison.settle(hub);
      await world.services.office.sync(hub);
      await world.services.office.receive(hub, hubs[hub].inbox('m-one'));
      await world.services.liaison.scan(hub);
    },
    write: (text: string, { id = `msg_${crypto.randomUUID().replaceAll('-', '')}`, to, reply, hub = 'red' }: { id?: string; to?: string; reply?: string; hub?: 'red' | 'blue' } = {}) =>
      hubs[hub].line('m-two').client.sendAgentLetter({ id, from_agent: `agent:${MATE}`, text, ...(reply ? { reply_to: reply } : to ? { to_agent: `agent:${to}` } : { to_user: 'usr_1' }) }).then(() => id),
    liaison: () => world.services.sessions.liaison()?.id,
    unhandled: async () => (await world.services.liaison.list({ pending: 50, away: 0, local: 0, done: 0 }, true)).groups.pending!.rows.map(({ title }) => title),
    prompts: (id: string) => world.live.filter(row => row.id === id).flatMap(({ prompts }) => prompts),
    settleAll: () => { for (const row of world.live) row.settle(); },
    reads: (id: string, words: string) => world.eventually(() => {
      const row = world.live.findLast(live => live.id === id)!;
      if (row.prompts.some(text => text.includes(words))) return;
      row.settle();
      throw new Error(`not read: ${words}`);
    }) };
}
