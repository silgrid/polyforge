import { isRunID, runCard, RunsScope } from '@polyforge/contract';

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
    lines: { handoverThreshold: 600_000, auto: true, messages: 1800, megabytes: 300 },
    rows: [
      { cell: 'default', project: 'polyforge',
        ticket: { wi: 'wi_run473', cell: 'default', project: 'polyforge', state: 'running', generation: 1,
          sessionId: 'ticket-butler-473', harness: 'claude', model: 'claude-opus-5-5', cwd: '/fixture/work' },
        pending: [
          { id: 'q1', at: minutes(-8), slug: 'polyforge#475', step: 'build', title: '新动词叫 pf ops pull 还是并进 pf ops auto？',
            body: '步骤搁置并留言：方案里两种写法都提过。我的建议：用 pf ops pull。',
            options: [{ id: 'pull', label: 'pf ops pull', recommended: true }, { id: 'auto', label: '并进 pf ops auto' }] },
          { id: 'q2', at: minutes(5), slug: 'polyforge#478', title: 'pi:glm-5.3 连续 3 次「额度不足」', body: '引擎已换到下一个候选并在等待重试。',
            options: [] },
        ] },
      { cell: 'default', project: 'sandbox', pending: [] },
    ],
    cards: [
      { key: 'wi:default:wi_run473', wi: 'wi_run473', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
        slug: 'polyforge#473', workflow: 'develop', workflowVersion: '20261231.1', status: 'running', group: 'running', step: 'review', stepIndex: 2, stepCount: 5,
        model: 'claude:claude-opus-5-5:high',
        goal: '车道改到本地，保留独立工作树、验收记录与回退说明；下次恢复时能从同一个执行步骤继续，并保留原来的配置和测试证据。若发现新的阻断问题，仍要提供独立复现与验证。' },
      { key: 'wi:default:wi_run475', wi: 'wi_run475', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
        slug: 'polyforge#475', workflow: 'develop', workflowVersion: '20261231.1', status: 'awaiting_answer', group: 'waiting', step: 'build', stepIndex: 1, stepCount: 5,
        goal: '管家底层接口' },
      { key: 'wi:default:wi_run88', wi: 'wi_run88', profile: 'default', workspace: '/fixture/work', project: 'sandbox',
        slug: 'sandbox#88', workflow: 'develop', workflowVersion: '20261231.1', status: 'running', group: 'running', step: 'verification', stepIndex: 3, stepCount: 5,
        goal: '登录页修复' },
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
    analyses: [
      { id: 'wi_ana480', slug: 'polyforge#480', project: 'polyforge', profile: 'default', status: 'needs_owner', bundle_name: 'develop',
        goal: '删掉旧的任务页', source: 'human',
        brief: { what: '删掉旧的任务页', why: '任务页并入了「在跑的工作流」', after: '界面只剩一套入口' },
        content: '# 删掉旧的任务页\n\n## 分析\n\n- 改 3 个文件，只动页面。\n- 建议：任务页的分析卡片挪进「在跑的工作流」。\n\n## 验收\n\n- 页面里没有旧入口。',
        review: { verdict: 'pass', text: '结论：通过\n\n审查方式：子代理\n\n- 旧入口直接删，不留跳转。' } },
    ],
    handbook: { ticketMemory: { text: '# polyforge 票管家项目手册\n清理台账前先确认。', updatedAt: minutes(-90) },
      common: { text: '# 通用手册\n需要人裁决的事一律问人。', modified: false, factoryUpdated: false },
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

export function createButler(options, sessions, publish) {
  const state = { ...butlerDefaults(), ...structuredClone(options ?? {}) };
  const usage = state.usage ?? {};
  sessions.set('step-review', { id:'step-review', kind:'step', harness:'pi', cwd:'/fixture/work',
    context:[assistant('正在写 syncFactory 的测试。')], older:[assistant('上一页的检查记录')], running:true,
    ...(usage['step-review'] ? { contextUsage: usage['step-review'], usageStats: { model: 'fixture' } } : {}) });
  sessions.set('step-review-1', { id:'step-review-1', kind:'step', harness:'pi', cwd:'/fixture/work',
    context:[assistant('上一轮审查提出了 3 个阻断问题。')], running:false });
  const messages = state.rows.flatMap(row => row.pending.map(item => ({ ...item, hub:row.cell, project:row.project,
    from:`butler:${row.cell}/${row.project}`, text:item.title, ref:{wi:item.slug, step:item.step}, read:false })));
  const factory = Object.fromEntries(['common', 'ticket'].map(part => [part, state.handbook[part].text]));
  const writes = [], said = new Map(), runsTopic = `wi/${RunsScope.hub}/${RunsScope.project}`;
  function seat(row, context = [user('开场：读项目手册，接手这张票。'), assistant('票管家正在推进。')]) {
    const now = Date.now();
    if (row.ticket?.sessionId && !sessions.has(row.ticket.sessionId)) {
      sessions.set(row.ticket.sessionId, { id: row.ticket.sessionId, kind: 'butler', harness: row.ticket.harness ?? 'pi', cwd: row.ticket.cwd ?? '/fixture/work',
        context, running: false, lastMessageAt: now, counted: 0,
        seenAt: now, archived: false, public: row.ticket.public, ...(usage[row.ticket.sessionId] ? { contextUsage: usage[row.ticket.sessionId], usageStats: { model: 'fixture' } } : {}) });
    }
  }
  for (const row of state.rows) seat(row);
  const view = row => ({ cwd: '/fixture/work', ...row });
  function moved(wi) {
    publish(`run/${isRunID(wi) ? RunsScope.hub : 'default'}/${wi}`, 'run.changed');
    publish(isRunID(wi) ? runsTopic : `wi/default/${state.runs[wi]?.project}`, 'run.changed');
  }
  const note = (found, change) => found.ledger.push({ seq: found.ledger.length + 1, at: new Date().toISOString(), change });
  function goOn(ref) {
    const card = state.cards.find(item => item.slug === ref || item.wi === ref);
    if (card?.group === 'waiting' || card?.status === 'paused') { card.status = 'running'; card.group = 'running'; delete card.reason; delete card.retry; }
    const found = state.runs?.[card?.wi ?? ref];
    if (found?.run.awaiting !== 'owner') return;
    Object.assign(found.run, { status: 'active', awaiting: 'butler', held: undefined });
    if (found.about) Object.assign(found.about, { state: 'running', question: undefined });
    note(found, { kind: 'run.resumed' });
  }
  const refused = (error, reason) => ({ refused: { accepted: false, error, ...(reason && { reason }) } });
  function say(session, input, requestId) {
    if (said.has(requestId)) return { ...said.get(requestId), again: true };
    const wi = state.rows.find(row => row.ticket?.sessionId === session)?.ticket.wi, found = state.runs?.[wi];
    const stood = found?.run.status === 'needs_owner' ? found.ledger.at(-1).seq : undefined;
    if (input.asked !== undefined && input.asked !== stood) return refused(stood === undefined ? '已经答过了，这句没有发出' : '问题已经换了，这句没有发出', 'answered');
    if (found?.run.awaiting !== 'owner') return;
    if (input.queued) return refused('它已经停下来了，这句是之前写的，没有当成答复', 'asked-since');
    if (input.images?.length) return refused('答复只能写字');
    const taken = found.run.held ? 'continue' : 'answer', question = messages.filter(item => !item.read && item.ref.wi === wi).at(-1);
    if (question) { question.read = true; publish('mailbox/owner', 'mailbox.read'); }
    goOn(wi);
    writes.push({ action: 'say', wi, text: input.message, taken });
    said.set(requestId, { taken });
    moved(wi);
    return { taken };
  }
  function open({ wi, workflow = 'note', title = '周报', text, state: now = 'running', at = new Date().toISOString(), header, settings = {}, changes = [], members, pipelines, session = `agent-${wi}`, reason, more = {}, context }) {
    const lane = { project: 'none', header, lane_version: more.workflowVersion ?? '20261231.1' };
    const startedStep = changes.findLast(change => change.kind === 'step.started')?.step;
    const step = more.step ?? startedStep;
    const stepCount = header?.steps?.length;
    const atIndex = step && header?.steps ? header.steps.findIndex(item => item.id === step) : -1;
    const asked = changes.findLast(change => change.kind === 'decision' && change.action === 'park');
    const about = {
      id: wi, workflow, workflowVersion: lane.lane_version, title, state: now,
      ...(step && { step }), ...(atIndex >= 0 && { stepIndex: atIndex + 1 }), ...(stepCount !== undefined && { stepCount }),
      round: 0, at, dir: '/fixture/runs', workspace: '/fixture/work',
      ...(text && { text }), ...(asked?.why && { why: asked.why }), ...(asked?.question && { question: asked.question }), ...more,
    };
    const ended = now === 'done' || now === 'failed', held = now === 'stopped';
    (state.runs ??= {})[wi] = { hub: RunsScope.hub, project: RunsScope.project, about, members: { agents: {}, butler: '', woken: {}, ...members },
      ...(pipelines !== undefined ? { pipelines } : {}),
      run: { wi, step: '', round: 0, lane, settings, status: ended ? now === 'done' ? 'done' : 'fail' : held || now === 'waiting' ? 'needs_owner' : 'active',
        awaiting: ended ? null : held || now === 'waiting' ? 'owner' : 'butler', ...(held && { held }) },
      ledger: [{ kind: 'run.opened', lane, settings }, ...changes, ...(held ? [{ kind: 'decision', action: 'park', why: '停住', held }] : [])]
        .map((change, index) => ({ seq: index + 1, at: new Date(Date.parse(at) + index * 1_000).toISOString(), change })) };
    const row = { cell: RunsScope.hub, project: RunsScope.project, pending: [], ticket: { wi, state: session ? 'running' : reason ? 'stopped' : 'starting', generation: 1,
      ...(session && { sessionId: session }), harness: 'claude', cwd: '/fixture/work', ...(reason && { reason }) } };
    state.rows.push(row);
    seat(row, context ?? [user(`要做的：${text ?? title}`), assistant('智能体在推进。')]);
    return about;
  }
  for (const run of state.open ?? []) open(run);
  function change({ wi, about, members, pipelines, ticket, decide, inbox, resume, silent }) {
    const found = state.runs[wi], row = state.rows.find(item => item.ticket?.wi === wi);
    if (inbox) messages.push({ ...inbox, hub: 'default', project: found.project, from: 'butler', text: inbox.title, ref: { wi }, read: false }), publish('mailbox/owner', 'mailbox.received');
    if (about) Object.assign(found.about, about);
    if (about?.state === 'done') Object.assign(found.run, { status: 'done', awaiting: null });
    if (members) Object.assign(found.members, members);
    if (pipelines !== undefined) found.pipelines = pipelines;
    if (ticket) { Object.assign(row.ticket, ticket); seat(row); }
    if (resume) goOn(wi);
    if (decide) {
      const last = found.ledger.at(-1).change;
      if (last.kind === 'step.started') note(found, { kind: 'step.ended', session: last.session, cause: 'stopped' });
      note(found, { kind: 'decision', action: 'park', ...decide });
      Object.assign(found.run, { status: 'needs_owner', awaiting: 'owner', ...(decide.held && { held: true }) });
      const waits = !decide.held || found.about?.state === 'waiting';
      if (found.about) found.about.state = waits ? 'waiting' : 'stopped';
      const card = state.cards.find(item => item.wi === wi);
      if (card && (!decide.held || card.status !== 'awaiting_answer')) Object.assign(card, decide.held ? { status: 'paused' } : { status: 'awaiting_answer', group: 'waiting' });
    }
    if (!silent) moved(wi);
  }
  const seated = card => ({ ...card, session: state.rows.find(({ ticket }) => ticket && ticket.wi === card.wi)?.ticket.sessionId });
  const runCards = () => Object.values(state.runs ?? {}).flatMap(({ about }) => about ? runCard(about) ?? [] : []);
  const analysisCard = row => ({ key: `wi:${row.profile}:${row.id}`, wi: row.id, profile: row.profile, workspace: '/fixture/work', project: row.project,
    slug: row.slug, goal: row.goal, status: row.status === 'ready' ? 'ready' : 'awaiting_analysis', group: 'queue',
    ...(row.status === 'ready' ? {} : { brief: row.brief, verdict: row.review?.verdict }) });
  const send = (response, value, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
    return true;
  };
  function route(response, method, pathname, searchParams, input) {
    if (pathname === '/api/polyforge/cards' && method === 'GET') {
      const seen = new Set(state.cards.map(card => card.key));
      return send(response, { cards: [...[...runCards(), ...state.cards].map(seated), ...(state.analyses ?? []).filter(row => !row.version).map(analysisCard)
        .filter(card => !seen.has(card.key))], failures: [] });
    }
    if (pathname === '/api/inbox' && method === 'GET' && searchParams.get('for') === 'owner') {
      return send(response, messages.filter(item => !item.read));
    }
    if (pathname === '/api/inbox/ack' && method === 'POST') {
      const question = messages.find(m => m.id === input.id);
      const waiting = !question && input.reply !== undefined && state.runs?.[input.id]?.run;
      if (waiting && waiting.awaiting !== 'owner') return send(response, { error: '这张票没在等你，没有发出' }, 409);
      if (!question && !waiting) return send(response, {error:'unknown question'}, 404);
      if (question) question.read = true;
      goOn(question ? question.ref.wi : input.id);
      writes.push({action:'ack', ...input});
      return send(response, {ok:true});
    }
    if (pathname.startsWith('/api/polyforge/runs/') && method === 'GET') {
      const wi = decodeURIComponent(pathname.slice('/api/polyforge/runs/'.length));
      const found = state.runs?.[wi];
      if (found && found.hub === searchParams.get('hub') && found.project === searchParams.get('project')) {
        return send(response, {
          run: found.run,
          ledger: found.ledger,
          members: found.members ?? { agents: {}, butler: '' },
          about: found.about,
          ...(found.pipelines !== undefined ? { pipelines: found.pipelines } : {}),
        });
      }
      return send(response, { error: `Run not open: ${wi}` }, 404);
    }
    if (pathname === '/api/polyforge/workflow-runs') {
      if (method === 'GET') return send(response, { runs: Object.values(state.runs ?? {}).flatMap(({ about }) => about?.workflow === searchParams.get('workflow') ? [about] : []) });
      writes.push({ start: input });
      const about = open({ wi: `run_${20 + writes.length}`, workflow: input.name, title: input.text || input.name, text: input.text, header: state.header,
        ...state.starting, context: [user(`要做的：${input.text}\n${Object.entries(input.params).map(pair => pair.join('：')).join('\n')}`)] });
      publish(runsTopic, 'run.changed');
      return send(response, about);
    }
    const [, id, act] = /^\/api\/polyforge\/workflow-runs\/([^/]+)\/(stop|continue)$/.exec(pathname) ?? [];
    if (id) {
      if (act === 'continue' && state.runs[id].about.state === 'waiting') return send(response, { error: `${id} 在等答复` }, 409);
      writes.push({ action: act, wi: id });
      if (act === 'stop') change({ wi: id, decide: { why: '停住', held: true } });
      else { goOn(id); moved(id); }
      return send(response, state.runs[id].about);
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
      let card = state.cards.find(item => item.wi === input?.wi && item.group === 'queue');
      if (!row && !card) return send(response, { ok: false, outcome: 'refused', stage: 'before_ready', error: '工单不在等你确认。' }, 409);
      if (input.action === 'close') {
        state.cards = state.cards.filter(item => item !== card);
        publish(`wi/${input.profile}/${card.project}`, 'wi.closed');
        return send(response, { ok: true, action: 'close' });
      }
      if (row) row.status = 'ready';
      if (state.prepRefusal) return send(response, { ok: false, outcome: 'refused', stage: 'after_ready', error: state.prepRefusal }, 409);
      if (!card) state.cards.push(card = analysisCard(row));
      Object.assign(card, { status: 'queued', waiting: 'taking', retry: undefined, reason: undefined, brief: undefined, verdict: undefined });
      return send(response, { ok: true, action: input.action, state: 'claimed' });
    }
    if (!pathname.startsWith('/api/butler')) return false;
    if (state.refuse) return send(response, { error: state.refuse }, 503);
    if (pathname === '/api/butler' && method === 'GET') {
      const wanted = searchParams.get('wi');
      return send(response, { rows: state.rows.filter(row => row.cell !== RunsScope.hub || row.ticket.wi === wanted).map(row => {
        if (!wanted) return view(row);
        return view({ ...row, ended: (row.ended ?? []).filter(item => item.wi === wanted),
          ...(row.ticket?.wi === wanted ? { ticket: { ...row.ticket, public: sessions.get(row.ticket.sessionId)?.public === true } } : { ticket: undefined }) });
      }), ...state.lines });
    }
    if (pathname === '/api/butler/settings' && method === 'PUT') {
      writes.push({ settings: input });
      Object.assign(state.lines, input);
      return send(response, state.lines);
    }
    if (pathname === '/api/butler/handbook') {
      if (method === 'PUT') {
        writes.push({ handbook: input });
        if (input.part === 'ticketMemory') Object.assign(state.handbook[input.part], { text: input.text, updatedAt: new Date().toISOString() });
        else Object.assign(state.handbook[input.part], { text: input.text, modified: input.text !== factory[input.part] });
      }
      return send(response, state.handbook);
    }
    if (pathname === '/api/butler/handbook/restore' && method === 'POST') {
      Object.assign(state.handbook[input.part], { text: factory[input.part], modified: false });
      return send(response, state.handbook);
    }
    const [, cell, project, action] = /^\/api\/butler\/([^/]+)\/([^/]+)\/(restart)$/.exec(pathname) ?? [];
    const row = state.rows.find(item => item.cell === decodeURIComponent(cell ?? '') && item.project === project && (item.cell !== RunsScope.hub || item.ticket.wi === input?.wi));
    if (!row || method !== 'POST') return send(response, { error: 'Not found.' }, 404);
    writes.push({ action, cell, project, ...input });
    const ticket = row.ticket?.wi === input?.wi ? row.ticket : undefined;
    if (!ticket) return send(response, { error: '这张票在本机没有票管家。' }, 404);
    Object.assign(ticket, { state: 'starting', reason: undefined });
    goOn(input.wi);
    return send(response, { row: view(row) });
  }
  return { route, say, change, writes: () => writes };
}
