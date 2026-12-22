import { memberMailboxPort } from '@polyforge/execution';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Guard } from '@polyforge/execution';
import type { Adapter } from '@polyforge/session/service';
import { owner, stationServices } from '../../src/services.ts';
import { transcript } from '@polyforge/execution';

for (const harness of ['pi', 'claude'] as const) {
  test(`a busy ${harness} step acknowledges the owner's message only at its own user echo`, async t => {
    const state = await mkdtemp(join(tmpdir(), 'busy-session-'));
    const started = Promise.withResolvers<void>();
    const sends: string[] = [];
    let echo!: (text: string) => void;
    const adapter: Adapter = { available: async () => true, async start({ onEvent }) {
      echo = text => onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
      return {
        async prompt(text) { onEvent({ type: 'agent_start' }); echo(text); started.resolve(); },
        async deliver(text, mode) { sends.push(`${mode}:${text}`); }, async abort() {}, close() {},
      };
    } };
    const { sessions, mailbox, slots, bus, hubs: services_hubs } = stationServicesW({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
    const scope = { hub: 'demo', project: 'sample' };
    const guard = new Guard({ root: join(state, 'tickets'), hub: scope.hub, bus, slots, stepTimeoutMs: 0,
      stop: async () => {}, pendingwrites: { enqueue: async () => {} } });
    (services_hubs as Map<string, unknown>).set(scope.hub, { guard, turnLimits: () => ({}), projectOf: () => scope.project });
    const { id } = await sessions.start(owner, { cwd: state, harness, profile: { kind: 'step', env: {} } });
    t.after(async () => { sessions.stop(owner, { id }); await guard.close(); await rm(state, { recursive: true, force: true }); });
    await guard.open('wi_test', { project: scope.project, header: { lane: 'fixture', steps: [{ id: 'fix', run: 'session' }] } }, {});
    const run = await guard.apply('wi_test', { kind: 'step.started', step: 'fix', session: id });
    await sessions.deliver(owner, { id, text: 'initial' });
    await started.promise;
    const receipt = await mailbox.answer(scope, run, 'please continue', 'usr_root');
    assert.equal(receipt.disposition, 'queued');
    assert.equal(receipt.delivered, false);
    assert.deepEqual(sends, [`${harness === 'pi' ? 'followUp' : 'steer'}:please continue`]);
    const sender = mailbox.local({ kind: 'agent', address: 'agent:0faf1898-ea66-41bb-8a09-6fa48381bdee@localhost' });
    await sender.send({ to: `agent:${id}@localhost`, text: 'agent note' });
    assert.equal(sends.at(-1)?.includes('agent note'), true);
    assert.equal(sends.at(-1)?.startsWith(`${harness === 'pi' ? 'followUp' : 'steer'}:`), true);
    const lookup = () => mailbox.message(scope, receipt.id);
    const message = await lookup();
    assert.equal(message?.by, 'usr_root');
    assert.deepEqual(message?.ref, { wi: 'wi_test', step: 'fix' });
    assert.equal(message?.read, false);
    echo('unrelated');
    assert.equal((await lookup())?.status, 'pending');
    echo('please continue');
    const delivered = await lookup();
    assert.equal(delivered?.status, 'delivered');
    assert.equal(delivered?.read, false);
    const rows = sessions.history(owner, { id }).rows;
    assert.equal(rows.filter(row => row.kind === 'message' && row.message.requestId === receipt.id && row.message.text === 'please continue').length, 1);
    const view = transcript(guard, sessions, run.wi, new URLSearchParams('step=fix&round=1&after=2&limit=1&max_chars=6'));
    assert.equal(view.entries?.[0].text, 'please');
    assert.equal(view.entries?.[0].kind, 'text');
    assert.equal(view.entries?.[0].full_chars, 15);
    assert.equal(view.entries?.[0].truncated, true);
    await guard.apply('wi_test', { kind: 'step.handed_off', session: id });
    const late = await sender.send({ to: `agent:${id}@localhost`, text: 'after handoff' });
    assert.equal(late.state, 'pending');
    assert.equal((await sender.inbox()).filter(m => m.notice === true).length, 0);
  });
}

function wire(station: any) {
  const set = station.hubs.set.bind(station.hubs);
  station.hubs.set = (profile: string, c: any) => {
    c.projects ??= { rowFor: () => undefined };
    c.memberMailbox ??= memberMailboxPort({ runs: () => c.guard.list(), members: (wi: string) => c.guard.members(wi),
      startedStep: (wi: string, id: string) => c.guard.ledger(wi).findLast((e: any) => e.change.kind === 'step.started' && e.change.session === id)?.change.step,
      butlerSession: (wi: string, project: string) => c.projects.rowFor(project, wi)?.view().sessionId, logicalButler: (project: string) => `butler:${profile}/${project}` as never });
    c.tools = { undelivered: () => false, ...c.tools };
    c.guard.onChange?.((e: any) => station.recheckTicket(profile, e.wi));
    return set(profile, c);
  };
  return station;
}
function stationServicesW(...args: Parameters<typeof stationServices>): ReturnType<typeof stationServices> { return wire(stationServices(...args)); }
