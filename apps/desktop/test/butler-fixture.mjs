const minutes = n => new Date(Date.now() - 10 * 60_000 + n * 60_000).toISOString();
const ago = ms => new Date(Date.now() - ms).toISOString();
const developHeader = { format: 1, lane: 'develop', summary: '开发', steps: [
  { id: 'build', run: 'session', budget: '60m' },
  { id: 'review', run: 'session', budget: '30m', back: ['build'] },
  { id: 'verification', run: 'session' },
  { id: 'publish', run: 'tool:publish', budget: '10m' },
  { id: 'merge', run: 'tool:merge', budget: '10m' },
] };

export function butlerDefaults() {
  return {
    handoverThreshold: 600_000,
    rows: [
      { cell: 'default', project: 'polyforge', state: 'running', sessionId: 'butler-polyforge', harness: 'claude', model: 'claude-opus-5-5',
        generation: 3, context: { used: 312_000, threshold: 600_000 }, lastHandoverAt: minutes(-58),
        ticket: { wi: 'wi_run473', cell: 'default', project: 'polyforge', state: 'running', generation: 1,
          sessionId: 'ticket-butler-473', harness: 'claude', model: 'claude-opus-5-5', cwd: '/fixture/work' },
        messages: ['#437 已合入，已领取 #473（执行人是你，主主机是本机）。'],
        pending: [
          { id: 'q1', at: minutes(-8), slug: 'polyforge#475', step: 'build', title: '新动词叫 pf ops pull 还是并进 pf ops auto？',
            body: '步骤搁置并留言：方案里两种写法都提过。我的建议：用 pf ops pull。',
            options: [{ id: 'pull', label: 'pf ops pull', recommended: true }, { id: 'auto', label: '并进 pf ops auto' }] },
          { id: 'q2', at: minutes(5), title: 'pi:glm-5.3 连续 3 次「额度不足」', body: '引擎已换到下一个候选并在等待重试。',
            options: [] },
        ] },
      { cell: 'default', project: 'sandbox', state: 'no-model', reason: '项目的模型链里没有可用的模型', generation: 0, pending: [] },
    ],
    cards: [
      { key: 'wi:default:wi_run473', wi: 'wi_run473', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
        slug: 'polyforge#473', status: 'running', group: 'running', step: 'review', model: 'claude:claude-opus-5-5:high',
        goal: '车道改到本地，保留独立工作树、验收记录与回退说明；下次恢复时能从同一个执行步骤继续，并保留原来的配置和测试证据。若发现新的阻断问题，仍要提供独立复现与验证。' },
      { key: 'wi:default:wi_run475', wi: 'wi_run475', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
        slug: 'polyforge#475', status: 'awaiting_answer', group: 'waiting', step: 'build', goal: '管家底层接口' },
      { key: 'wi:default:wi_run88', wi: 'wi_run88', profile: 'default', workspace: '/fixture/work', project: 'sandbox',
        slug: 'sandbox#88', status: 'running', group: 'running', step: 'verification', goal: '登录页修复' },
    ],
    dispatch: {
      wi_run473: { wi: 'wi_run473', posture: 'running', steps: [
        { id: 'build', status: 'done', skippable: false, canOverrideModels: true, effective: ['pi:zai/glm-5.3:medium'], source: 'host.default_models' },
        { id: 'review', status: 'in_progress', skippable: false, canOverrideModels: true, effective: ['claude:claude-opus-5-5:high', 'pi:zai/glm-5.3:medium'], source: 'bundle develop' },
        { id: 'verification', status: 'pending', skippable: true, canOverrideModels: true, effective: ['pi:zai/glm-5.3:medium'], source: 'host.default_models' },
        { id: 'publish', status: 'pending', skippable: true, canOverrideModels: true, skip: true, models: ['pi:zai/glm-5.3'], effective: ['pi:zai/glm-5.3'], source: 'step override' },
        { id: 'merge', status: 'pending', skippable: false, canOverrideModels: true, effective: ['pi:deepseek/deepseek-flash:off'], source: 'project' },
      ] },
    },
    // Work items waiting for their confirmation (needs_owner), listed through the workspace that maps them.
    analyses: [
      { id: 'wi_ana480', slug: 'polyforge#480', project: 'polyforge', profile: 'default', status: 'needs_owner', bundle_name: 'develop',
        goal: '删掉旧的任务页', source: 'human',
        brief: { what: '删掉旧的任务页', why: '任务页并入了运行态', after: '界面只剩一套入口' },
        content: '# 删掉旧的任务页\n\n## 分析\n\n- 改 3 个文件，只动页面。\n- 建议：任务页的分析卡片挪进运行态。\n\n## 验收\n\n- 页面里没有旧入口。',
        review: { verdict: 'pass', text: '结论：通过\n\n审查方式：子代理\n\n- 旧入口直接删，不留跳转。' } },
    ],
    handbook: { memory: { text: '# polyforge 项目手册\n发版前先过集成批次。', updatedAt: minutes(-120) },
      ticketMemory: { text: '# polyforge 票管家项目手册\n清理台账前先确认。', updatedAt: minutes(-90) },
      common: { text: '# 通用手册\n需要人裁决的事一律问人。', modified: false, factoryUpdated: false },
      project: { text: '# 项目管家手册\n按车道照看项目。', modified: false, factoryUpdated: false },
      ticket: { text: '# 票管家手册\n按本票车道推进。', modified: false, factoryUpdated: false } },
    runs: {
      wi_run473: {
        hub: 'default', project: 'polyforge',
        run: { wi: 'wi_run473', step: 'review', round: 2, session: 'step-review', lane: { project: 'polyforge', header: developHeader }, status: 'active', awaiting: 'session' },
        ledger: [
          { seq: 1, at: ago(52 * 60_000), change: { kind: 'run.opened', lane: { project: 'polyforge', header: developHeader }, settings: {} } },
          { seq: 2, at: ago(50 * 60_000), change: { kind: 'step.started', session: 'step-build-1', step: 'build', model: 'claude:claude-opus-5-5:high' } },
          { seq: 3, at: ago(35 * 60_000), change: { kind: 'step.handed_off', session: 'step-build-1' } },
          { seq: 4, at: ago(34 * 60_000), change: { kind: 'step.started', session: 'step-review-1', step: 'review', model: 'pi:zai/glm-5.3:medium' } },
          { seq: 5, at: ago(24 * 60_000), change: { kind: 'step.handed_off', session: 'step-review-1' } },
          { seq: 6, at: ago(23 * 60_000), change: { kind: 'decision', action: 'rework', target: 'build', why: '3 个阻断问题', evidence: ['review.md'] } },
          { seq: 7, at: ago(22 * 60_000), change: { kind: 'step.started', session: 'step-build-2', step: 'build', model: 'claude:claude-opus-5-5:high' } },
          { seq: 8, at: ago(12 * 60_000), change: { kind: 'step.handed_off', session: 'step-build-2' } },
          { seq: 9, at: ago(10 * 60_000), change: { kind: 'step.started', session: 'step-review', step: 'review', model: 'claude:claude-opus-5-5:high' } },
        ],
      },
    },
  };
}

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }] });

