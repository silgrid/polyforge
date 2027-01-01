// carries: apps/station/src/engine/here.ts packages/session/src/here.ts packages/workflow/src/service/here.ts packages/automation/src/here.ts apps/pf/src/kernel/help-here.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentListeners, HostHere, LaneFiles } from '@polyforge/contract';
import { HubRegistry } from '@polyforge/hub/host';
import { Router, TokenRegistry } from '@polyforge/identity';
import { run } from '@polyforge/pf/kernel';
import { Plan } from '@polyforge/settings';
import { customWorkflowsDir, formatLane, workflow } from '@polyforge/workflow/host';
import { hostHereRoute, type HostHereView } from '../../src/engine/here.ts';
import { listenStation } from '../../src/faces/socket.ts';
import { owner } from '../../src/services.ts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { wiredServices } from './wired.ts';

function fakeCore(profile: string, workspaces: Record<string, string[]>, apiKey: string) {
  const plan = Plan.build(Object.entries(workspaces).map(([workspace, projects]) => ({ workspace, projects })));
  return {
    profile,
    server: `http://127.0.0.1:8420/${profile}`,
    dataDir: `/tmp/cell-${profile}`,
    machineID: `machine-${profile}`,
    effectiveKey: apiKey,
    hubMaxConcurrentJobs: 2,
    pendingServer: '',
    lastHeartbeat: '',
    degraded: '',
    identityConflict: '',
    ports: {
      live: { getMapping: () => plan },
      queue: { maxConcurrent: () => 2, lenPending: () => 0 },
      runningSlots: () => 0,
    },
  };
}

function makeLaneFiles(name: string, options: { summary: string; ticketOnly?: boolean; briefText?: string; agentPrompt?: string }): LaneFiles {
  const steps = options.ticketOnly
    ? [{ id: 'build', run: 'session' as const, brief: 'steps/build.md' }, { id: 'merge', run: 'tool:merge' as const }]
    : [{ id: 'work', run: 'session' as const, brief: 'steps/work.md' }];
  const header = {
    format: 1 as const,
    lane: name,
    summary: options.summary,
    params: { env: 'prod' },
    steps,
  };
  return {
    'LANE.md': formatLane(header, '# Goal\n'),
    ...(options.ticketOnly
      ? { 'steps/build.md': options.briefText ?? 'build brief' }
      : { 'steps/work.md': options.briefText ?? 'work brief' }),
    ...(options.agentPrompt && { 'AGENT.md': `---\naccess: look\n---\n${options.agentPrompt}\n` }),
  };
}

function writeLaneDir(dir: string, files: LaneFiles): void {
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body, 'utf8');
  }
}

