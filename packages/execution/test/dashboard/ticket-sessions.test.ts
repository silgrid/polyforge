import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RunsScope } from '@polyforge/contract';
import {
  heldTicketsForSession,
  readTicketSessions,
  recordStartTicket,
  recordTicketSession,
  resolveStartTicket,
  TicketSessionsFile,
  type Connected,
} from '../../src/index.ts';

const noopLog = () => {};

function tempState(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'pf-ticket-sessions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHub(opts: {
  manual?: { work_item_id: string; slug: string; project: string; state: string }[];
  guard?: { wi: string; slug?: string; project: string }[];
  getWorkItem?: (ref: string) => Promise<{ id: string }>;
} = {}): Connected {
  return {
    manual: { list: () => opts.manual ?? [] },
    guard: { list: () => (opts.guard ?? []).map(row => ({ wi: row.wi, lane: { slug: row.slug, project: row.project } })) },
    client: {
      getWorkItem: opts.getWorkItem ?? (async () => { throw new Error('not found'); }),
    },
  } as unknown as Connected;
}

test('recordTicketSession appends JSONL rows and readTicketSessions skips malformed lines', t => {
  const state = tempState(t);
  assert.deepEqual(readTicketSessions(state), []);

  recordTicketSession(state, { at: 100, hub: 'default', wi: 'wi_1', session: 's_main', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: 200, hub: 'default', wi: 'wi_1', session: 's_child', how: 'start', by: 's_main' }, noopLog);
  appendFileSync(join(state, TicketSessionsFile), '{"broken\n\n');
  recordTicketSession(state, { at: 300, hub: 'team', wi: 'wi_2', session: 's_main', how: 'submit' }, noopLog);

  assert.deepEqual(readTicketSessions(state), [
    { at: 100, hub: 'default', wi: 'wi_1', session: 's_main', how: 'claim' },
    { at: 200, hub: 'default', wi: 'wi_1', session: 's_child', how: 'start', by: 's_main' },
    { at: 300, hub: 'team', wi: 'wi_2', session: 's_main', how: 'submit' },
  ]);
});

test('heldTicketsForSession matches active claims of this session across handovers and ignores paused or other sessions', t => {
  const state = tempState(t);
  recordTicketSession(state, { at: 1, hub: 'default', wi: 'wi_1', session: 's_old', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: 2, hub: 'default', wi: 'wi_2', session: 's_old', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: 3, hub: 'default', wi: 'wi_3', session: 's_other', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: 4, hub: 'default', wi: 'wi_1', session: 's_other', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: 5, hub: 'default', wi: 'wi_1', session: 's_old', how: 'claim' }, noopLog);

  const hubs = new Map<string, Connected>([
    ['default', makeHub({
      manual: [
        { work_item_id: 'wi_1', slug: 'p#1', project: 'p', state: 'held' },
        { work_item_id: 'wi_2', slug: 'p#2', project: 'p', state: 'paused' },
        { work_item_id: 'wi_3', slug: 'p#3', project: 'p', state: 'held' },
      ],
    })],
  ]);
  const heir = (id: string) => (id === 's_old' ? 's_heir' : id);

  assert.deepEqual(heldTicketsForSession(state, 's_heir', hubs, heir), [{ hub: 'default', wi: 'wi_1' }]);
  assert.deepEqual(heldTicketsForSession(state, 's_other', hubs, heir), [{ hub: 'default', wi: 'wi_3' }]);
  assert.deepEqual(heldTicketsForSession(state, 's_none', hubs, heir), []);
});

