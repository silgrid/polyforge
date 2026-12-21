import assert from 'node:assert/strict';
import { test } from 'node:test';
import { socket } from '@polyforge/contract';
import type { Identity } from '@polyforge/contract/host';
import { jobTicket, toolCall } from '../../src/station/routes.ts';

const user: Identity = { kind: 'user', profile: '' };
const projectButler: Identity = { kind: 'butler', claims: { kind: 'butler', cell: 'default', project: 'p', wi: '', step: '', round: 0, spawnN: 1 } };
const ticketA: Identity = { kind: 'butler', claims: { kind: 'butler', cell: 'default', project: 'p', wi: 'wi_a', step: '', round: 0, spawnN: 1 } };

function setup(identity: Identity) {
  const runs = ['wi_a', 'wi_b'].map((wi, i) => ({ wi, lane: { project: 'p', slug: `p#${i + 1}` }, status: 'active', awaiting: 'butler', step: 'work', round: 1 }));
  const calls: { principal: unknown; path: string; body: unknown }[] = [];
  const admissions: string[] = [];
  const c = {
    hub: 'default',
    guard: { list: () => runs, get: (wi: string) => runs.find(run => run.wi === wi)! },
    held: () => runs,
    admission: (project: string) => { admissions.push(project); },
    tools: { call: async (principal: unknown, path: string, body: unknown) => { calls.push({ principal, path, body }); return { ok: true }; } },
    projects: { rowFor: () => undefined },
    client: { getWorkItem: async (ref: string) => ({ id: ref, project: 'p' }) },
    manual: { list: () => [] },
    reclaim: async () => {},
    claims: { sessionID: () => undefined },
  };
  const call = async (path: string, body: Record<string, unknown>) => toolCall({
    req: { identity, path, signal: new AbortController().signal }, c, body,
  } as never);
  return { c, calls, admissions, call, runs };
}

test('tool routes enforce the role matrix and wrong-ticket scope without rejecting requests without a ticket', async t => {
  // Project butler: only ticket-butler starts.
  {
    const x = setup(projectButler);
    assert.deepEqual(await x.call('/agent/start', { role: 'ticket-butler', wi: 'wi_b' }), { ok: true });
    await assert.rejects(x.call('/agent/start', { role: 'step', wi: 'wi_a', step: 'work' }), /项目管家只能拉起票管家/);
    assert.equal(x.calls.at(-1)?.path, '/agent/start');
    assert.deepEqual((x.calls.at(-1)?.principal as { wi?: string }).wi, '');
  }
  // Ticket butler: only this ticket's steps and ticket operations.
  {
    const x = setup(ticketA);
    assert.deepEqual(await x.call('/agent/start', { role: 'step', wi: 'wi_a', step: 'work' }), { ok: true });
    await assert.rejects(x.call('/agent/start', { role: 'step', wi: 'wi_b', step: 'work' }), /Wrong work item/);
    await assert.rejects(x.call('/agent/start', { role: 'ticket-butler', wi: 'wi_a' }), /票管家只能操作本票/);
    await assert.rejects(x.call('/run/decide', { wi: 'wi_b', action: 'done', why: 'x', expect: { step: '', round: 0 } }), /Wrong work item/);
    assert.deepEqual(await x.call('/run/decide', { wi: 'wi_a', action: 'done', why: 'x', expect: { step: '', round: 0 } }), { ok: true });
    // No ticket number on the request: project-scoped operations are not rejected as the wrong ticket.
    assert.deepEqual(await x.call('/run/landings', { project: 'p' }), { ok: true });
    assert.deepEqual((x.calls.at(-1)?.principal as { wi?: string }).wi, 'wi_a');
  }
  // User may start either role; admission is called for /agent/start.
  {
    const x = setup(user);
    assert.deepEqual(await x.call('/agent/start', { role: 'ticket-butler', wi: 'wi_b' }), { ok: true });
    assert.deepEqual(x.admissions, ['p']);
  }
});

test('job cancel and answer are confined to the ticket butler own ticket', async t => {
  const run = async (identity: Identity, op: typeof socket.postJobsCancel | typeof socket.postJobsAnswer, wi: string) => {
    const x = setup(identity);
    const handled: string[] = [];
    const route = ((_op: unknown, handle: unknown) => handle) as never;
    const call = jobTicket(op, route, ((_call: unknown, ticket: string) => { handled.push(ticket); return { handled: ticket }; }) as never) as never as
      (call: unknown) => Promise<{ handled: string }>;
    const result = await call({ c: x.c, req: { identity, params: { wi } }, body: {} });
    return { result, handled, c: x.c, admissions: x.admissions };
  };
  for (const op of [socket.postJobsCancel, socket.postJobsAnswer]) {
    const own = await run(ticketA, op, 'wi_a');
    assert.deepEqual(own.result, { handled: 'wi_a' });
    assert.deepEqual(own.admissions, op === socket.postJobsAnswer ? ['p'] : []);
    await assert.rejects(run(ticketA, op, 'wi_b'), /Wrong work item/);
    assert.equal((await run(projectButler, op, 'wi_b')).result.handled, 'wi_b');
  }
});