export function createButler(options, sessions) {
  const state = { ...butlerDefaults(), ...structuredClone(options ?? {}) };
  const usage = state.usage ?? {};
  sessions.set('step-review', { id:'step-review', kind:'step', harness:'pi', cwd:'/fixture/work',
    context:[assistant('正在写 syncFactory 的测试。')], older:[assistant('上一页的检查记录')], running:true,
    ...(usage['step-review'] ? { contextUsage: usage['step-review'], usageStats: { model: 'fixture' } } : {}) });
  sessions.set('step-review-1', { id:'step-review-1', kind:'step', harness:'pi', cwd:'/fixture/work',
    context:[assistant('上一轮审查提出了 3 个阻断问题。')], running:false });
  const messages = state.rows.flatMap(row => row.pending.map(item => ({ ...item, hub:row.cell, project:row.project,
    from:`butler:${row.cell}/${row.project}`, text:item.title, ref:{wi:item.slug, step:item.step}, read:false })));
  const factory = Object.fromEntries(['common', 'project', 'ticket'].map(part => [part, state.handbook[part].text]));
  const writes = [];
  for (const row of state.rows) {
    const now = Date.now();
    if (row.sessionId) {
      sessions.set(row.sessionId, { id: row.sessionId, kind: 'butler', harness: row.harness ?? 'pi', cwd: '/fixture/work',
        context: [user('开场：读手册，起盯事件脚本。'), ...(row.messages ?? []).map(assistant)], running: false, lastMessageAt: now, counted: 0,
        seenAt: now, archived: false, ...(usage[row.sessionId] ? { contextUsage: usage[row.sessionId], usageStats: { model: 'fixture' } } : {}) });
    }
    if (row.ticket?.sessionId) {
      sessions.set(row.ticket.sessionId, { id: row.ticket.sessionId, kind: 'butler', harness: row.ticket.harness ?? 'pi', cwd: row.ticket.cwd ?? '/fixture/work',
        context: [user('开场：读项目手册，接手这张票。'), assistant('票管家正在推进。')], running: false, lastMessageAt: now, counted: 0,
        seenAt: now, archived: false, ...(usage[row.ticket.sessionId] ? { contextUsage: usage[row.ticket.sessionId], usageStats: { model: 'fixture' } } : {}) });
    }
    for (const item of row.sessions ?? []) {
      if (sessions.has(item.sessionId)) continue;
      sessions.set(item.sessionId, { id: item.sessionId, kind: 'butler', harness: item.harness ?? 'pi', cwd: '/fixture/work',
        context: [user('开场：读手册，起盯事件脚本。'), assistant(`第 ${item.generation} 个会话的记录`)], running: false, lastMessageAt: now, counted: 0,
        seenAt: now, archived: true });
    }
  }
  const view = ({ messages, ...row }) => ({ cwd: '/fixture/work', ...row });
  const send = (response, value, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
    return true;
  };
  function route(response, method, pathname, searchParams, input) {
    if (pathname === '/api/polyforge/cards' && method === 'GET') {
      const analysisCards = (state.analyses ?? []).filter(row => row.status === 'needs_owner' && !row.version && row.bundle_name)
        .map(row => ({ key: `wi:${row.profile}:${row.id}`, wi: row.id, profile: row.profile, workspace: '/fixture/work', project: row.project,
          ...(row.slug ? { slug: row.slug } : {}), ...(row.goal ? { goal: row.goal } : {}), status: 'awaiting_analysis', group: 'waiting' }));
      const seen = new Set(state.cards.map(card => card.key));
      return send(response, { cards: [...state.cards, ...analysisCards.filter(card => !seen.has(card.key))], failures: [] });
    }
    if (pathname === '/api/polyforge/run' && method === 'GET') {
      return send(response, { run: { wi: searchParams.get('wi'), executor: '你', local: true,
        overrides: { publish: { by: '你', at: minutes(5) } } } });
    }
    if (pathname === '/api/inbox' && method === 'GET' && searchParams.get('for') === 'owner') {
      return send(response, messages.filter(item => !item.read));
    }
    if (pathname === '/api/inbox/ack' && method === 'POST') {
      const question = messages.find(m => m.id === input.id);
      if (!question) return send(response, {error:'unknown question'}, 404);
      question.read = true;
      const slug = question.ref?.wi;
      const card = slug && state.cards.find(item => item.slug === slug || item.wi === slug);
      if (card && card.group === 'waiting') { card.status = 'running'; card.group = 'running'; delete card.reason; }
      writes.push({action:'ack', ...input});
      return send(response, {ok:true});
    }
    if (pathname.startsWith('/api/polyforge/runs/') && method === 'GET') {
      const wi = decodeURIComponent(pathname.slice('/api/polyforge/runs/'.length));
      const found = state.runs?.[wi];
      if (found && found.hub === searchParams.get('hub') && found.project === searchParams.get('project')) {
        return send(response, { run: found.run, ledger: found.ledger });
      }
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
    if (pathname === '/api/polyforge/work-items' && method === 'GET' && searchParams.get('status') === 'needs_owner') {
      return send(response, { pairs: [], items: state.analyses.filter(row => row.status === 'needs_owner').map(({ content, ...row }) => row) });
    }
    const analysis = /^\/api\/polyforge\/work-items\/([^/]+)$/.exec(pathname)?.[1];
    const analyzed = analysis && state.analyses.find(row => row.id === decodeURIComponent(analysis));
    if (analyzed && method === 'GET') return send(response, { item: analyzed });
    if (pathname === '/api/polyforge/prep' && method === 'POST') {
      writes.push({ prep: input });
      const row = state.analyses.find(item => item.id === input?.wi);
      if (!row) return send(response, { ok: false, outcome: 'refused', stage: 'before_ready', error: '工单不在等你确认。' }, 409);
      row.status = 'ready';
      if (state.prepRefusal) return send(response, { ok: false, outcome: 'refused', stage: 'after_ready', error: state.prepRefusal }, 409);
      return send(response, { ok: true, action: input.action, state: 'claimed' });
    }
    if (!pathname.startsWith('/api/butler')) return false;
    if (state.refuse) return send(response, { error: state.refuse }, 503);
    if (pathname === '/api/butler' && method === 'GET') {
      const wanted = searchParams.get('wi');
      return send(response, { rows: state.rows.map(row => {
        if (!wanted) return view(row);
        return view({ ...row, ended: (row.ended ?? []).filter(item => item.wi === wanted),
          ...(row.ticket?.wi === wanted ? { ticket: row.ticket } : { ticket: undefined }) });
      }), handoverThreshold: state.handoverThreshold });
    }
    if (pathname === '/api/butler/settings' && method === 'PUT') {
      writes.push({ settings: input });
      state.handoverThreshold = input.handoverThreshold;
      return send(response, { handoverThreshold: state.handoverThreshold });
    }
    if (pathname === '/api/butler/handbook') {
      if (method === 'PUT') {
        writes.push({ handbook: input });
        if (input.part === 'memory' || input.part === 'ticketMemory') Object.assign(state.handbook[input.part], { text: input.text, updatedAt: new Date().toISOString() });
        else Object.assign(state.handbook[input.part], { text: input.text, modified: input.text !== factory[input.part] });
      }
      return send(response, state.handbook);
    }
    if (pathname === '/api/butler/handbook/restore' && method === 'POST') {
      Object.assign(state.handbook[input.part], { text: factory[input.part], modified: false });
      return send(response, state.handbook);
    }
    const [, cell, project, action] = /^\/api\/butler\/([^/]+)\/([^/]+)\/(restart)$/.exec(pathname) ?? [];
    const row = state.rows.find(item => item.cell === cell && item.project === project);
    if (!row || method !== 'POST') return send(response, { error: 'Not found.' }, 404);
    writes.push({ action, cell, project, ...input });
    if (action === 'restart' && input?.wi) {
      if (row.ticket?.wi === input.wi) Object.assign(row.ticket, { state: 'starting' });
      return send(response, { row: view({ ...row, ticket: row.ticket?.wi === input.wi ? row.ticket : undefined }) });
    }
    if (action === 'restart') Object.assign(row, { state: 'starting', generation: row.generation });
    return send(response, { row: view(row) });
  }
  return { route, writes: () => writes };
}
