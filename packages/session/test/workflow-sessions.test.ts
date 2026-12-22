import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { allowAll, presets, type Access } from '../src/access/index.ts';
import type { Adapter, RuntimeInput } from '../src/adapters/types.ts';
import { PfError } from '@polyforge/kernel';
import { sessions, workflowAccess, workflowDraftCwd } from '../index.ts';

const owner = { kind: 'user' } as const;
const idA = 'wf_0123456789abcdef';
const idB = 'wf_fedcba9876543210';
const idC = 'wf_1111222233334444';

type Control = { prompts: string[]; starts: RuntimeInput[]; release?: () => void; close?: () => void | Promise<void> };

function adapterOf(control: Control): Adapter {
  return {
    available: async () => true,
    async start(input) {
      control.starts.push(input);
      return {
        async prompt(text) {
          control.prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          if (text === 'busy') {
            input.onEvent({ type: 'extension_ui_request', id: 'native-1', method: 'confirm', title: 'ok?', message: 'ok?' });
            input.onEvent({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'build', status: 'running' });
            return;
          }
          if (text === 'hold') { control.release = () => input.onEvent({ type: 'prompt_done' }); return; }
          input.onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
          input.onEvent({ type: 'agent_settled' });
        },
        async abort() { input.onEvent({ type: 'agent_settled', aborted: true }); },
        async answer() { /* no dialogs */ },
        async close() { await control.close?.(); },
      };
    },
  };
}