async function createHereWorld(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pf-here-station-'));
  later(t, () => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const hostDataDir = join(root, 'host-data');
  const factory = join(root, 'workflows');
  const custom = customWorkflowsDir(hostDataDir);
  const wsA = join(root, 'ws-a');
  const wsB = join(root, 'ws-b');
  const wsDisabled = join(root, 'ws-disabled');
  const outside = join(root, 'outside-edit-page');
  for (const dir of [state, hostDataDir, factory, custom, wsA, wsB, wsDisabled, outside]) {
    mkdirSync(dir, { recursive: true });
  }
  writeLaneDir(join(factory, 'ship'), makeLaneFiles('ship', {
    summary: 'built-in delivery lane',
    ticketOnly: true,
    briefText: 'CANARY_WORKFLOW_BRIEF',
    agentPrompt: 'CANARY_WORKFLOW_AGENT',
  }));

  const adapter = { available: async () => false, start: async () => { throw new Error('unused'); } } as never;
  const services = wiredServices({
    home: root,
    state,
    workspace: wsA,
    workspaces: {
      of: cwd => [wsA, wsB, wsDisabled].find(place => cwd === place || cwd.startsWith(`${place}/`)),
      roots: () => [wsA, wsB],
      pairs: () => [
        { workspace: wsA, profile: 'default', project: 'proj-a' },
        { workspace: wsB, profile: 'other', project: 'proj-b' },
      ],
      bound: async () => [],
      projects: async () => [],
      protectedPath: () => false,
      disabledAt: cwd => cwd === wsDisabled || cwd.startsWith(`${wsDisabled}/`),
      deletedAt: () => undefined,
    },
    adapters: { pi: adapter, claude: adapter, antigravity: adapter, codex: adapter },
  }, undefined, () => {});
  later(t, () => {
    services.sessions.stopTimers?.();
  });

  const hubs = new Map<string, { profile: string; cfg: Record<string, unknown>; live: Record<string, unknown>; core: ReturnType<typeof fakeCore> }>();
  const makeHub = (profile: string, workspaces: Record<string, string[]>, apiKey: string) => ({
    profile,
    cfg: { workflowsDir: factory, hostDataDir, piBin: 'pi', harnessRoot: '' },
    live: { getClaudeBin: () => 'claude' },
    core: fakeCore(profile, workspaces, apiKey),
  });
  hubs.set('default', makeHub('default', { [wsA]: ['proj-a'], [wsDisabled]: ['proj-disabled'] }, 'CANARY_API_KEY_DEFAULT'));
  hubs.set('other', makeHub('other', { [wsB]: ['proj-b'] }, 'CANARY_API_KEY_OTHER'));

  const registry = new HubRegistry({
    hostPath: join(root, 'config.toml'),
    configDir: root,
    dataDir: hostDataDir,
    coreOf: hub => (hub as unknown as { core: ReturnType<typeof fakeCore> }).core as never,
    lifecycle: {
      assemble: async () => { throw new Error('unused'); },
      start: async () => {},
      stop: async () => {},
    },
  });
  for (const [profile, hub] of hubs) {
    registry.install({ profile, file: join(root, 'config.toml'), hub, invalid: '', removed: false });
  }

  let listenersData: Record<string, AgentListeners> = {};
  const view: HostHereView = {
    registry,
    hubOf: cell => cell as never,
    harnesses: async () => ({
      pi: { found: true, bin: 'pi' },
      claude: { found: true, bin: 'claude' },
      codex: { found: false, bin: '' },
    }),
    services,
    listeners: () => listenersData,
  };

  const tokens = new TokenRegistry();
  const router = new Router({ hubs: registry });
  router.registerRoute('GET', '/host/here', 'host', hostHereRoute(view));
  const socket = join(root, 'here.sock');
  const server = await listenStation({ socket, router, tokens });
  later(t, () => server.close());

  async function runPfCmd(args: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
    let stdout = '';
    let stderr = '';
    const code = await run(args, {
      stdin: { readAll: () => Buffer.alloc(0) },
      cwd: options.cwd ?? wsA,
      stdout: { write: (text: string) => { stdout += text; return true; } },
      stderr: { write: (text: string) => { stderr += text; return true; } },
      env: {
        PATH: process.env.PATH ?? '',
        HOME: root,
        XDG_CONFIG_HOME: join(root, 'config'),
        POLYFORGE_DATA_DIR: hostDataDir,
        PF_DAEMON_SOCKET: socket,
        ...options.env,
      },
    } as never);
    return { code, stdout, stderr };
  }

  const wf = workflow({ factory, custom });
  return {
    root, state, factory, custom, wsA, wsB, wsDisabled, outside,
    services, lanes: wf.lanes, laneShares: wf.shares, tokens, runPfCmd,
    setListeners(next: Record<string, AgentListeners>) { listenersData = next; },
  };
}

test('custom, AIHub, deleted, disabled items and customized built-in workflows reflect immediately in pf help here', { timeout: 30_000 }, async t => {
  const w = await createHereWorld(t);

  const agentDraft = await w.services.sessions.agents.change(owner, { action: 'draft' });
  const agentId = agentDraft.saved!;
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { name: '自建审查' } });
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { note: '只看不改' } });
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { prompt: '请审查代码。' } });
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { callable: true } });
  await w.services.sessions.agents.change(owner, { action: 'draft-save', id: agentId });

  const skillDraft = await w.services.sessions.skills.change(owner, { action: 'draft' });
  await w.services.sessions.skills.change(owner, {
    action: 'draft-change', id: skillDraft.saved!, name: '接口核对', slug: 'api-check', when: '改动接口时用', text: '核对正文',
  });
  await w.services.sessions.skills.change(owner, { action: 'draft-save', id: skillDraft.saved! });

  const wfCopy = await w.lanes.openCopy({ kind: 'new', name: 'my-flow' });
  const wfFiles = makeLaneFiles('my-flow', { summary: 'custom flow' });
  let copyHash = wfCopy.hash ?? wfCopy.baseHash;
  for (const [path, content] of Object.entries(wfFiles)) {
    const written = await w.lanes.writeCopy(wfCopy.id, { path, content, ifHash: copyHash });
    copyHash = written.hash ?? copyHash;
  }
  await w.lanes.saveCopy(wfCopy.id);

  await w.lanes.openCopy({ kind: 'new', name: 'unsaved-draft' });

  const shipEdit = await w.lanes.openCopy({ kind: 'edit', name: 'ship' });
  await w.lanes.writeCopy(shipEdit.id, {
    path: 'LANE.md',
    content: makeLaneFiles('ship', { summary: 'edited built-in', ticketOnly: true })['LANE.md']!,
    ifHash: shipEdit.hash ?? shipEdit.baseHash,
  });
  await w.lanes.saveCopy(shipEdit.id);

  const autoDraft = await w.services.automations.change(owner, { action: 'draft' });
  await w.services.automations.change(owner, {
    action: 'draft-change', id: autoDraft.saved!, name: '检查 PR', slug: 'check-prs', note: '定时查 PR',
    schedule: { kind: 'repeat', everyMinutes: 5 }, topics: ['pr.new'], script: 'console.log("ok");',
  });
  await w.services.automations.change(owner, { action: 'draft-save', id: autoDraft.saved! });
  await w.services.automations.change(owner, { action: 'enable', id: 'check-prs' });

  const first = await w.runPfCmd(['help', 'here', '--json']);
  assert.equal(first.code, 0, first.stderr);
  const report = JSON.parse(first.stdout) as HostHere;
  assert.ok('items' in report.agents);
  assert.ok('items' in report.skills);
  assert.ok('items' in report.workflows);
  assert.ok('items' in report.automations);

  assert.equal(report.agents.items.find(a => a.id === agentId)?.source, 'custom');
  assert.equal(report.skills.items.find(s => s.id === 'api-check')?.source, 'custom');
  assert.equal(report.workflows.items.find(wf => wf.name === 'my-flow')?.source, 'custom');
  assert.equal(report.workflows.items.find(wf => wf.name === 'ship')?.source, 'builtin');
  assert.equal(report.workflows.items.some(wf => wf.name === 'unsaved-draft'), false);
  assert.equal('id' in report.workflows.items[0]!, false);
  const autoRow = report.automations.items.find(a => a.id === 'check-prs')!;
  assert.equal(autoRow.source, 'custom');
  assert.equal(autoRow.enabled, true);

  const text = await w.runPfCmd(['help', 'here']);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /自建审查.*自定义.*可派/);
  assert.match(text.stdout, /接口核对.*api-check.*自定义/);
  assert.match(text.stdout, /my-flow.*自定义/);
  assert.match(text.stdout, /ship.*内置/);
  assert.match(text.stdout, /检查 PR.*check-prs.*自定义.*启用/);

  await w.services.automations.change(owner, { action: 'disable', id: 'check-prs' });
  const disabledText = await w.runPfCmd(['help', 'here']);
  assert.match(disabledText.stdout, /检查 PR.*check-prs.*自定义.*停用/);

  const origin = { hub: 'default', user: 'u1', item: 'shared-1', by: 'alice', version: '20270101.1', at: '2027-01-01 00:00', hash: 'sha256:' + 'a'.repeat(64) };
  await w.services.sessions.agents.shares.install({ name: '共享审查', content: { note: '来自 AIHub', prompt: '审。' }, origin });
  await w.services.sessions.skills.shares.install({ content: { name: '共享技能', when: '需要时', text: '正文' }, origin }, 'shared-skill');
  await w.laneShares.install({ content: { files: makeLaneFiles('shared-flow', { summary: 'from hub' }) }, origin }, 'shared-flow');

  const afterInstall = JSON.parse((await w.runPfCmd(['help', 'here', '--json'])).stdout) as HostHere;
  assert.ok('items' in afterInstall.agents && 'items' in afterInstall.skills && 'items' in afterInstall.workflows);
  assert.equal(afterInstall.agents.items.find(a => a.name === '共享审查')?.source, 'aihub');
  assert.equal(afterInstall.skills.items.find(s => s.id === 'shared-skill')?.source, 'aihub');
  assert.equal(afterInstall.workflows.items.find(wf => wf.name === 'shared-flow')?.source, 'aihub');

  await w.services.sessions.agents.change(owner, { action: 'delete', id: agentId });
  await w.services.sessions.skills.change(owner, { action: 'delete', id: 'api-check' });
  const myFlowRead = await w.lanes.read('my-flow');
  await w.lanes.remove('my-flow', { ifHash: myFlowRead.hash });
  await w.services.automations.change(owner, { action: 'delete', id: 'check-prs' });

  const afterDelete = JSON.parse((await w.runPfCmd(['help', 'here', '--json'])).stdout) as HostHere;
  assert.ok('items' in afterDelete.agents && 'items' in afterDelete.skills && 'items' in afterDelete.workflows && 'items' in afterDelete.automations);
  assert.equal(afterDelete.agents.items.some(a => a.id === agentId), false);
  assert.equal(afterDelete.skills.items.some(s => s.id === 'api-check'), false);
  assert.equal(afterDelete.workflows.items.some(wf => wf.name === 'my-flow'), false);
  assert.equal(afterDelete.automations.items.some(a => a.id === 'check-prs'), false);
});

