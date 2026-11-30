// carries: v0.3.0/workstation/service/host.ts v0.3.0/workstation/service/store.ts v0.3.0/workstation/service/tool-projection.ts v0.3.0/client/src/shared/wire.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { agentEvent, historyTool, message } from '../../../client/src/shared/wire.ts';
import type { Adapter, RuntimeInput } from '../adapters/types.ts';
import { SessionHost } from '../host.ts';
import { SessionStore } from '../store.ts';

type Event = Record<string, unknown>;

async function session(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-session-projection-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const state = join(root, 'state');
  await mkdir(workspace);
  const store = new SessionStore(state);
  const { id } = store.create('claude', workspace);
  const starts: RuntimeInput[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      starts.push(input);
      return {
        async prompt(text) {
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
        },
        async abort() { input.onEvent({ type: 'agent_settled', aborted: true }); },
        close() {},
      };
    },
  };
  const host = new SessionHost(store, store.sessions.get(id)!, adapter, workspace);
  t.after(() => host.close());
  const events: Event[] = [];
  host.subscribe(event => events.push(event));
  host.prompt('hold');
  while (!starts.length || !events.some(event => event.type === 'message_end')) await setImmediate();
  const history = () => {
    const page = store.history(id, 50);
    return page.messages.map((row, index) => message(row) ?? historyTool(row, page.entryIds[index]));
  };
  return { id, state, store, host, events, history, emit: starts[0].onEvent, stateDir: starts[0].stateDir };
}

test('tool rows keep bounded arguments and only an applied patch', async t => {
  const { events, history, emit, stateDir } = await session(t);
  emit({ type: 'tool_execution_start', toolCallId: 'edit', toolName: 'Edit', args: {
    file_path: 'notes.md', old_string: 'x'.repeat(10_000), api_key: 'private-key', env: { TOKEN: 'private-env' }, nested: { headers: 'private-header' },
  } });
  const started = events.at(-1)!;
  assert.equal((started.args as Event).file_path, 'notes.md');
  assert.doesNotMatch(JSON.stringify(started), /private-/);
  const patch = ['--- notes.md', '+++ notes.md', '@@ -1,2 +1,2 @@', ' keep', ...Array.from({ length: 3_000 }, (_, n) => `+added ${n}`), '-removed'].join('\n');
  emit({ type: 'tool_execution_end', toolCallId: 'edit', toolName: 'Edit', isError: false, result: 'updated', diff: patch });
  const edited = events.at(-1)!.diff as { patch: string; added: number; removed: number };
  assert.deepEqual([edited.added, edited.removed], [3_000, 1]);
  assert.match(edited.patch, /…（diff 已截断）$/);
  emit({ type: 'tool_execution_start', toolCallId: 'failed', toolName: 'Edit', args: { file_path: 'missing.md' } });
  emit({ type: 'tool_execution_end', toolCallId: 'failed', toolName: 'Edit', isError: true, result: 'no match', diff: '@@\n-a\n+b' });
  assert.equal(events.at(-1)!.diff, undefined);
  emit({ type: 'tool_execution_start', toolCallId: 'raw', toolName: 'Read', args: 'not an object' });
  assert.equal(events.at(-1)!.args, undefined);

  const [, editStart, editEnd, failStart, failEnd, raw] = history();
  assert.deepEqual({ ...editStart, entryId: '' }, { ...editEnd, entryId: '' });
  assert.ok(editEnd && 'key' in editEnd);
  assert.equal(editEnd.args?.file_path, 'notes.md');
  assert.ok((editEnd.args?.old_string as string).length < 500);
  assert.deepEqual([editEnd.diff?.added, editEnd.diff?.removed], [3_000, 1]);
  assert.ok(failStart && 'key' in failStart && failEnd && 'key' in failEnd);
  assert.equal(failStart.status, 'error');
  assert.equal(failEnd.diff, undefined);
  assert.ok(raw && 'key' in raw && raw.args === undefined);
  const projection = await readFile(join(stateDir, '..', 'history.jsonl'), 'utf8');
  assert.ok(projection.trimEnd().split('\n').every(row => Buffer.byteLength(row) < 32 * 1024));
  assert.doesNotMatch(projection, /private-/);
});

