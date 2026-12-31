// carries: packages/execution/src/dashboard/ticket-sessions.ts, apps/station/src/engine/routes.ts, apps/pf/src/verbs/msg/index.ts
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { saveAgent } from '../../../../test/fixtures/agents.ts';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { dispatch, T, world, type Live, type World } from './run-world.ts';

type RecordedRow = { at: number; hub: string; wi: string; session: string; how: 'claim' | 'submit' | 'start'; by?: string };

const idIn = (text: string) => /agent:([0-9a-f-]+)@localhost/.exec(text)![1]!;

function recordedRows(root: string): RecordedRow[] {
  try {
    return readFileSync(join(root, 'state', 'ticket-sessions.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as RecordedRow);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

const stripAt = (rows: readonly RecordedRow[]) => rows.map(({ at, ...rest }) => {
  assert.equal(typeof at, 'number');
  assert.ok(at > 0);
  return rest;
});

const startAgent = async (w: World, from: Live | string, ...args: string[]) =>
  idIn(await w.ok(from, 'agent', 'start', '--agent', '主编', ...args));

test('session claims, submits, explicit --about-wi, single-ticket fallback, step dispatches, and restarts record ticket-session links', T, async t => {
  const w = await world(t);
  await saveAgent(input => w.services.sessions.agents.change(owner, input), {
    name: '主编', prompt: '话要短。', callable: true, access: 'allow-all',
  });
  const main = await w.session('主会话');
  const wi1 = w.ticket(1);
  const wi2 = w.ticket(2);
  const wi3 = w.ticket(3);
  const wi4 = w.ticket(4);

  await w.ok(main, 'submit', wi1, '--session', '--allow-no-acceptance');
  await w.ok(main, 'submit', wi2, '--session', '--allow-no-acceptance');

  const explicit = await startAgent(w, main, '--about-wi', 'note#1', '--text', '看第一张票');
  const ambiguous = await startAgent(w, main, '--text', '两张票时不指定');
  assert.ok(ambiguous);

  await w.ok(main, 'wrap', wi2);
  const single = await startAgent(w, main, '--text', '只剩第一张票');

  await w.ok(main, 'submit', wi3, '--allow-no-acceptance');
  await w.turn(wi3, 'run.opened', dispatch(w, wi3, 'write'));
  const step = await w.step(wi3, 'write');
  const fromStep = await startAgent(w, step, '--text', '步骤里派的');

  await w.ok(main, 'workflow', 'start', 'note');
  await w.turn('run_1', 'run.opened', dispatch(w, 'run_1', 'write'));
  const runStep = await w.step('run_1', 'write');
  const fromStandalone = await startAgent(w, runStep, '--text', '不挂票的工作流步骤');
  assert.ok(fromStandalone);

  for (const id of [explicit, ambiguous, single]) w.latest(id)!.settle();
  const { sessionId: heir } = await w.services.sessions.command(owner, {
    session: w.services.sessions.store.sessions.get(main)!,
    input: { type: 'handover', text: '接着做' },
    images: [],
    verify() {},
    admitWrite() {},
  }) as { sessionId: string };
  assert.equal(w.services.sessions.store.sessions.get(main)!.handedTo, heir);

  const afterHandover = await startAgent(w, heir, '--text', '交接后只剩第一张票');
  await w.ok(heir, 'submit', wi4, '--session', '--allow-no-acceptance');
  const ambiguousAcrossChain = await startAgent(w, heir, '--text', '交接链上两张票时不指定');
  assert.ok(ambiguousAcrossChain);
  await w.ok(heir, 'wrap', wi4);

  const expectedBeforeRestart = [
    { hub: 'default', wi: wi1, session: main, how: 'claim' },
    { hub: 'default', wi: wi2, session: main, how: 'claim' },
    { hub: 'default', wi: wi1, session: explicit, how: 'start', by: main },
    { hub: 'default', wi: wi1, session: single, how: 'start', by: main },
    { hub: 'default', wi: wi3, session: main, how: 'submit' },
    { hub: 'default', wi: wi3, session: fromStep, how: 'start', by: step.id },
    { hub: 'default', wi: wi1, session: afterHandover, how: 'start', by: heir },
    { hub: 'default', wi: wi4, session: heir, how: 'claim' },
  ];
  assert.deepEqual(stripAt(recordedRows(w.root)), expectedBeforeRestart);

  await w.restart();
  assert.deepEqual(stripAt(recordedRows(w.root)), expectedBeforeRestart);

  await w.services.sessions.resume(owner, { id: heir });
  const afterRestart = await startAgent(w, heir, '--text', '重启后再派');
  assert.deepEqual(stripAt(recordedRows(w.root)), [
    ...expectedBeforeRestart,
    { hub: 'default', wi: wi1, session: afterRestart, how: 'start', by: heir },
  ]);
});

test('pf agent start still succeeds when ticket-sessions.jsonl is unreadable', T, async t => {
  const w = await world(t);
  await saveAgent(input => w.services.sessions.agents.change(owner, input), {
    name: '主编', prompt: '话要短。', callable: true, access: 'allow-all',
  });
  const main = await w.session('主会话');
  mkdirSync(join(w.root, 'state', 'ticket-sessions.jsonl'), { recursive: true });

  const started = await startAgent(w, main, '--text', '记录文件不可读时照样派');
  assert.ok(w.services.sessions.store.sessions.has(started));
});

test('pf agent start with an uncached --about-wi returns immediately while AIHub is unreachable', T, async t => {
  const w = await world(t);
  await saveAgent(input => w.services.sessions.agents.change(owner, input), {
    name: '主编', prompt: '话要短。', callable: true, access: 'allow-all',
  });
  const main = await w.session('主会话');
  const pending = Promise.withResolvers<{ id: string }>();
  t.after(() => pending.reject(new Error('closed')));
  let asked: string | undefined;
  t.mock.method(w.hub.client, 'getWorkItem', (ref: string) => {
    asked = ref;
    return pending.promise as ReturnType<typeof w.hub.client.getWorkItem>;
  });

  const started = await Promise.race([
    startAgent(w, main, '--about-wi', 'note#99', '--text', '问不通的 AIHub'),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('agent start blocked on AIHub')), 3_000).unref()),
  ]);
  assert.ok(w.services.sessions.store.sessions.has(started));
  assert.equal(asked, 'note#99');

  pending.resolve({ id: 'wi_t99' });
  await eventually(() => {
    assert.deepEqual(stripAt(recordedRows(w.root)), [
      { hub: 'default', wi: 'wi_t99', session: started, how: 'start', by: main },
    ]);
  });
});
