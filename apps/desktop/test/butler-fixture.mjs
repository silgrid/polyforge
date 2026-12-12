// The host's 管家 routes and a running work item's run view as the fake host answers them (src/renderer/butler-client.ts
// names the shapes). `reset({ butler })` takes `{ rows, handoverThreshold, cards, runs, dispatch, transcript, handbook,
// refuse }`; each butler row with a `sessionId` gets a session of kind 'butler' the session list leaves out, as the
// host keeps it out (like a workflow-author session), seeded with `messages`. `turnRunning` names the projects whose
// butler takes an answer as the host does while a Claude turn runs: kept on its item, marked answered.

const minutes = n => new Date(Date.parse('2026-12-08T10:00:00Z') + n * 60_000).toISOString();

export const butlerLane = {
  name: 'develop', max_rewinds: 2, landing_lock: { enter: 'sync', exit: 'merge' }, uncounted_rewinds: { max: 2 },
  steps: [
    { id: 'build' }, { id: 'review', gate: true, on_fail: 'build' }, { id: 'fixup', gate: true, on_fail: 'build', fixup_only: true },
    { id: 'sync' }, { id: 'verification', gate: true, on_fail: 'build' }, { id: 'publish', gate: true, on_fail: 'build', skippable: true },
    { id: 'merge' }, { id: 'wrap' },
  ],
};