test('automation emitters, topic details, and agent listeners agree, including listener-only and non-object topics', { timeout: 30_000 }, async t => {
  const w = await createHereWorld(t);

  const agentDraft = await w.services.sessions.agents.change(owner, { action: 'draft' });
  const agentId = agentDraft.saved!;
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { name: 'PR 审查员' } });
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { note: '收到 PR 事件就审' } });
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { prompt: '审查 PR。' } });
  await w.services.sessions.agents.change(owner, { action: 'draft-save', id: agentId });

  w.setListeners({
    [agentId]: {
      on: true,
      listeners: [
        { id: 'l1', topic: 'github.review', workspace: w.wsA, text: '监听正文不该出现' },
        { id: 'l2', topic: 'listen.only', workspace: w.wsA, text: '另一条监听正文' },
      ],
    },
  });

  const autoDraft = await w.services.automations.change(owner, { action: 'draft' });
  await w.services.automations.change(owner, {
    action: 'draft-change', id: autoDraft.saved!, name: '监听 PR', slug: 'watch-pr', note: '发 github.review',
    schedule: { kind: 'repeat', everyMinutes: 10 }, topics: ['github.review'], script: 'console.log(1);',
  });
  await w.services.automations.change(owner, { action: 'draft-save', id: autoDraft.saved! });

  w.services.events.send({
    topic: 'github.review', id: 'pr-1', title: 'PR #1', data: { url: 'https://example/1', number: 1 },
    mode: 'live', source: 'automation', automationId: 'watch-pr',
  });
  w.services.events.send({
    topic: 'trial.only', id: 't-1', title: 'Trial', data: { secret: 'nope' },
    mode: 'trial', source: 'automation', automationId: 'watch-pr',
  });
  w.services.events.send({
    topic: 'list.topic', id: 'arr-1', title: 'Array payload', data: ['secret-item'],
    mode: 'live', source: 'cli',
  });

  const autoDetail = await w.runPfCmd(['help', 'here', 'automation', 'watch-pr']);
  assert.equal(autoDetail.code, 0, autoDetail.stderr);
  assert.match(autoDetail.stdout, /github\.review/);

  const topicDetail = await w.runPfCmd(['help', 'here', 'topic', 'github.review']);
  assert.equal(topicDetail.code, 0, topicDetail.stderr);
  assert.match(topicDetail.stdout, /监听 PR \(watch-pr\)/);
  assert.match(topicDetail.stdout, /PR 审查员/);
  assert.match(topicDetail.stdout, /number, url/);
  assert.match(topicDetail.stdout, /pf event send --topic github\.review/);

  const agentDetail = await w.runPfCmd(['help', 'here', 'agent', agentId]);
  assert.equal(agentDetail.code, 0, agentDetail.stderr);
  assert.match(agentDetail.stdout, /github\.review/);
  assert.match(agentDetail.stdout, /listen\.only/);

  const listenOnly = await w.runPfCmd(['help', 'here', 'topic', 'listen.only']);
  assert.equal(listenOnly.code, 0, listenOnly.stderr);
  assert.match(listenOnly.stdout, /Emitters: none/);
  assert.match(listenOnly.stdout, /PR 审查员/);

  const listTopic = await w.runPfCmd(['help', 'here', 'topic', 'list.topic']);
  assert.equal(listTopic.code, 0, listTopic.stderr);
  assert.match(listTopic.stdout, /data type: array/);
  assert.doesNotMatch(listTopic.stdout, /secret-item/);

  const overview = await w.runPfCmd(['help', 'here', '--json']);
  const doc = JSON.parse(overview.stdout) as HostHere;
  assert.ok('items' in doc.topics);
  assert.equal(doc.topics.items.some(topic => topic.name === 'trial.only'), false);
});

