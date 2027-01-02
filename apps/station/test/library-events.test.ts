import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { automationAuthoringId, automationDraftDir } from '@polyforge/contract';
import { createBus, topics, type Event } from '@polyforge/events';
import type { Adapter, RuntimeInput, Session } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { formatLane } from '@polyforge/workflow/host';
import { createLibraryEvents } from '../src/library-events.ts';
import { owner } from '../src/services.ts';
import { createStation } from '../src/station.ts';
import { registeredFolders } from './fixtures/workspaces.ts';

function collect(bus: ReturnType<typeof createBus>, topicList: readonly string[]) {
  const events: Event[] = [];
  const stop = bus.subscribe(topicList, { epoch: bus.epoch, seq: 0 }, message => {
    if ('kind' in message) events.push(message);
  });
  return { events, stop };
}

test('createLibraryEvents batches rapid tool_execution_end events per kind and cancels pending batch on settlement', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bus = createBus();
  const library = createLibraryEvents(bus);
  t.after(() => library.stop());

  const workflowTopic = topics.library('workflow');
  const agentTopic = topics.library('agent');
  const { events, stop } = collect(bus, [workflowTopic, agentTopic]);
  t.after(stop);

  const wfSession = { kind: 'workflow', workflow: { id: 'wf_1' }, cwd: '/wf/wf_1' } as Session;
  const agentSession = { agent: { id: 'authoring', name: '编辑智能体', prompt: '' }, cwd: '/agent-drafts/a1' } as Session;
  const ordinarySession = { cwd: '/work' } as Session;

  library.onSessionRow(ordinarySession, { type: 'agent_start' });
  library.onSessionRow(ordinarySession, { type: 'tool_execution_end' });
  t.mock.timers.tick(500);
  assert.equal(events.length, 0);

  library.onSessionRow(wfSession, { type: 'tool_execution_end' });
  library.onSessionRow(wfSession, { type: 'tool_execution_end' });
  library.onSessionRow(wfSession, { type: 'tool_execution_end' });
  library.onSessionRow(agentSession, { type: 'tool_execution_end' });
  assert.equal(events.length, 0);

  t.mock.timers.tick(299);
  assert.equal(events.length, 0);

  t.mock.timers.tick(1);
  assert.deepEqual(
    events.map(e => [e.topic, e.kind]),
    [[workflowTopic, 'copy.changed'], [agentTopic, 'copy.changed']],
  );

  events.length = 0;
  library.onSessionRow(wfSession, { type: 'tool_execution_end' });
  library.onSessionRow(wfSession, { type: 'tool_execution_end' });
  library.onSessionRow(wfSession, { type: 'agent_settled' });
  assert.deepEqual(events.map(e => [e.topic, e.kind]), [[workflowTopic, 'copy.changed']]);

  t.mock.timers.tick(500);
  assert.equal(events.length, 1);

  events.length = 0;
  library.onSessionRow(wfSession, { type: 'tool_execution_end' });
  library.stop();
  t.mock.timers.tick(500);
  assert.equal(events.length, 0);

  events.length = 0;
  const autoSession = { agent: { id: automationAuthoringId, name: '编辑自动化', prompt: '' }, cwd: `/${automationDraftDir}/auto-1` } as Session;
  const { events: autoEvents, stop: stopAuto } = collect(bus, [topics.library('automation')]);
  t.after(stopAuto);
  library.onSessionRow(autoSession, { type: 'tool_execution_end' });
  library.onSessionRow(autoSession, { type: 'prompt_done' });
  assert.deepEqual(autoEvents.map(e => [e.topic, e.kind]), [[topics.library('automation'), 'copy.changed']]);
  t.mock.timers.tick(500);
  assert.equal(autoEvents.length, 1);
});

test('station close cancels pending batched library copy events', async t => {
  const { station } = await startStationFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const workflowTopic = topics.library('workflow');
  const { events, stop } = collect(station.services.bus, [workflowTopic]);
  t.after(stop);

  const wfSession = { kind: 'workflow', workflow: { id: 'wf_close' }, cwd: '/wf/wf_close' } as Session;
  station.services.libraryEvents.onSessionRow(wfSession, { type: 'tool_execution_end' });
  assert.equal(events.length, 0);

  await station.close();
  t.mock.timers.tick(500);
  assert.equal(events.length, 0);
});

