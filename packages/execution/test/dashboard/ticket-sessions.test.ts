import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  heldTicketsForSession,
  readTicketSessions,
  recordTicketSession,
  resolveStartTicket,
  TicketSessionsFile,
  type TicketLookupHub,
} from '../../src/index.ts';

function tempState(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'pf-ticket-sessions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHub(opts: {
  manual?: { work_item_id: string; slug: string; project: string; state: string }[];
  guard?: { wi: string; slug?: string; project: string }[];
  projects?: string[];
  remote?: Record<string, string>;
} = {}): TicketLookupHub {
  return {
    manual: { list: () => opts.manual ?? [] },
    guard: { list: () => (opts.guard ?? []).map(row => ({ wi: row.wi, lane: { slug: row.slug, project: row.project } })) },
    projectsAt: () => opts.projects ?? [],
    client: opts.remote ? {
      async getWorkItem(ref: string) {
        const id = opts.remote![ref];
        if (!id) throw new Error('not found');
        return { id };
      },
    } : undefined,
  };
}

test('recordTicketSession appends JSONL rows and readTicketSessions skips corrupt or incomplete lines', t => {
  const state = tempState(t);
  assert.deepEqual(readTicketSessions(state), []);

  recordTicketSession(state, { at: 100, hub: 'default', wi: 'wi_1', session: 's_main', how: 'claim' });
  recordTicketSession(state, { at: 200, hub: 'default', wi: 'wi_1', session: 's_child', how: 'start', by: 's_main' });
  appendFileSync(join(state, TicketSessionsFile), '{"broken\n{"at":"bad","hub":"default","wi":"wi_2","session":"s","how":"claim"}\n\n');
  recordTicketSession(state, { at: 300, hub: 'team', wi: 'wi_2', session: 's_main', how: 'submit' });

  assert.deepEqual(readTicketSessions(state), [
    { at: 100, hub: 'default', wi: 'wi_1', session: 's_main', how: 'claim' },
    { at: 200, hub: 'default', wi: 'wi_1', session: 's_child', how: 'start', by: 's_main' },
    { at: 300, hub: 'team', wi: 'wi_2', session: 's_main', how: 'submit' },
  ]);
});

test('heldTicketsForSession matches active claims of this session across handovers and ignores paused or other sessions', t => {
  const state = tempState(t);
  recordTicketSession(state, { at: 1, hub: 'default', wi: 'wi_1', session: 's_old', how: 'claim' });
  recordTicketSession(state, { at: 2, hub: 'default', wi: 'wi_2', session: 's_old', how: 'claim' });
  recordTicketSession(state, { at: 3, hub: 'default', wi: 'wi_3', session: 's_other', how: 'claim' });
  recordTicketSession(state, { at: 4, hub: 'default', wi: 'wi_1', session: 's_other', how: 'claim' });
  recordTicketSession(state, { at: 5, hub: 'default', wi: 'wi_1', session: 's_old', how: 'claim' });

  const hubs = new Map<string, TicketLookupHub>([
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

test('resolveStartTicket handles step dispatches, explicit --about-wi, disambiguation, and single-ticket fallback', async t => {
  const state = tempState(t);
  recordTicketSession(state, { at: 1, hub: 'default', wi: 'wi_1', session: 's_main', how: 'claim' });
  recordTicketSession(state, { at: 2, hub: 'default', wi: 'wi_2', session: 's_main', how: 'claim' });
  recordTicketSession(state, { at: 3, hub: 'team', wi: 'wi_old', session: 's_main', how: 'submit' });

  const hubs = new Map<string, TicketLookupHub>([
    ['default', makeHub({
      manual: [
        { work_item_id: 'wi_1', slug: 'web#1', project: 'web', state: 'held' },
        { work_item_id: 'wi_2', slug: 'web#2', project: 'web', state: 'held' },
      ],
      guard: [{ wi: 'wi_3', slug: 'web#3', project: 'web' }],
      projects: ['web'],
      remote: { 'web#9': 'wi_9' },
    })],
    ['team', makeHub({
      manual: [{ work_item_id: 'wi_t1', slug: 'web#1', project: 'web', state: 'held' }],
      projects: ['api'],
      remote: { 'api#4': 'wi_api4' },
    })],
  ]);
  const heir = (id: string) => id;

  assert.deepEqual(
    await resolveStartTicket({ state, starter: 's_step', inStep: true, step: { hub: 'default', wi: 'wi_3' }, hubs, heir }),
    { hub: 'default', wi: 'wi_3' },
  );
  assert.equal(
    await resolveStartTicket({ state, starter: 's_step', inStep: true, step: undefined, aboutWi: 'web#1', hubs, heir }),
    undefined,
  );
  assert.deepEqual(
    await resolveStartTicket({ state, starter: 's_main', aboutWi: 'web#2', hubs, heir }),
    { hub: 'default', wi: 'wi_2' },
  );
  assert.deepEqual(
    await resolveStartTicket({ state, starter: 's_main', aboutWi: 'web#3', hubs, heir }),
    { hub: 'default', wi: 'wi_3' },
  );
  assert.deepEqual(
    await resolveStartTicket({ state, starter: 's_main', aboutWi: 'wi_old', hubs, heir }),
    { hub: 'team', wi: 'wi_old' },
  );
  assert.deepEqual(
    await resolveStartTicket({ state, starter: 's_main', cwd: '/ws', aboutWi: 'api#4', hubs, heir }),
    { hub: 'team', wi: 'wi_api4' },
  );
  assert.equal(
    await resolveStartTicket({ state, starter: 's_main', aboutWi: 'web#1', hubs, heir }),
    undefined,
  );
  assert.deepEqual(
    await resolveStartTicket({ state, starter: 's_main', aboutWi: 'web#1', project: 'team/web', hubs, heir }),
    { hub: 'team', wi: 'wi_t1' },
  );
  assert.equal(
    await resolveStartTicket({ state, starter: 's_main', hubs, heir }),
    undefined,
  );
});

test('resolveStartTicket counts held tickets across a multi-hop handover chain without rewriting stored session ids', async t => {
  const state = tempState(t);
  recordTicketSession(state, { at: 1, hub: 'default', wi: 'wi_1', session: 's_1', how: 'claim' });
  recordTicketSession(state, { at: 2, hub: 'default', wi: 'wi_2', session: 's_2', how: 'claim' });

  const handedTo: Record<string, string | undefined> = { s_1: 's_2', s_2: 's_3' };
  const heir = (id: string): string => (handedTo[id] ? heir(handedTo[id]!) : id);
  const manual = [
    { work_item_id: 'wi_1', slug: 'p#1', project: 'p', state: 'held' },
    { work_item_id: 'wi_2', slug: 'p#2', project: 'p', state: 'held' },
  ];
  const hubs = new Map<string, TicketLookupHub>([['default', makeHub({ manual })]]);

  assert.equal(await resolveStartTicket({ state, starter: 's_3', hubs, heir }), undefined);

  manual.pop();
  assert.deepEqual(
    await resolveStartTicket({ state, starter: 's_3', hubs, heir }),
    { hub: 'default', wi: 'wi_1' },
  );
  assert.deepEqual(readTicketSessions(state).map(row => row.session), ['s_1', 's_2']);
});