test('no prompts, openings, timer/listener words, skill text, scripts, logs, event payloads or keys leak, and steps see only their AIHub', { timeout: 30_000 }, async t => {
  const w = await createHereWorld(t);

  const canaries = [
    'CANARY_AGENT_PROMPT',
    'CANARY_AGENT_OPENING',
    'CANARY_AGENT_PROJECT_OPENING',
    'CANARY_TIMER_TEXT',
    'CANARY_LISTENER_TEXT',
    'CANARY_SKILL_BODY',
    'CANARY_AUTOMATION_SCRIPT',
    'CANARY_RUN_LOG',
    'CANARY_EVENT_TITLE',
    'CANARY_EVENT_ID',
    'CANARY_EVENT_DATA_VAL',
    'CANARY_WORKFLOW_BRIEF',
    'CANARY_WORKFLOW_AGENT',
    'CANARY_API_KEY_DEFAULT',
    'CANARY_API_KEY_OTHER',
  ];

  const agentDraft = await w.services.sessions.agents.change(owner, { action: 'draft' });
  const agentId = agentDraft.saved!;
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { name: '保密智能体' } });
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { note: '公开简介' } });
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { prompt: '这是提示词 CANARY_AGENT_PROMPT' } });
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { opening: '开场 CANARY_AGENT_OPENING' } });
  await w.services.sessions.agents.change(owner, {
    action: 'draft-change', id: agentId, change: { openings: { 'default/proj-a': '项目开场 CANARY_AGENT_PROJECT_OPENING' } },
  });
  await w.services.sessions.agents.change(owner, { action: 'draft-save', id: agentId });
  await w.services.sessions.agents.change(owner, {
    action: 'timers', id: agentId, on: true,
    timers: [{ id: 'tm-1', at: '09:00', zone: 'Asia/Shanghai', workspace: w.wsA, text: '定时话术 CANARY_TIMER_TEXT' }],
  });
  w.setListeners({
    [agentId]: {
      on: true,
      listeners: [{ id: 'ls-1', topic: 'secret.topic', workspace: w.wsA, text: '监听话术 CANARY_LISTENER_TEXT' }],
    },
  });

  const skillDraft = await w.services.sessions.skills.change(owner, { action: 'draft' });
  await w.services.sessions.skills.change(owner, {
    action: 'draft-change', id: skillDraft.saved!, name: '保密技能', slug: 'secret-skill',
    when: '需要核对时用', text: '技能全文 CANARY_SKILL_BODY',
  });
  await w.services.sessions.skills.change(owner, { action: 'draft-save', id: skillDraft.saved! });

  const autoDraft = await w.services.automations.change(owner, { action: 'draft' });
  await w.services.automations.change(owner, {
    action: 'draft-change', id: autoDraft.saved!, name: '保密任务', slug: 'secret-auto', note: '任务说明',
    schedule: { kind: 'repeat', everyMinutes: 5 }, topics: ['secret.topic'],
    script: 'console.log("CANARY_AUTOMATION_SCRIPT");',
  });
  await w.services.automations.change(owner, { action: 'draft-save', id: autoDraft.saved! });
  const statePath = join(w.state, 'automation-state.json');
  writeFileSync(statePath, JSON.stringify({
    'secret-auto': {
      enabled: true,
      runs: [{ id: 'arun_1', startedAt: Date.UTC(2027, 0, 1, 8, 0, 0), status: 'ok', outputTail: '日志输出 CANARY_RUN_LOG' }],
    },
  }, null, 2));

  w.services.events.send({
    topic: 'secret.topic',
    id: 'CANARY_EVENT_ID',
    title: '事件标题 CANARY_EVENT_TITLE',
    data: { payloadKey: 'CANARY_EVENT_DATA_VAL' },
    mode: 'live',
    source: 'automation',
    automationId: 'secret-auto',
  });

  const calls = [
    ['help', 'here'],
    ['help', 'here', '--json'],
    ['help', 'here', 'agent', agentId],
    ['help', 'here', 'skill', 'secret-skill'],
    ['help', 'here', 'workflow', 'ship'],
    ['help', 'here', 'automation', 'secret-auto'],
    ['help', 'here', 'topic', 'secret.topic'],
  ];
  for (const args of calls) {
    const res = await w.runPfCmd(args);
    assert.equal(res.code, 0, `${args.join(' ')}: ${res.stderr}`);
    for (const canary of canaries) {
      assert.equal(res.stdout.includes(canary), false, `${args.join(' ')} leaked ${canary}`);
      assert.equal(res.stderr.includes(canary), false, `${args.join(' ')} stderr leaked ${canary}`);
    }
  }

  const outsideReport = JSON.parse((await w.runPfCmd(['help', 'here', '--json'], { cwd: w.outside })).stdout) as HostHere;
  assert.ok('items' in outsideReport.projects);
  assert.deepEqual(outsideReport.projects.items, [
    { profile: 'default', projects: ['proj-a'] },
    { profile: 'other', projects: ['proj-b'] },
  ]);

  const stepToken = w.tokens.mint({ kind: 'step', cell: 'default', wi: 'wi_1', step: 'build', round: 1, spawnN: 1 });
  const stepRes = await w.runPfCmd(['help', 'here', '--json'], {
    cwd: w.outside,
    env: { PF_WI_ID: 'wi_1', PF_DAEMON_ID: 'm-1', PF_STEP_TOKEN: stepToken },
  });
  assert.equal(stepRes.code, 0, stepRes.stderr);
  const stepDoc = JSON.parse(stepRes.stdout) as HostHere;
  assert.ok('items' in stepDoc.projects);
  assert.deepEqual(stepDoc.projects.items, [{ profile: 'default', projects: ['proj-a'] }]);

  const taskToken = w.tokens.mint({ kind: 'task', cell: 'other', wi: 'wi_2', step: 't', round: 1, spawnN: 1 });
  const taskRes = await w.runPfCmd(['help', 'here', '--json'], {
    cwd: w.outside,
    env: { PF_TASK_ID: 'task_1', PF_DAEMON_ID: 'm-1', PF_TASK_TOKEN: taskToken },
  });
  assert.equal(taskRes.code, 0, taskRes.stderr);
  const taskDoc = JSON.parse(taskRes.stdout) as HostHere;
  assert.ok('items' in taskDoc.projects);
  assert.deepEqual(taskDoc.projects.items, [{ profile: 'other', projects: ['proj-b'] }]);

  const butlerToken = w.tokens.mint({ kind: 'butler', cell: 'default', wi: 'wi_1', step: '', round: 0, spawnN: 0 });
  const butlerRes = await w.runPfCmd(['help', 'here', '--json'], {
    cwd: w.wsA,
    env: { PF_ACTOR: 'butler', PF_BUTLER_TOKEN: butlerToken },
  });
  assert.equal(butlerRes.code, 0, butlerRes.stderr);
});

