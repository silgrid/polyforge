import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { automationAuthoringId, automationDraftDir } from '@polyforge/contract';
import {
  attachDraftEditing,
  libraryEditing,
  libraryEditTarget,
  sessions,
  SessionStore,
  type Adapter,
  type RuntimeInput,
  type Session,
} from '../index.ts';
import { agentAuthoringId, skillAuthoringId, tryoutAgentId } from '../src/internal-session.ts';

test('libraryEditTarget identifies workflow, agent, skill, and automation editing sessions and ignores other sessions', () => {
  const workflow = {
    kind: 'workflow',
    workflow: { id: 'wf_1234567890abcdef' },
    cwd: '/state/custom/_drafts/wf_1234567890abcdef',
  } as Session;
  const agent = {
    agent: { id: agentAuthoringId, name: '编辑智能体', prompt: '' },
    cwd: '/state/agent-drafts/agent-1',
  } as Session;
  const skill = {
    agent: { id: skillAuthoringId, name: '编辑技能', prompt: '' },
    cwd: '/state/skill-drafts/skill-1',
  } as Session;
  const automation = {
    agent: { id: automationAuthoringId, name: '编辑自动化', prompt: '' },
    cwd: `/state/${automationDraftDir}/auto-1`,
  } as Session;
  const ordinary = { cwd: '/workspace/app' } as Session;
  const tryout = {
    agent: { id: tryoutAgentId, name: '试用', prompt: '' },
    tryout: { kind: 'agent', id: 'agent-1' },
    cwd: '/workspace/app',
  } as Session;
  const butler = { kind: 'butler', cwd: '/workspace/app' } as Session;

  assert.deepEqual(libraryEditTarget(workflow), { kind: 'workflow', id: 'wf_1234567890abcdef' });
  assert.deepEqual(libraryEditTarget(agent), { kind: 'agent', id: 'agent-1' });
  assert.deepEqual(libraryEditTarget(skill), { kind: 'skill', id: 'skill-1' });
  assert.deepEqual(libraryEditTarget(automation), { kind: 'automation', id: 'auto-1' });
  assert.equal(libraryEditTarget(ordinary), undefined);
  assert.equal(libraryEditTarget(tryout), undefined);
  assert.equal(libraryEditTarget(butler), undefined);
});

