import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Guard } from '@polyforge/execution';
import type { Adapter } from '@polyforge/session/service';
import { owner, stationServices } from '../../src/services.ts';
import { transcript } from '../../src/engine/watch.ts';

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
    const { sessions, mailbox, slots, bus } = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
    const scope = { hub: 'demo', project: 'sample' };
    const guard = new Guard({ root: join(state, 'tickets'), hub: scope.hub, bus, slots, stepTimeoutMs: 0,
      stop: async () => {}, message: async () => undefined, pendingwrites: { enqueue: async () => {} } });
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
    const lookup = () => mailbox.message(scope, receipt.id);
    const message = await lookup();
    assert.equal(message?.by, 'usr_root');
    assert.deepEqual(message?.ref, { wi: 'wi_test', step: 'fix' });
    assert.equal(message?.read, false);
    echo('unrelated');
    assert.equal((await lookup())?.read, false);
    echo('please continue');
    assert.equal((await lookup())?.read, true);
    const rows = sessions.history(owner, { id }).rows;
    assert.equal(rows.filter(row => row.kind === 'message' && row.message.requestId === receipt.id && row.message.text === 'please continue').length, 1);
    const view = transcript(guard, sessions, run.wi, new URLSearchParams('step=fix&round=1&after=2&limit=1&max_chars=6'));
    assert.equal(view.entries?.[0].text, 'please');
    assert.equal(view.entries?.[0].kind, 'text');
    assert.equal(view.entries?.[0].full_chars, 15);
    assert.equal(view.entries?.[0].truncated, true);
  });
}