test('a broken agents file only fails the agents section while all other sections remain readable', { timeout: 30_000 }, async t => {
  const w = await createHereWorld(t);
  writeFileSync(join(w.state, 'agents.json'), '{not valid json', 'utf8');
  const res = await w.runPfCmd(['help', 'here', '--json']);
  assert.equal(res.code, 0, res.stderr);
  const doc = JSON.parse(res.stdout) as HostHere;
  assert.ok('error' in doc.agents);
  assert.ok('items' in doc.projects && doc.projects.items.length === 1);
  assert.ok('items' in doc.harnesses && doc.harnesses.items.includes('pi'));
  assert.ok('items' in doc.skills);
  assert.ok('items' in doc.workflows && doc.workflows.items.some(wf => wf.name === 'ship'));
  assert.ok('items' in doc.automations);
  assert.ok('items' in doc.topics);
  assert.equal(readFileSync(join(w.state, 'agents.json'), 'utf8'), '{not valid json');
});

test('values are masked via kernel.mask, broken workflows carry masked error without start commands, same-ms events keep the latest, and agent models separate effort from model', { timeout: 30_000 }, async t => {
  const w = await createHereWorld(t);

  const secretKey = 'sk-1234567890abcdefghijklmnop';
  const secretToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';
  const secretUrl = 'https://alice:topsecretpass@example.test/repo';
  const secretParam = 'api_key=verysecretvalue123';

  writeLaneDir(join(w.custom, 'secret-params'), {
    'LANE.md': formatLane({
      format: 1,
      lane: 'secret-params',
      summary: `summary with ${secretKey}`,
      params: {
        mode: 'fast',
        api_key: '普通字符串',
        my_token: 'token with spaces',
        endpoint: secretUrl,
        auth: secretParam,
      },
      steps: [{ id: 'work', run: 'session', brief: 'steps/work.md' }],
    }, '# Goal\n'),
    'steps/work.md': 'brief',
  });

  writeLaneDir(join(w.custom, 'broken-lane'), {
    'LANE.md': formatLane({
      format: 1,
      lane: 'broken-lane',
      summary: 'missing brief',
      steps: [{ id: 'work', run: 'session', brief: `steps/${secretKey}.md` }],
    }, '# Goal\n'),
  });

  const agentDraft = await w.services.sessions.agents.change(owner, { action: 'draft' });
  const agentId = agentDraft.saved!;
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { name: '模型测试' } });
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { note: `note ${secretToken}` } });
  await w.services.sessions.agents.change(owner, { action: 'draft-change', id: agentId, change: { prompt: '提示词。' } });
  await w.services.sessions.agents.change(owner, {
    action: 'draft-change',
    id: agentId,
    change: {
      picks: {
        models: [
          { harness: 'claude', effort: 'high' },
          { harness: 'claude', model: { id: 'high' } },
        ],
      },
    },
  });
  await w.services.sessions.agents.change(owner, { action: 'draft-save', id: agentId });

  const autoDraft = await w.services.automations.change(owner, { action: 'draft' });
  await w.services.automations.change(owner, {
    action: 'draft-change', id: autoDraft.saved!, name: '带密钥说明', slug: 'masked-auto',
    note: `uses ${secretToken} and ${secretUrl}`,
    schedule: { kind: 'repeat', everyMinutes: 5 }, topics: ['same.ms'], script: 'console.log(1);',
  });
  await w.services.automations.change(owner, { action: 'draft-save', id: autoDraft.saved! });
  writeFileSync(join(w.state, 'automation-state.json'), JSON.stringify({
    'masked-auto': {
      enabled: true,
      runs: [{ id: 'arun_2', startedAt: 1700000000000, status: 'failed', reason: `failed on ${secretUrl}` }],
    },
  }, null, 2));

  w.services.events.send({
    topic: 'same.ms', id: 'ev-1', title: 'first', data: { oldField: 1 }, mode: 'live', source: 'cli', at: 1700000000000,
  });
  w.services.events.send({
    topic: 'same.ms', id: 'ev-2', title: 'second', data: { newField: 2 }, mode: 'live', source: 'cli', at: 1700000000000,
  });

  const jsonRes = await w.runPfCmd(['help', 'here', '--json']);
  assert.equal(jsonRes.code, 0, jsonRes.stderr);
  for (const leak of [secretKey, secretToken, 'topsecretpass', 'verysecretvalue123', '普通字符串', 'token with spaces']) {
    assert.equal(jsonRes.stdout.includes(leak), false, `JSON leaked ${leak}`);
  }
  const doc = JSON.parse(jsonRes.stdout) as HostHere;
  assert.ok('items' in doc.workflows && 'items' in doc.topics && 'items' in doc.agents);

  const maskedWf = doc.workflows.items.find(item => item.name === 'secret-params')!;
  assert.equal(maskedWf.params.mode, 'fast');
  assert.equal(maskedWf.params.api_key, '***');
  assert.equal(maskedWf.params.my_token, '***');

  const broken = doc.workflows.items.find(item => item.name === 'broken-lane')!;
  assert.ok(broken.error);
  assert.equal(broken.error.includes(secretKey), false);
  const brokenText = await w.runPfCmd(['help', 'here', 'workflow', 'broken-lane']);
  assert.equal(brokenText.code, 0, brokenText.stderr);
  assert.match(brokenText.stdout, /Error:/);
  assert.doesNotMatch(brokenText.stdout, /Start with ticket|Start without ticket/);
  assert.ok(doc.workflows.items.some(item => item.name === 'ship' && !item.error));

  const sameMsTopic = doc.topics.items.find(item => item.name === 'same.ms')!;
  assert.deepEqual(sameMsTopic.lastEvent?.dataKeys, ['newField']);

  const modelAgent = doc.agents.items.find(item => item.id === agentId)!;
  assert.deepEqual(modelAgent.models, [
    { harness: 'claude', effort: 'high' },
    { harness: 'claude', model: 'high' },
  ]);
  const modelText = await w.runPfCmd(['help', 'here', 'agent', agentId]);
  assert.equal(modelText.code, 0, modelText.stderr);
  assert.match(modelText.stdout, /claude \(default model, effort: high\)/);
  assert.match(modelText.stdout, /claude:high/);
});