test('libraryEditing maps running, awaiting, idle, archived, and non-editing sessions with awaiting taking precedence', async t => {
  const state = await mkdtemp(join(tmpdir(), 'lib-editing-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const store = new SessionStore(state);

  const wfRunning = store.create('pi', join(state, 'wf-1'), undefined, { kind: 'workflow', workflow: { id: 'wf-1' } });
  const wfAwaiting = store.create('pi', join(state, 'wf-2'), undefined, { kind: 'workflow', workflow: { id: 'wf-2' } });
  const wfIdle = store.create('pi', join(state, 'wf-3'), undefined, { kind: 'workflow', workflow: { id: 'wf-3' } });
  const wfArchived = store.create('pi', join(state, 'wf-4'), undefined, { kind: 'workflow', workflow: { id: 'wf-4' } });
  store.update(wfArchived, { archived: true });

  const agentRunning = store.create('pi', join(state, 'agent-drafts', 'a-run'), {
    agent: { id: agentAuthoringId, name: '编辑智能体', prompt: '' },
  });
  const agentAwaiting = store.create('pi', join(state, 'agent-drafts', 'a-wait'), {
    agent: { id: agentAuthoringId, name: '编辑智能体', prompt: '' },
  });
  const skillRunning = store.create('pi', join(state, 'skill-drafts', 's-run'), {
    agent: { id: skillAuthoringId, name: '编辑技能', prompt: '' },
  });
  const autoAwaiting = store.create('pi', join(state, automationDraftDir, 'auto-wait'), {
    agent: { id: automationAuthoringId, name: '编辑自动化', prompt: '' },
  });
  const ordinary = store.create('pi', join(state, 'work'));
  const tryout = store.create('pi', join(state, 'work'), {
    agent: { id: tryoutAgentId, name: '试用', prompt: '' },
    tryout: { kind: 'agent', id: 'a-try' },
  });

  const runningSet = new Set([
    wfRunning.id, wfAwaiting.id, wfArchived.id,
    agentRunning.id, agentAwaiting.id, skillRunning.id, ordinary.id, tryout.id,
  ]);
  const awaitingSet = new Set([wfAwaiting.id, wfArchived.id, agentAwaiting.id, autoAwaiting.id]);
  const hostOf = (id: string) => ({ status: () => ({ awaitingInput: awaitingSet.has(id) }) });
  const running = (id: string) => runningSet.has(id);

  assert.deepEqual(
    Object.fromEntries(libraryEditing(store, hostOf, running, 'workflow')),
    { 'wf-1': 'running', 'wf-2': 'awaiting' },
  );
  assert.deepEqual(
    Object.fromEntries(libraryEditing(store, hostOf, running, 'agent')),
    { 'a-run': 'running', 'a-wait': 'awaiting' },
  );
  assert.deepEqual(
    Object.fromEntries(libraryEditing(store, hostOf, running, 'skill')),
    { 's-run': 'running' },
  );
  assert.deepEqual(
    Object.fromEntries(libraryEditing(store, hostOf, running, 'automation')),
    { 'auto-wait': 'awaiting' },
  );
  assert.equal(libraryEditing(store, hostOf, running, 'workflow').has(wfIdle.workflow!.id), false);
});

test('attachDraftEditing adds editing only for active draft ids', () => {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const states = new Map([['a', 'running' as const], ['b', 'awaiting' as const]]);
  const result = attachDraftEditing(rows, states);
  assert.deepEqual(result, [{ id: 'a', editing: 'running' }, { id: 'b', editing: 'awaiting' }, { id: 'c' }]);
  assert.equal('editing' in result[2]!, false);
});

test('sessions attaches editing state to agent and skill drafts and invokes onLibraryChange on mutations', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lib-sessions-'));
  const state = join(root, 'state');
  const workspace = join(root, 'work');
  t.after(() => rm(root, { recursive: true, force: true }));

  const controls = new Map<string, RuntimeInput>();
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      controls.set(input.id, input);
      return {
        async prompt(text) {
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        },
        async abort() { input.onEvent({ type: 'agent_settled', aborted: true }); },
        async answer() {},
        close() { setImmediate(() => input.onExit()); },
      };
    },
  };

  const notified: string[] = [];
  const service = sessions({
    state,
    workspace,
    workspaceFor: item => item.cwd,
    adapters: { pi: adapter, claude: adapter },
    onLibraryChange(kind) { notified.push(kind); },
  });
  const principal = { kind: 'user' };
  t.after(async () => {
    service.stopTimers();
    for (const s of service.store.sessions.values()) await service.stop(principal, { id: s.id });
  });

  const openedAgent = await service.agents.change(principal, { action: 'draft' });
  const agentId = openedAgent.saved!;
  assert.deepEqual(notified, ['agent']);
  assert.equal('editing' in openedAgent.drafts.find(d => d.id === agentId)!, false);

  const agentChat = await service.ensure(principal, { draft: agentId });
  await service.resume(principal, { id: agentChat.sessionId });
  await service.deliver(principal, { id: agentChat.sessionId, text: 'edit agent' });
  assert.equal(service.agents.read().drafts.find(d => d.id === agentId)?.editing, 'running');

  controls.get(agentChat.sessionId)!.onEvent({
    type: 'extension_ui_request', id: 'q1', method: 'confirm', title: '确认', message: '继续？',
  });
  assert.equal(service.agents.read().drafts.find(d => d.id === agentId)?.editing, 'awaiting');

  controls.get(agentChat.sessionId)!.onEvent({ type: 'extension_ui_closed', id: 'q1' });
  assert.equal(service.agents.read().drafts.find(d => d.id === agentId)?.editing, 'running');

  controls.get(agentChat.sessionId)!.onEvent({ type: 'agent_settled' });
  assert.equal('editing' in service.agents.read().drafts.find(d => d.id === agentId)!, false);

  const openedSkill = await service.skills.change(principal, { action: 'draft' });
  const skillId = openedSkill.saved!;
  assert.deepEqual(notified, ['agent', 'skill']);

  const skillChat = await service.ensure(principal, { skill: skillId });
  await service.resume(principal, { id: skillChat.sessionId });
  await service.deliver(principal, { id: skillChat.sessionId, text: 'edit skill' });
  assert.equal(service.skills.read().drafts.find(d => d.id === skillId)?.editing, 'running');

  controls.get(skillChat.sessionId)!.onEvent({ type: 'agent_settled' });
  assert.equal('editing' in service.skills.read().drafts.find(d => d.id === skillId)!, false);
});
