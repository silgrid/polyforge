import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sessions, type Adapter, type RuntimeInput } from '@polyforge/session/service';

const principal = { kind: 'butler' } as const;

test('a step delivers and resumes on one durable timeline without persisting its launch environment', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  let started!: RuntimeInput;
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      started = input;
      return {
        async prompt(text) {
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          input.onEvent({ type: 'prompt_done' });
        },
        async abort() {}, close() {},
      };
    },
  };
  const options = { state, workspace: state, adapters: { pi: adapter, claude: adapter } };
  const profile = { kind: 'step', env: { PF_STEP: 'build' } } as const;
  const first = sessions(options);
  const { id } = await first.start(principal, { harness: 'pi', cwd: state, profile });
  assert.equal(started.dispatch?.env.PF_STEP, 'build');
  await first.deliver(principal, { id, text: 'first' });
  first.stop(principal, { id });
  const next = sessions(options);
  assert.doesNotMatch(JSON.stringify(next.list(principal)), /PF_STEP/);
  await assert.rejects(next.resume(principal, { id }));
  await next.resume(principal, { id, profile });
  await next.deliver(principal, { id, text: 'continued' });
  const page = next.history(principal, { id, tail: 1 });
  assert.equal(page.hasMore, true);
  assert.equal(page.rows[0]?.kind, 'message');
  assert.match(JSON.stringify(page.rows), /continued/);
  assert.match(JSON.stringify(next.history(principal, { id, before: page.before })), /first/);
  next.stop(principal, { id });
});