test('a sub-agent that outlives its call saves its final state once', async t => {
  const { events, history, emit, stateDir } = await session(t);
  const agent = { toolCallId: 'agent', toolName: 'Agent' };
  const snapshot = (status: string, result?: string) => ({
    status, toolCount: 1, tools: [{ name: 'Bash', args: { command: 'npm test', env: { TOKEN: 'private-env' } }, status: 'running' }], ...(result ? { result } : {}),
  });
  emit({ type: 'tool_execution_start', ...agent, args: { description: '后台复核', run_in_background: true } });
  emit({ type: 'subagent_update', ...agent, agent: snapshot('running') });
  emit({ type: 'subagent_update', ...agent, toolName: 'Other', agent: snapshot('failed') });
  emit({ type: 'subagent_update', toolCallId: 'unknown', toolName: 'Agent', agent: snapshot('failed') });
  emit({ type: 'subagent_update', ...agent, agent: { ...snapshot('paused') } });
  const updates = () => events.filter(event => event.type === 'subagent_update');
  assert.equal(updates().length, 1);
  assert.equal(updates()[0].toolKey, events.find(event => event.type === 'tool_execution_start')!.toolKey);
  emit({ type: 'tool_execution_end', ...agent, isError: false, result: 'Async agent launched' });
  emit({ type: 'subagent_update', ...agent, agent: snapshot('completed', 'Tests passed.') });
  emit({ type: 'subagent_update', ...agent, agent: snapshot('completed', 'Repeated.') });
  assert.equal(updates().length, 3);
  assert.deepEqual(agentEvent(updates()[1], 'session'), {
    type: 'tool', toolCallId: 'agent', toolName: 'Agent', toolKey: updates()[1].toolKey, phase: 'agent',
    agent: { status: 'completed', toolCount: 1, tools: [{ name: 'Bash', args: { command: 'npm test' }, status: 'running' }], result: 'Tests passed.' },
  });

  // The call's start, end and final rows all resolve to its final state.
  const rows = history().slice(1);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.ok(row && 'key' in row);
    assert.equal(row.status, 'success');
    assert.equal(row.result, 'Async agent launched');
    assert.equal(row.args?.description, '后台复核');
    assert.equal(row.agent?.status, 'completed');
    assert.equal(row.agent?.result, 'Tests passed.');
  }
  assert.doesNotMatch(await readFile(join(stateDir, '..', 'history.jsonl'), 'utf8'), /Repeated|private-/);
});

test('message time, queue previews and context usage reach history, events, lease and restart', async t => {
  const { id, state, host, events, history, emit } = await session(t);
  const at = Date.UTC(2026, 10, 30, 9, 41);
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '已计时' }], timestamp: at } });
  emit({ type: 'message_end', message: { role: 'assistant', content: 'ISO 时间', timestamp: '2026-11-30T09:42:00.000Z' } });
  assert.deepEqual(history().map(row => row && 'text' in row ? [row.text, row.timestamp] : row), [
    ['hold', undefined], ['已计时', at], ['ISO 时间', at + 60_000],
  ]);

  emit({ type: 'queue_update', steering: ['先停一下\n再说', 'y'.repeat(300)], followUp: Array.from({ length: 25 }, (_, n) => `later ${n}`) });
  const queue = events.at(-1)!;
  assert.deepEqual([queue.steeringCount, queue.followUpCount, (queue.followUp as string[]).length], [2, 25, 20]);
  assert.equal((queue.steering as string[])[1], `${'y'.repeat(200)}…`);
  assert.deepEqual(agentEvent(queue, id), { type: 'queue', steeringCount: 2, followUpCount: 25, steering: queue.steering, followUp: queue.followUp });

  emit({ type: 'context_usage', usedTokens: 1550, contextWindow: 200000 });
  emit({ type: 'context_usage', usedTokens: -1, contextWindow: 'large' });
  assert.deepEqual(events.filter(event => event.type === 'context_usage'), [{ type: 'context_usage', usedTokens: 1550, contextWindow: 200000 }]);
  assert.deepEqual(agentEvent(events.at(-1), id), { type: 'usage', usage: { usedTokens: 1550, contextWindow: 200000 } });
  emit({ type: 'agent_settled' });

  // An idle client polls the lease and does not open the event stream.
  assert.deepEqual(host.status(), { running: false, awaitingInput: false, interrupted: false, contextUsage: { usedTokens: 1550, contextWindow: 200000 } });
  const replayed: Event[] = [];
  host.subscribe(event => replayed.push(event));
  assert.deepEqual(replayed, [{ type: 'context_usage', usedTokens: 1550, contextWindow: 200000 }]);
  const restarted = new SessionStore(state);
  assert.deepEqual(restarted.sessions.get(id)?.contextUsage, { usedTokens: 1550, contextWindow: 200000 });
});