async function fixture(t: TestContext, options: {
  available?: () => Promise<boolean>; initialOptions?: (harness: 'pi' | 'claude') => { access?: Access } | undefined;
  workflowBinding?: (key: { workspace: string; id: string }) => boolean | Promise<boolean>;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-sessions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const state = join(root, 'state');
  mkdirSync(workspace);
  mkdirSync(state);
  const control: Control = { prompts: [], starts: [] };
  const adapter = adapterOf(control);
  const service = sessions({
    state, workspace, adapters: { pi: adapter, claude: adapter },
    ...(options.available ? { available: options.available } : {}),
    ...(options.initialOptions ? { initialOptions: options.initialOptions } : {}),
    ...(options.workflowBinding ? { workflowBinding: options.workflowBinding } : {}),
  });
  t.after(() => { for (const id of [...service.store.sessions.keys()]) void service.stop(owner, { id }); });
  const copy = (workspacePath: string, id: string) => {
    const dir = workflowDraftCwd(workspacePath, id);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  return { root, workspace, state, control, service, copy };
}

const command = (service: ReturnType<typeof sessions>, principal: { kind: string }, session: Parameters<typeof service.command>[1]['session'],
  input: Record<string, unknown>) => service.command(principal, { session, input, images: [], verify() {}, admitWrite() {} });

test('ensure opens one workflow session per copy, with the locked point, hidden from rows and available to the hidden list', async t => {
  const { workspace, service, copy } = await fixture(t, {
    initialOptions: () => ({ access: { ...allowAll, autonomy: 'ask' } }),
  });
  const cwd = copy(workspace, idA);
  const made = await service.ensureWorkflowSession(owner, { workspace, id: idA, harness: 'claude' });
  assert.deepEqual(made, { success: true, sessionId: made.sessionId, harness: 'claude', cwd });
  const session = service.store.sessions.get(made.sessionId)!;
  assert.equal(session.kind, 'workflow');
  assert.deepEqual(session.workflow, { workspace, id: idA });
  assert.deepEqual(session.access, workflowAccess('ask'));
  assert.equal((await service.ensureWorkflowSession(owner, { workspace, id: idA, harness: 'pi' })).sessionId, made.sessionId);
  assert.equal(service.store.sessions.size, 1);
  assert.deepEqual(service.rows(owner).sessions, []);
  assert.deepEqual(service.list(owner).map(row => row.id), [made.sessionId]);
  assert.deepEqual(service.list({ kind: 'device' }), []);
  const views = service.workflowSessions(owner, { workspace });
  assert.equal(views.length, 1);
  assert.deepEqual({
    id: views[0]!.id, workspace: views[0]!.workspace, workflowId: views[0]!.workflowId, harness: views[0]!.harness,
    cwd: views[0]!.cwd, name: views[0]!.name, archived: views[0]!.archived, interrupted: views[0]!.interrupted,
  }, {
    id: made.sessionId, workspace, workflowId: idA, harness: 'claude',
    cwd, name: '新会话', archived: false, interrupted: false,
  });
  assert.deepEqual(service.workflowBindings(owner, { workspace }), [{ workspace, id: idA, sessionId: made.sessionId }]);
  const base = service.store.create('pi', workspace);
  assert.deepEqual(service.rows(owner).sessions.map(row => row.id), [base.id]);

  // Renaming the copy's metadata does not move or replace the session; the conversation continues.
  await service.resume(owner, { id: made.sessionId });
  await service.deliver(owner, { id: made.sessionId, text: 'first' });
  await new Promise(resolve => setImmediate(resolve));
  writeFileSync(join(cwd, 'LANE.md'), '---\nlane: renamed\n---\n');
  const continued = await service.ensureWorkflowSession(owner, { workspace, id: idA, harness: 'pi' });
  assert.equal(continued.sessionId, made.sessionId);
  assert.equal(continued.cwd, cwd);
  assert.match(JSON.stringify(service.history(owner, { id: made.sessionId }).rows), /first/);
});

test('same-name rebuilds and clones open separate sessions with their own copies', async t => {
  const { workspace, service, copy } = await fixture(t);
  const dirs = [copy(workspace, idA), copy(workspace, idB), copy(workspace, idC)];
  const first = await service.ensureWorkflowSession(owner, { workspace, id: idA, harness: 'pi' });
  const rebuilt = await service.ensureWorkflowSession(owner, { workspace, id: idB, harness: 'pi' });
  const clone = await service.ensureWorkflowSession(owner, { workspace, id: idC, harness: 'pi' });
  const ids = [first.sessionId, rebuilt.sessionId, clone.sessionId];
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual([first.cwd, rebuilt.cwd, clone.cwd], dirs);
  assert.deepEqual(new Set(service.workflowBindings(owner).map(row => row.id)), new Set([idA, idB, idC]));
});

test('ensure rechecks the binding after the harness wait, so a concurrent ensure never opens a second session and a deleted copy creates none', async t => {
  const gate = Promise.withResolvers<void>();
  let waits = 0;
  const { workspace, service, copy } = await fixture(t, {
    available: async () => { waits++; if (waits <= 2) await gate.promise; return true; },
  });
  copy(workspace, idA);
  const first = service.ensureWorkflowSession(owner, { workspace, id: idA, harness: 'pi' });
  const second = service.ensureWorkflowSession(owner, { workspace, id: idA, harness: 'pi' });
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.sessionId, b.sessionId);
  assert.equal(service.workflowBindings(owner).length, 1);

  // The copy existed when ensure began and was removed while the harness check waited.
  const gate2 = Promise.withResolvers<void>();
  waits = 0;
  const withGate = await fixture(t, {
    available: async () => { waits++; if (waits <= 1) await gate2.promise; return true; },
  });
  const goneCopy = withGate.copy(withGate.workspace, idB);
  const pending = withGate.service.ensureWorkflowSession(owner, { workspace: withGate.workspace, id: idB, harness: 'pi' });
  await new Promise(resolve => setImmediate(resolve));
  rmSync(goneCopy, { recursive: true, force: true });
  gate2.resolve();
  await assert.rejects(pending, (error: unknown) => error instanceof PfError && error.httpStatus === 409);
  assert.equal(withGate.service.store.sessions.size, 0);
});

test('ensure, the hidden list, bindings and archive are host-only: steps, tasks, devices and butlers are refused', async t => {
  const { workspace, service, copy } = await fixture(t);
  copy(workspace, idA);
  const refused = { kind: 'device' } as const;
  for (const principal of [{ kind: 'step' }, { kind: 'task' }, refused, { kind: 'butler' }, { kind: 'none' }] as const) {
    await assert.rejects(service.ensureWorkflowSession(principal, { workspace, id: idA, harness: 'pi' }),
      (error: unknown) => error instanceof PfError && error.httpStatus === 403);
    assert.throws(() => service.workflowSessions(principal), (error: unknown) => error instanceof PfError && error.httpStatus === 403);
    assert.throws(() => service.workflowBindings(principal), (error: unknown) => error instanceof PfError && error.httpStatus === 403);
    await assert.rejects(service.archiveWorkflowSession(principal, { workspace, id: idA }),
      (error: unknown) => error instanceof PfError && error.httpStatus === 403);
  }
  const made = await service.ensureWorkflowSession(owner, { workspace, id: idA, harness: 'pi' });
  const session = service.store.sessions.get(made.sessionId)!;
  for (const principal of [{ kind: 'step' }, { kind: 'task' }, refused, { kind: 'butler' }] as const) {
    await assert.rejects(service.resume(principal, { id: made.sessionId }), (error: unknown) => error instanceof PfError && error.httpStatus === 403);
    assert.throws(() => service.history(principal, { id: made.sessionId }), (error: unknown) => error instanceof PfError && error.httpStatus === 403);
    await assert.rejects(command(service, principal, session, { type: 'prompt', message: 'x' }),
      (error: unknown) => error instanceof PfError && error.httpStatus === 403);
    assert.throws(() => service.patch(principal, { id: made.sessionId, name: 'x' }),
      (error: unknown) => error instanceof PfError && error.httpStatus === 403);
  }
  assert.throws(() => service.history({ kind: 'device' }, { id: made.sessionId }), /仅限主机用户/);
  // Missing/invalid inputs and unavailable harnesses are refused with their own status.
  await assert.rejects(service.ensureWorkflowSession(owner, { workspace, id: 'wf_bad', harness: 'pi' }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 400);
  await assert.rejects(service.ensureWorkflowSession(owner, { workspace, id: idB, harness: 'nope' }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 400);
  await assert.rejects(service.ensureWorkflowSession(owner, { workspace: join(workspace, 'missing'), id: idB, harness: 'pi' }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 403);
});

test('ensure returns 503 for an unavailable harness; a supplied binding check is re-run after the wait', async t => {
  const f = await fixture(t, { available: async () => false });
  f.copy(f.workspace, idA);
  await assert.rejects(f.service.ensureWorkflowSession(owner, { workspace: f.workspace, id: idA, harness: 'pi' }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 503);
  assert.equal(f.service.store.sessions.size, 0);

  let bound = true;
  const g = await fixture(t, { workflowBinding: async key => bound && key.id === idA });
  g.copy(g.workspace, idA);
  const made = await g.service.ensureWorkflowSession(owner, { workspace: g.workspace, id: idA, harness: 'pi' });
  assert.equal(made.sessionId, g.service.workflowBindings(owner)[0]!.sessionId);
  bound = false;
  await assert.rejects(g.service.ensureWorkflowSession(owner, { workspace: g.workspace, id: idB, harness: 'pi' }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 409);

  // The binding turned false while the harness check waited, so the post-wait recheck refuses the create.
  const gate = Promise.withResolvers<void>();
  const answers = [true, false];
  const h = await fixture(t, {
    available: async () => { await gate.promise; return true; },
    workflowBinding: async () => answers.shift() ?? false,
  });
  h.copy(h.workspace, idC);
  const waiting = h.service.ensureWorkflowSession(owner, { workspace: h.workspace, id: idC, harness: 'pi' });
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  await assert.rejects(waiting, (error: unknown) => error instanceof PfError && error.httpStatus === 409);
  assert.equal(h.service.store.sessions.size, 0);

  // Without a binding hook, a missing copy directory still refuses the create.
  const missing = await fixture(t);
  await assert.rejects(missing.service.ensureWorkflowSession(owner, { workspace: missing.workspace, id: idB, harness: 'pi' }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 409);
  assert.equal(missing.service.store.sessions.size, 0);
});

test('ensure refuses antigravity because workflow sessions lock network off, including an existing binding', async t => {
  const f = await fixture(t);
  f.copy(f.workspace, idA);
  await assert.rejects(f.service.ensureWorkflowSession(owner, { workspace: f.workspace, id: idA, harness: 'antigravity' }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 409 && /Antigravity.*network: off/.test(error.detail));
  assert.equal(f.service.store.sessions.size, 0);

  const legacy = f.service.store.create('antigravity', f.copy(f.workspace, idB), undefined,
    { kind: 'workflow', workflow: { workspace: f.workspace, id: idB } });
  await assert.rejects(f.service.ensureWorkflowSession(owner, { workspace: f.workspace, id: idB, harness: 'pi' }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 409 && /Antigravity.*network: off/.test(error.detail));
  assert.equal(f.service.store.sessions.get(legacy.id)?.archived, undefined);
});

test('workflow permissions stay locked in the host, fork is refused, and edit-from-here stays available', async t => {
  const { workspace, state, service, copy } = await fixture(t);
  copy(workspace, idA);
  const made = await service.ensureWorkflowSession(owner, { workspace, id: idA, harness: 'pi' });
  const session = service.store.sessions.get(made.sessionId)!;
  const host = service.hostFor(session);
  const metaFile = join(state, 'sessions', made.sessionId, 'meta.json');
  const before = readFileSync(metaFile, 'utf8');
  await assert.rejects(host.configurePermissions(presets.guard, () => {}),
    (error: unknown) => error instanceof PfError && error.httpStatus === 409 && /权限已锁定/.test(error.detail));
  assert.equal(readFileSync(metaFile, 'utf8'), before);

  await assert.rejects(command(service, owner, session, { type: 'fork', entryId: 'row-1' }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 400 && error.detail === '工作流会话不能分叉。');
  assert.equal(service.store.sessions.size, 1);
  // editOf is not blocked by the workflow fork refusal; it reaches the edit validation.
  await assert.rejects(command(service, owner, session, { type: 'prompt', message: 'edit', editOf: 'bad/id' }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 400 && /Invalid message to edit from/.test(error.detail));
});

test('archiving keeps the session read-only and cannot be undone once the copy binding is gone', async t => {
  const { workspace, service, copy, root } = await fixture(t);
  const cwd = copy(workspace, idA);
  const made = await service.ensureWorkflowSession(owner, { workspace, id: idA, harness: 'pi' });
  assert.deepEqual(await service.archiveWorkflowSession(owner, { workspace, id: idA }), { ok: true, sessionId: made.sessionId });
  assert.equal(service.store.sessions.get(made.sessionId)?.archived, true);
  assert.deepEqual(service.workflowBindings(owner), []);
  assert.deepEqual(service.workflowSessions(owner), []);
  assert.equal(service.workflowSessions(owner, { includeArchived: true }).length, 1);
  // Restoring an archive whose copy is still bound keeps the session.
  assert.deepEqual(service.patch(owner, { id: made.sessionId, archived: false }), {
    ok: true, sessionId: made.sessionId, name: '新会话', archived: false,
  });
  await service.archiveWorkflowSession(owner, { workspace, id: idA });
  rmSync(cwd, { recursive: true, force: true });
  assert.throws(() => service.patch(owner, { id: made.sessionId, archived: false }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 409 && /不能恢复/.test(error.detail));
  await assert.rejects(service.ensureWorkflowSession(owner, { workspace, id: idA, harness: 'pi' }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 409 && /已归档/.test(error.detail));
  assert.equal(existsSync(join(root, 'state', 'sessions', made.sessionId)), true);
});

test('a busy workflow session refuses archive and holds its workspace; busyHolds includes its cwd under the workspace', async t => {
  const { workspace, service, copy, control } = await fixture(t);
  const draft = copy(workspace, idA);
  const made = await service.ensureWorkflowSession(owner, { workspace, id: idA, harness: 'pi' });
  assert.equal(made.cwd, draft);
  assert.deepEqual(service.busyHolds(workspace), []);
  await service.resume(owner, { id: made.sessionId });
  const running = service.turn(owner, { id: made.sessionId, text: 'hold' });
  for (let i = 0; i < 20 && !control.release; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(control.release);
  assert.equal(service.busy(made.sessionId), true);
  assert.deepEqual(service.busyHolds(workspace), ['会话「新会话」正在运行，请先停止。']);
  await assert.rejects(service.archiveWorkflowSession(owner, { workspace, id: idA }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 409);
  control.release();
  await running;
  assert.equal(service.busy(made.sessionId), false);
  assert.deepEqual(service.busyHolds(workspace), []);
  assert.deepEqual(await service.archiveWorkflowSession(owner, { workspace, id: idA }), { ok: true, sessionId: made.sessionId });
});

test('archive rechecks the session after awaiting close, so a turn restarted meanwhile refuses it', async t => {
  const { workspace, service, copy, control } = await fixture(t);
  copy(workspace, idA);
  const made = await service.ensureWorkflowSession(owner, { workspace, id: idA, harness: 'pi' });
  await service.resume(owner, { id: made.sessionId });
  const gate = Promise.withResolvers<void>();
  let closing = false;
  control.close = async () => {
    if (closing) return;
    closing = true;
    await gate.promise;
  };
  const archiving = service.archiveWorkflowSession(owner, { workspace, id: idA });
  for (let i = 0; i < 20 && !closing; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(closing);
  // During the close wait, another request opens a new host and starts a running turn.
  const session = service.store.sessions.get(made.sessionId)!;
  await command(service, owner, session, { type: 'resume' });
  const running = service.turn(owner, { id: made.sessionId, text: 'hold' });
  for (let i = 0; i < 20 && !control.release; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(control.release);
  gate.resolve();
  await assert.rejects(archiving, (error: unknown) => error instanceof PfError && error.httpStatus === 409);
  assert.equal(service.store.sessions.get(made.sessionId)?.archived, undefined);
  control.release();
  await running;
});

test('rows and each status list omit step sessions while the step transcript stays open', async t => {
  const { workspace, service } = await fixture(t);
  const ordinary = await service.start(owner, { harness: 'pi', cwd: workspace });
  const step = await service.start(owner, { harness: 'pi', cwd: workspace, profile: { kind: 'step', env: {} } });
  t.after(() => service.stop(owner, { id: step.id }));
  await service.deliver(owner, { id: ordinary.id, text: 'busy' });
  await service.deliver(owner, { id: step.id, text: 'busy' });
  await new Promise(resolve => setImmediate(resolve));
  const rows = service.rows(owner);
  assert.deepEqual(rows.sessions.map(row => row.id), [ordinary.id]);
  assert.deepEqual([rows.runningSessionIds, rows.awaitingSessionIds, rows.backgroundSessionIds],
    [[ordinary.id], [ordinary.id], [ordinary.id]]);
  assert.equal(service.store.sessions.has(step.id), true);
  assert.match(JSON.stringify(service.history(owner, { id: step.id }).rows), /busy/);
});
