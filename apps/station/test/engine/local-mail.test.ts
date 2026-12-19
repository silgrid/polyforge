import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Adapter } from '@polyforge/session/service';
import { topics } from '@polyforge/events';
import { mailboxEventKinds } from '../../src/events.ts';
import { owner, stationServices } from '../../src/services.ts';

test('station test wiring admits local agent mail and records delivery and status events', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-mail-'));
  const prompts: string[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start({ onEvent }) {
      return {
        async prompt(text) {
          prompts.push(text);
          onEvent({ type: 'agent_start' });
          onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          onEvent({ type: 'agent_settled' });
        },
        async deliver(text) { prompts.push(text); },
        async abort() {}, close() {},
      };
    },
  };
  const station = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const session = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  const kinds: string[] = [];
  station.bus.subscribe([topics.mailbox(`session:${session.id}`)], null, event => { if (!('reset' in event)) kinds.push(event.kind); });
  t.after(async () => {
    station.sessions.stop(owner, { id: session.id });
    await rm(state, { recursive: true, force: true });
  });
  const user = station.mailbox.local({ kind: 'user' });
  const sent = await user.send({ to: `agent:${session.id}@localhost`, text: 'local hello' });
  for (let i = 0; i < 50 && (await user.status(sent.id)).state !== 'delivered'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(sent.state, 'delivered');
  assert.equal((await user.status(sent.id)).state, 'delivered');
  assert.equal(prompts.includes('local hello'), true);
  assert.equal((await user.status(sent.id)).read, false);
  assert.equal(kinds.every(kind => (mailboxEventKinds as readonly string[]).includes(kind)), true);
  assert.equal(kinds.includes('msg.status'), true);
  const stopped = await (async () => { station.sessions.stop(owner, { id: session.id }); await new Promise(resolve => setTimeout(resolve, 10)); return user.send({ to: `agent:${session.id}@localhost`, text: 'later' }); })();
  assert.equal(stopped.state, 'pending');
});