test('resolveStartTicket handles step dispatches, local --about-wi, and single-ticket fallback', t => {
  const state = tempState(t);
  recordTicketSession(state, { at: 1, hub: 'default', wi: 'wi_1', session: 's_main', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: 2, hub: 'default', wi: 'wi_2', session: 's_main', how: 'claim' }, noopLog);

  const hubs = new Map<string, Connected>([
    ['default', makeHub({
      manual: [
        { work_item_id: 'wi_1', slug: 'web#1', project: 'web', state: 'held' },
        { work_item_id: 'wi_2', slug: 'web#2', project: 'web', state: 'held' },
      ],
      guard: [{ wi: 'wi_3', slug: 'web#3', project: 'web' }],
    })],
  ]);
  const heir = (id: string) => id;

  assert.deepEqual(
    resolveStartTicket({ state, starter: 's_step', step: { hub: 'default', wi: 'wi_3' }, hubs, heir }),
    { hub: 'default', wi: 'wi_3' },
  );
  assert.equal(
    resolveStartTicket({ state, starter: 's_step', step: { hub: RunsScope.hub, wi: 'run_1' }, aboutWi: 'web#1', hubs, heir }),
    undefined,
  );
  assert.deepEqual(
    resolveStartTicket({ state, starter: 's_main', aboutWi: 'web#2', hubs, heir }),
    { hub: 'default', wi: 'wi_2' },
  );
  assert.deepEqual(
    resolveStartTicket({ state, starter: 's_main', aboutWi: 'web#3', hubs, heir }),
    { hub: 'default', wi: 'wi_3' },
  );
  assert.equal(
    resolveStartTicket({ state, starter: 's_main', hubs, heir }),
    undefined,
  );
});

test('resolveStartTicket counts held tickets across a multi-hop handover chain without rewriting stored session ids', t => {
  const state = tempState(t);
  recordTicketSession(state, { at: 1, hub: 'default', wi: 'wi_1', session: 's_1', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: 2, hub: 'default', wi: 'wi_2', session: 's_2', how: 'claim' }, noopLog);

  const handedTo: Record<string, string | undefined> = { s_1: 's_2', s_2: 's_3' };
  const heir = (id: string): string => (handedTo[id] ? heir(handedTo[id]!) : id);
  const manual = [
    { work_item_id: 'wi_1', slug: 'p#1', project: 'p', state: 'held' },
    { work_item_id: 'wi_2', slug: 'p#2', project: 'p', state: 'held' },
  ];
  const hubs = new Map<string, Connected>([['default', makeHub({ manual })]]);

  assert.equal(resolveStartTicket({ state, starter: 's_3', hubs, heir }), undefined);

  manual.pop();
  assert.deepEqual(
    resolveStartTicket({ state, starter: 's_3', hubs, heir }),
    { hub: 'default', wi: 'wi_1' },
  );
  assert.deepEqual(readTicketSessions(state).map(row => row.session), ['s_1', 's_2']);
});

test('recordStartTicket logs read errors without throwing and queries only the session hub without blocking', async t => {
  const badState = tempState(t);
  mkdirSync(join(badState, TicketSessionsFile));
  const logged: string[] = [];
  recordStartTicket({
    state: badState,
    starter: 's_main',
    child: 's_child',
    hubs: new Map(),
    heir: id => id,
    log: line => logged.push(line),
  });
  assert.equal(logged.length, 1);

  const state = tempState(t);
  const queried: string[] = [];
  const pending = Promise.withResolvers<{ id: string }>();
  const hubs = new Map<string, Connected>([
    ['default', makeHub({ getWorkItem: async ref => { queried.push(`default:${ref}`); return { id: 'wi_wrong' }; } })],
    ['team', makeHub({ getWorkItem: ref => { queried.push(`team:${ref}`); return pending.promise; } })],
  ]);
  recordStartTicket({
    state,
    starter: 's_main',
    child: 's_child',
    at: 500,
    hub: 'team',
    aboutWi: 'api#4',
    hubs,
    heir: id => id,
    log: line => logged.push(line),
  });
  assert.deepEqual(queried, ['team:api#4']);
  assert.deepEqual(readTicketSessions(state), []);

  pending.resolve({ id: 'wi_api4' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(readTicketSessions(state), [
    { at: 500, hub: 'team', wi: 'wi_api4', session: 's_child', how: 'start', by: 's_main' },
  ]);
});