async function startStationFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'library-events-station-'));
  const workspace = join(root, 'work');
  const factory = join(root, 'factory');
  const custom = join(root, 'custom');
  const state = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await mkdir(join(factory, 'alpha'), { recursive: true });
  await mkdir(state, { mode: 0o700 });
  await writeFile(join(factory, 'alpha/LANE.md'), formatLane({
    format: 1, lane: 'alpha', summary: 'alpha lane',
    steps: [{ id: 'work', run: 'session', brief: 'do.md' }],
  }, 'body alpha'));
  await writeFile(join(factory, 'alpha/do.md'), 'do alpha');

  const controls = new Map<string, RuntimeInput>();
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      controls.set(input.id, input);
      return {
        async prompt() {
          input.onEvent({ type: 'agent_start' });
        },
        async abort() { input.onEvent({ type: 'agent_settled', aborted: true }); },
        async answer() {},
        close() { setImmediate(() => input.onExit()); },
      };
    },
  };

  const config = readConfig({
    PF_STATION_PASSWORD: 'secret',
    PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace,
    PF_STATION_PF: join(root, 'missing-pf'),
  });
  config.factoryWorkflows = factory;
  config.customWorkflows = custom;
  config.pfCalls = await registeredFolders(state, [workspace]);

  const station = createStation({ config, adapters: { pi: adapter, claude: adapter } });
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  config.origin.port = String(address.port);
  const origin = config.origin.origin;

  t.after(async () => {
    for (const s of station.services.sessions.store.sessions.values()) {
      await station.services.sessions.stop(owner, { id: s.id });
    }
    await station.close();
    await rm(root, { recursive: true, force: true });
  });

  const login = await fetch(`${origin}/api/web-auth`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ password: 'secret' }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0];

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(origin + path, {
      method,
      headers: {
        cookie,
        origin,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };

  return { station, controls, api };
}

test('station publishes copy.changed and reports editing state across workflow, agent, skill, and automation lists', async t => {
  const { station, controls, api } = await startStationFixture(t);
  const bus = station.services.bus;
  const allTopics = [
    topics.library('workflow'),
    topics.library('agent'),
    topics.library('skill'),
    topics.library('automation'),
  ];
  const { events, stop } = collect(bus, allTopics);
  t.after(stop);

  const count = (topic: string) => events.filter(e => e.topic === topic && e.kind === 'copy.changed').length;

  async function verifyLifecycle(spec: {
    topic: string;
    sessionId: string;
    readEditing: () => Promise<string | undefined>;
  }) {
    const { topic, sessionId, readEditing } = spec;
    const beforeStart = count(topic);
    const prompted = await api('POST', `/api/agent/${sessionId}`, { type: 'prompt', message: 'make a change' });
    assert.equal(prompted.status, 200, `${topic}: prompt accepted`);
    assert.equal(count(topic), beforeStart + 1, `${topic}: agent_start alone publishes copy.changed`);
    assert.equal(await readEditing(), 'running', `${topic}: running editing state`);

    const control = controls.get(sessionId)!;
    const beforeUserMsg = count(topic);
    control.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'make a change' }] } });
    assert.equal(count(topic), beforeUserMsg + 1, `${topic}: user message_end alone publishes copy.changed`);

    const beforeAssistantMsg = count(topic);
    control.onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } });
    assert.equal(count(topic), beforeAssistantMsg, `${topic}: assistant message_end does not publish copy.changed`);
    const beforeAsk = count(topic);
    control.onEvent({ type: 'extension_ui_request', id: `ask-${topic}`, method: 'confirm', title: '确认', message: '继续？' });
    assert.equal(count(topic), beforeAsk + 1, `${topic}: question publishes copy.changed`);
    assert.equal(await readEditing(), 'awaiting', `${topic}: awaiting editing state`);

    const beforeClose = count(topic);
    control.onEvent({ type: 'extension_ui_closed', id: `ask-${topic}` });
    assert.equal(count(topic), beforeClose + 1, `${topic}: question close publishes copy.changed`);
    assert.equal(await readEditing(), 'running', `${topic}: returns to running after close`);

    const beforeTool = count(topic);
    control.onEvent({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'write', isError: false, result: {} });
    control.onEvent({ type: 'tool_execution_end', toolCallId: 't2', toolName: 'write', isError: false, result: {} });
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(count(topic), beforeTool + 1, `${topic}: batched tool_execution_end publishes once`);

    const beforeSettle = count(topic);
    control.onEvent({ type: 'agent_settled' });
    assert.equal(count(topic), beforeSettle + 1, `${topic}: settlement publishes copy.changed`);
    assert.equal(await readEditing(), undefined, `${topic}: idle omits editing`);
  }

  const wfTopic = topics.library('workflow');
  const openedWf = await api('POST', '/api/lanes/copies', { kind: 'new', name: 'my-lane', summary: 'desc' });
  assert.equal(openedWf.status, 200);
  assert.ok(count(wfTopic) >= 1);
  const wfId = openedWf.body.id as string;
  const wfWriteBefore = count(wfTopic);
  const writtenWf = await api('PUT', `/api/lanes/copies/${wfId}`, { path: 'do.md', content: 'step body' });
  assert.equal(writtenWf.status, 200);
  assert.equal(count(wfTopic), wfWriteBefore + 1);
  const wfChat = await api('POST', '/api/lanes/sessions', { id: wfId, harness: 'pi' });
  assert.equal(wfChat.status, 200);
  await verifyLifecycle({
    topic: wfTopic,
    sessionId: wfChat.body.sessionId as string,
    readEditing: async () => {
      const list = await api('GET', '/api/lanes/copies');
      const row = (list.body.copies as { id: string; editing?: string }[]).find(c => c.id === wfId);
      assert.ok(row);
      return 'editing' in row ? row.editing : undefined;
    },
  });

  const wfPrompted = await api('POST', `/api/agent/${wfChat.body.sessionId as string}`, { type: 'prompt', message: 'edit again' });
  assert.equal(wfPrompted.status, 200);
  const wfControl = controls.get(wfChat.body.sessionId as string)!;
  const wfPendingBefore = count(wfTopic);
  wfControl.onEvent({ type: 'tool_execution_end', toolCallId: 't-cancel', toolName: 'write', isError: false, result: {} });
  const secondWf = await api('POST', '/api/lanes/copies', { kind: 'new', name: 'my-lane-2', summary: 'desc' });
  assert.equal(secondWf.status, 200);
  assert.equal(count(wfTopic), wfPendingBefore + 1);
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(count(wfTopic), wfPendingBefore + 1, 'workflow route mutation cancels pending tool batch');
  wfControl.onEvent({ type: 'agent_settled' });

  const agentTopic = topics.library('agent');
  const openedAgent = await api('POST', '/api/settings/agents', { action: 'draft' });
  assert.equal(openedAgent.status, 200);
  assert.ok(count(agentTopic) >= 1);
  const agentId = openedAgent.body.saved as string;
  const agentChat = await api('POST', '/api/agent/new', { type: 'ensure_session', draft: agentId });
  assert.equal(agentChat.status, 200);
  await verifyLifecycle({
    topic: agentTopic,
    sessionId: agentChat.body.sessionId as string,
    readEditing: async () => {
      const list = await api('GET', '/api/settings/agents');
      const row = (list.body.drafts as { id: string; editing?: string }[]).find(d => d.id === agentId);
      assert.ok(row);
      return 'editing' in row ? row.editing : undefined;
    },
  });

  const skillTopic = topics.library('skill');
  const openedSkill = await api('POST', '/api/settings/skills', { action: 'draft' });
  assert.equal(openedSkill.status, 200);
  assert.ok(count(skillTopic) >= 1);
  const skillId = openedSkill.body.saved as string;
  const skillChat = await api('POST', '/api/agent/new', { type: 'ensure_session', skill: skillId });
  assert.equal(skillChat.status, 200);
  await verifyLifecycle({
    topic: skillTopic,
    sessionId: skillChat.body.sessionId as string,
    readEditing: async () => {
      const list = await api('GET', '/api/settings/skills');
      const row = (list.body.drafts as { id: string; editing?: string }[]).find(d => d.id === skillId);
      assert.ok(row);
      return 'editing' in row ? row.editing : undefined;
    },
  });

  const autoTopic = topics.library('automation');
  const openedAuto = await api('POST', '/api/automations', { action: 'draft' });
  assert.equal(openedAuto.status, 200);
  assert.ok(count(autoTopic) >= 1);
  const autoId = openedAuto.body.saved as string;
  const autoChat = await api('POST', '/api/agent/new', { type: 'ensure_session', automation: autoId });
  assert.equal(autoChat.status, 200);
  await verifyLifecycle({
    topic: autoTopic,
    sessionId: autoChat.body.sessionId as string,
    readEditing: async () => {
      const list = await api('GET', '/api/automations');
      const row = (list.body.drafts as { id: string; editing?: string }[]).find(d => d.id === autoId);
      assert.ok(row);
      return 'editing' in row ? row.editing : undefined;
    },
  });
});