export function butlerDefaults() {
  return {
    handoverThreshold: 600_000,
    rows: [
      { cell: 'default', project: 'polyforge', state: 'running', sessionId: 'butler-polyforge', harness: 'claude', model: 'claude-opus-5-5',
        generation: 3, context: { used: 312_000, threshold: 600_000 }, lastHandoverAt: minutes(-58),
        messages: ['#437 已合入，已领取 #473（执行人是你，主主机是本机）。'],
        pending: [
          { id: 'q1', at: minutes(-8), slug: 'polyforge#475', step: 'build', title: '新动词叫 pf ops pull 还是并进 pf ops auto？',
            body: '步骤搁置并留言：方案里两种写法都提过。我的建议：用 pf ops pull。',
            options: [{ id: 'pull', label: 'pf ops pull', recommended: true }, { id: 'auto', label: '并进 pf ops auto' }] },
          { id: 'q2', at: minutes(5), title: 'pi:glm-5.3 连续 3 次「额度不足」', body: '引擎已换到下一个候选并在等待重试。',
            options: [{ id: 'wait', label: '知道了，继续等', recommended: true }, { id: 'retry', label: '我已充值，立即重试' }] },
        ] },
      { cell: 'default', project: 'sandbox', state: 'no-model', reason: '项目的模型链里没有可用的模型', generation: 0, pending: [] },
    ],
    cards: [
      { job: { wi: 'wi_run473', slug: 'polyforge#473', profile: 'default', project: 'polyforge', status: 'running' },
        goal: '车道改到本地，保留独立工作树、验收记录与回退说明；下次恢复时能从同一个执行步骤继续，并保留原来的配置和测试证据。若发现新的阻断问题，仍要提供独立复现与验证。', currentStep: 'review', model: 'claude:claude-opus-5-5:high' },
      { job: { wi: 'wi_run475', slug: 'polyforge#475', profile: 'default', project: 'polyforge', status: 'parked' },
        goal: '管家底层接口', currentStep: 'build' },
      { job: { wi: 'wi_run88', slug: 'sandbox#88', profile: 'default', project: 'sandbox', status: 'running' },
        goal: '登录页修复', currentStep: 'verification' },
    ],
    runs: {
      wi_run473: {
        wi: 'wi_run473', slug: 'polyforge#473', profile: 'default', project: 'polyforge', status: 'running', goal: '车道改到本地',
        currentStep: 'review', startedAt: new Date(Date.now() - 41 * 60_000).toISOString(), executor: '你', local: true,
        branch: { name: 'lane/473-lanes-local', commits: 3 }, tokens: { input: 182_000, cacheRead: 9_800_000, output: 21_000 },
        lane: butlerLane, runs: { build: 2, review: 2 }, skipped: ['publish'], rewinds: [{ from: 'review', to: 'build', count: 1 }],
        counts: { rewinds: 1, uncounted: 0, fixups: 0 },
        rounds: [
          { round: 1, steps: [{ step: 'build', status: 'done', durationMs: 26 * 60_000 },
            { step: 'review', status: 'failed_gate', durationMs: 9 * 60_000, reason: '3 个阻断问题（缺回退测试、两处文档未联动）' }] },
          { round: 2, steps: [{ step: 'build', status: 'done', durationMs: 14 * 60_000 }, { step: 'review', status: 'in_progress', durationMs: 6 * 60_000 }] },
        ],
        overrides: { publish: { by: '你', at: '2026-12-08T13:20:00Z' } },
        logTail: ['[build] unit 2/5 red: installed.test.ts › keeps a modified copy (expected)', '[build] edit installed.ts (+38 −4)'],
      },
    },
    dispatch: {
      wi_run473: { wi: 'wi_run473', posture: 'running', steps: [
        { id: 'build', status: 'done', skippable: false, canOverrideModels: true, effective: ['pi:zai/glm-5.3:medium'], source: 'step_tiers.default' },
        { id: 'review', status: 'in_progress', skippable: false, canOverrideModels: true, effective: ['claude:claude-opus-5-5:high', 'pi:zai/glm-5.3:medium'], source: 'bundle develop' },
        { id: 'fixup', status: 'pending', skippable: false, canOverrideModels: true, effective: ['pi:zai/glm-5.3'], source: 'step_tiers.default' },
        { id: 'verification', status: 'pending', skippable: true, canOverrideModels: true, effective: ['pi:zai/glm-5.3:medium'], source: 'step_tiers.default' },
        { id: 'publish', status: 'pending', skippable: true, canOverrideModels: true, skip: true, models: ['pi:zai/glm-5.3'], effective: ['pi:zai/glm-5.3'], source: 'step override' },
        { id: 'merge', status: 'pending', skippable: false, canOverrideModels: true, effective: ['pi:deepseek/deepseek-flash:off'], source: 'steps.polyforge.default.models' },
      ] },
    },
    transcript: [
      { seq: 1, spawn: 4, role: 'assistant', kind: 'thinking', text: '同步时要区分没改过的出厂车道和改过的。', at: minutes(30) },
      { seq: 2, spawn: 4, role: 'assistant', kind: 'tool_call', tool: 'Read', input: '{"path":"installed.ts"}', at: minutes(31) },
      { seq: 3, spawn: 4, role: 'assistant', kind: 'text', text: '正在写 syncFactory 的测试。', at: minutes(32) },
    ],
    // Work items whose analysis waits for the owner (needs_owner), listed through the workspace that maps them.
    analyses: [
      { id: 'wi_ana480', slug: 'polyforge#480', project: 'polyforge', profile: 'default', status: 'needs_owner', bundle_name: 'develop',
        goal: '删掉旧的任务页', source: 'human',
        content: '# 删掉旧的任务页\n\n## 分析\n\n- 改 3 个文件，只动页面。\n- 建议：任务页的分析卡片挪进运行态。\n\n## 验收\n\n- 页面里没有旧入口。',
        prepAsks: [{ trigger: '改变产品行为', text: '旧入口直接删，不留跳转？推荐：直接删。' }] },
    ],
    handbook: { project: { text: '# polyforge 项目手册\n发版前先过集成批次。', updatedAt: minutes(-120) },
      general: { text: '# 通用手册\n需要人裁决的事一律问人。', modified: false, factoryUpdated: false } },
  };
}

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }] });