test('here report includes workflow step inputs, owes, declared actions, and registered host actions', { timeout: 30_000 }, async t => {
  const w = await createHereWorld(t);
  const runMeta = { notify: { label: '发通知', mode: 'inline' as const } };
  w.services.useRuns({ guard: { actionMeta: () => runMeta } } as never);
  const { lanes } = workflow({ factory: w.factory, custom: w.custom, fields: { actions: runMeta } });
  const copy = await lanes.openCopy({ kind: 'new', name: 'digest' });
  const laneFiles: LaneFiles = {
    'LANE.md': [
      '---',
      'format: 1',
      'lane: digest',
      'summary: fetch and notify',
      'params: {sources: "a,b"}',
      'done: [{handoff: message}]',
      'steps:',
      '  - id: fetch',
      '    run: scripts/fetch.ts',
      '    budget: 5m',
      '    inputs: {sources: "param:sources"}',
      '    owes: [{file: artifacts/sources.json}, {handoff: count}]',
      '  - id: send',
      '    run: scripts/send.ts',
      '    budget: 5m',
      '    inputs: {count: "handoff:fetch.count"}',
      '    actions: [notify]',
      '    owes: [{handoff: message}]',
      '---',
      '正文',
    ].join('\n'),
    'scripts/fetch.ts': "export default () => ({ status: 'done', text: 'ok', fields: { count: 1 } });\n",
    'scripts/send.ts': "export default () => ({ status: 'done', text: 'ok', fields: { message: 'm1' } });\n",
  };
  let hash = copy.hash ?? copy.baseHash;
  for (const [path, content] of Object.entries(laneFiles)) {
    const written = await lanes.writeCopy(copy.id, { path, content, ifHash: hash });
    hash = written.hash ?? hash;
  }
  await lanes.saveCopy(copy.id);

  const jsonRes = await w.runPfCmd(['help', 'here', '--json']);
  assert.equal(jsonRes.code, 0, jsonRes.stderr);
  const doc = JSON.parse(jsonRes.stdout) as HostHere;
  assert.ok('items' in doc.workflows);
  assert.ok(doc.actions && 'items' in doc.actions);
  assert.deepEqual(doc.actions.items.map(a => [a.name, a.alone, a.scope]), [
    ['notify', undefined, 'run'],
    ['sync', true, 'ticket'],
    ['publish', true, 'ticket'],
    ['merge', true, 'ticket'],
  ]);
  const digest = doc.workflows.items.find(wf => wf.name === 'digest')!;
  assert.deepEqual(digest.steps, [
    { id: 'fetch', kind: 'script', inputs: { sources: 'param:sources' }, owes: ['file:artifacts/sources.json', 'handoff:count'] },
    { id: 'send', kind: 'script', inputs: { count: 'handoff:fetch.count' }, owes: ['handoff:message'], actions: ['notify'] },
  ]);

  const detail = await w.runPfCmd(['help', 'here', 'workflow', 'digest']);
  assert.equal(detail.code, 0, detail.stderr);
  assert.match(detail.stdout, /fetch \(script\) \[in: sources=param:sources; out: file:artifacts\/sources\.json, handoff:count\]/);
  assert.match(detail.stdout, /send \(script\) \[in: count=handoff:fetch\.count; out: handoff:message; actions: notify\]/);
});