export function createButler(options, sessions) {
  const state = { ...butlerDefaults(), ...structuredClone(options ?? {}) };
  const factory = state.handbook.general.text;
  const writes = [];
  for (const row of state.rows) {
    if (!row.sessionId) continue;
    const now = Date.now();
    sessions.set(row.sessionId, { id: row.sessionId, kind: 'butler', harness: row.harness ?? 'pi', cwd: '/fixture/work',
      context: [user('开场：读手册，起盯事件脚本。'), ...(row.messages ?? []).map(assistant)], running: false, lastMessageAt: now, counted: 0,
      seenAt: now, archived: false });
  }
  const view = ({ messages, ...row }) => row.sessionId ? { cwd: '/fixture/work', ...row } : row;
  const send = (response, value, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
    return true;
  };
  function route(response, method, pathname, searchParams, input) {
    if (pathname === '/api/polyforge/cards' && method === 'GET') {
      return send(response, { pfPresent: true, cards: state.cards });
    }
    if (pathname === '/api/polyforge/run' && method === 'GET') {
      const run = state.runs[searchParams.get('wi')];
      return run ? send(response, { run }) : send(response, { error: '本机没有此工单的运行记录。' }, 404);
    }
    if (pathname === '/api/polyforge/override') {
      const wi = method === 'GET' ? searchParams.get('wi') : input?.wi;
      const dispatch = state.dispatch[wi];
      if (!dispatch) return send(response, { error: '未找到此工单。' }, 404);
      if (method === 'GET') return send(response, { view: dispatch });
      writes.push({ ...input });
      const step = dispatch.steps.find(row => row.id === input?.step);
      if (!step) return send(response, { ok: false, outcome: 'refused', error: '步骤无效。' }, 400);
      if (input.action === 'skip' || input.action === 'unskip') step.skip = input.action === 'skip';
      if (input.action === 'models') {
        step.models = input.models.map(({ harness, model, effort }) => `${harness}:${model}${effort ? `:${effort}` : ''}`);
        step.effective = step.models;
      }
      if (input.action === 'clear-models') delete step.models;
      step.source = 'step override';
      return send(response, { ok: true, result: { changed: true, posture: dispatch.posture, published: true, step } });
    }
    if (pathname === '/api/polyforge/transcript' && method === 'GET') {
      const after = Number(searchParams.get('after') ?? 0);
      const entries = state.transcript.filter(entry => entry.seq > after);
      return send(response, { transcript: { work_item: searchParams.get('wi'), dispatches: [{ spawn: 4, step: 'review', harness: 'claude', round: 2,
        started_at: minutes(29), running: true }], selection: { step: searchParams.get('step'), spawns: [4] }, entries,
        total: state.transcript.length, next_after: state.transcript.at(-1)?.seq ?? 0, more: false } });
    }
    if (pathname === '/api/polyforge/work-items' && method === 'GET' && searchParams.get('status') === 'needs_owner') {
      return send(response, { pairs: [], items: state.analyses.filter(row => row.status === 'needs_owner').map(({ content, prepAsks, ...row }) => row) });
    }
    const analysis = /^\/api\/polyforge\/work-items\/([^/]+)$/.exec(pathname)?.[1];
    const analyzed = analysis && state.analyses.find(row => row.id === decodeURIComponent(analysis));
    if (analyzed && method === 'GET') return send(response, { item: analyzed });
    if (pathname === '/api/polyforge/prep' && method === 'POST') {
      writes.push({ prep: input });
      const row = state.analyses.find(item => item.id === input?.wi);
      if (!row) return send(response, { ok: false, outcome: 'refused', error: '工单不在等人回答。' }, 409);
      row.status = input.action === 'confirm' ? 'ready' : 'draft';
      return send(response, { ok: true, action: input.action });
    }
    if (!pathname.startsWith('/api/butler')) return false;
    if (state.refuse) return send(response, { error: state.refuse }, 503);
    if (pathname === '/api/butler' && method === 'GET') {
      return send(response, { rows: state.rows.map(view), handoverThreshold: state.handoverThreshold });
    }
    if (pathname === '/api/butler/settings' && method === 'PUT') {
      writes.push({ settings: input });
      state.handoverThreshold = input.handoverThreshold;
      return send(response, { handoverThreshold: state.handoverThreshold });
    }
    if (pathname === '/api/butler/handbook') {
      if (method === 'PUT') {
        writes.push({ handbook: input });
        if (input.part === 'general') Object.assign(state.handbook.general, { text: input.text, modified: input.text !== factory });
        else Object.assign(state.handbook.project, { text: input.text, updatedAt: new Date().toISOString() });
      }
      return send(response, state.handbook);
    }
    if (pathname === '/api/butler/handbook/restore' && method === 'POST') {
      Object.assign(state.handbook.general, { text: factory, modified: false });
      return send(response, state.handbook);
    }
    const [, cell, project, action] = /^\/api\/butler\/([^/]+)\/([^/]+)\/(restart|answer)$/.exec(pathname) ?? [];
    const row = state.rows.find(item => item.cell === cell && item.project === project);
    if (!row || method !== 'POST') return send(response, { error: 'Not found.' }, 404);
    writes.push({ action, cell, project, ...input });
    if (action === 'restart') Object.assign(row, { state: 'starting', generation: row.generation });
    if (action === 'answer' && state.turnRunning?.includes(row.project)) {
      row.pending = row.pending.map(item => item.id !== input?.id ? item : { ...item, answered: {
        reply: `选项 ${input.option}「${item.options.find(option => option.id === input.option)?.label ?? ''}」`, at: new Date().toISOString() } });
    } else if (action === 'answer') row.pending = row.pending.filter(item => item.id !== input?.id);
    return send(response, { row: view(row) });
  }
  return { route, writes: () => writes };
}
