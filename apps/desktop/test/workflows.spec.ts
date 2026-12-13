// carries: apps/desktop/src/renderer/WorkflowsView.tsx, apps/desktop/src/renderer/workflow-analysis.tsx, apps/desktop/src/renderer/lane-analysis-client.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/workflow-client.ts, apps/desktop/src/renderer/workflow-dag.tsx, apps/desktop/src/renderer/workflow-detail.tsx, apps/desktop/src/renderer/workflow-editor.tsx, apps/desktop/src/renderer/workflow-parts.tsx, apps/desktop/src/renderer/workflow-save.tsx, apps/desktop/src/renderer/workflow-model.ts, apps/desktop/src/renderer/workflow-view.css, apps/desktop/src/renderer/workflow-patch.tsx, packages/ui/src/session/SessionTools.tsx
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { join } from 'node:path';
import { viteHarness } from './vite-harness.ts';

// The host's 工作流 routes as station/src/workflows.ts answers them (lanes/D26-dist/WFS/interface.md), the lane
// documents as `pf workflows show / simulate` print them (lanes/D26-dist/WFG/interface.md), held in memory per test.
const home = '/workspace/polyforge';
type Json = Record<string, unknown>;
type StepIn = { id: string } & Json;

function step(input: StepIn, index: number) {
  return {
    index, gate: false, on_fail: '', waivable: false, skippable: false, rewind_only: false, human_mergeable: false,
    model_candidates: [], budget: { wall_minutes: 0, tool_minutes: 0 }, resources: { admission: '', locks: [] },
    hub: { verbs: [], attrs: [], allowed: [] }, wrap_attrs: [], fast_check_proof: null, facts_proof: null, params: {}, vars: {},
    definition: { file: `/release/workflows/_shared/steps/${input.id}.md`, from: 'shared' }, skill: null,
    host_effective: { models: [], from: '' }, effective: {}, skip: {}, by: {}, param_values: {}, ...input,
  };
}

function show(name: string, source: 'builtin' | 'workspace', steps: StepIn[], extra: Json = {}) {
  return {
    contract: 1, workflows_dir: '/release/workflows', workspace: home, projects: ['polyforge'], reason: '', name, dir: `/x/${name}`, source,
    shared: '/release/workflows/_shared', ok: true, errors: [], description: '', acceptance: 'required', exclusive: false, max_rewinds: 0,
    uncounted_rewinds: null, landing_lock: null, epic: false, children_branch: '', resume_reset: '',
    defaults: { model_candidates: [], effective: {} }, steps: steps.map(step), files: [], ...extra,
  };
}

// A model connection added in 设置 › Harness: its models sit under this internal key, which no page shows.
const managedKey = 'polyforge-4d6e27dc-0b1c-4a7e-9a55-2f1d0c9e8b7a';
const hostChain = [`pi:${managedKey}/glm-5.3:high`, 'pi:gw/sol', 'claude:claude-opus-5-5'];
const developSteps: StepIn[] = [
  { id: 'build', budget: { wall_minutes: 60, tool_minutes: 0 }, host_effective: { models: hostChain, from: 'step_tiers.default' },
    skill: { name: 'build', description: '构建', file: '/release/workflows/_shared/skills/build.md', from: 'shared', commands: [] } },
  { id: 'review', gate: true, on_fail: 'build', host_effective: { models: ['pi:example-gateway/model-a'], from: 'bundle' } },
  { id: 'sync' },
  { id: 'verification', gate: true, on_fail: 'sync' },
  { id: 'publish' },
  { id: 'merge', human_mergeable: true, resources: { admission: '', locks: ['merge'] } },
];
const lanes: Record<string, ReturnType<typeof show>> = {
  // The owner's own installed lane (saved from a draft on this host).
  'team-review': show('team-review', 'builtin', [{ id: 'review', definition: { file: '/data/workflows/team-review/steps/review.md', from: 'lane' } }],
    { description: '团队评审流程' }),
  develop: show('develop', 'builtin', developSteps, { description: '普通开发：构建、审查、同步、验证、发布、合并', max_rewinds: 3,
    landing_lock: { enter: 'sync', exit: 'merge' } }),
  epic: show('epic', 'builtin', [{ id: 'plan' }, { id: 'children' }], { epic: true }),
  integrate: show('integrate', 'builtin', [{ id: 'collect' }, { id: 'repair', rewind_only: true }, { id: 'review', rewind_only: true },
    { id: 'full-gate', gate: true, on_fail: 'repair' }, { id: 'close' }], { description: '集成', max_rewinds: 2 }),
  micro: show('micro', 'builtin', [{ id: 'fix' }, { id: 'evidence', gate: true, on_fail: 'fix' }], { description: '微改' }),
  release: show('release', 'builtin', [{ id: 'cut' }, { id: 'ship' }], { description: '发布' }),
  notes: show('notes', 'workspace', [{ id: 'draft', budget: { wall_minutes: 20, tool_minutes: 0 }, definition: { file: '/x/notes/steps/draft.md', from: 'lane' } },
    { id: 'check', gate: true, on_fail: 'draft', budget: { wall_minutes: 10, tool_minutes: 0 }, definition: { file: '/x/notes/steps/check.md', from: 'lane' } }],
  { description: '起草并核对一篇笔记', max_rewinds: 2 }),
  // A lane pf cannot load: show answers its errors and no steps (WFG handoff).
  broken: show('broken', 'workspace', [], { ok: false, description: '缺定义',
    errors: [{ code: 'WFC-190', file: '/workspace/polyforge/.polyforge/workflows/broken/workflow.yaml', line: 3, path: 'steps[0](lint)', message: 'step lint has no definition' }] }),
};

const row = (name: string, source: string, extra: Json = {}) => ({ name, source, description: String(lanes[name]?.description ?? ''),
  steps: lanes[name]?.steps.length ?? 2, stepIds: lanes[name]?.steps.map(step => step.id) ?? [], ok: true, errors: 0, shadowed: false,
  drafts: [] as string[], ...extra });

// A copy of develop, rev by rev: the import misses the budgets pf's authoring check requires (WFL-191), the AI's first
// patch adds them, the second adds a gated docs-check step with a script and an AIHub verb.
const yaml = (steps: string) => `name: docs-flow\ndescription: 文档流程\nmax_rewinds: 3\nsteps:\n${steps}`;
const importYaml = yaml('  - id: build\n  - id: review\n    gate: true\n    on_fail: {target: build}\n');
const budgetYaml = yaml('  - id: build\n    budget: {wall_minutes: 60}\n  - id: review\n    gate: true\n    on_fail: {target: build}\n    budget: {wall_minutes: 30}\n');
const docsYaml = budgetYaml.replace('steps:\n', 'steps:\n') + '  - id: docs-check\n    gate: true\n    on_fail: {target: build}\n    skill: lint\n    hub: {verbs: [remember]}\n    budget: {wall_minutes: 15}\n';
const lintPy = 'import sys\n\n# Fails when a page has no title.\nfor path in sys.argv[1:]:\n    if not open(path).readline().startswith("# "):\n        sys.exit(f"{path}: no title")\n';
const warning141 = { code: 'WFL-141', file: 'workflow.yaml', line: 6, path: 'steps[1](review)', message: '回退区间重叠', severity: 'warning', rule: 'S4' };
const budgetError = (id: string, line: number) => ({ code: 'WFL-191', file: 'workflow.yaml', line, path: `steps(${id}).budget`,
  message: `步骤 ${id} 没有 budget.wall_minutes`, severity: 'error', rule: 'S10' });
const docsReview = [
  { kind: 'script', path: 'scripts/lint.py', sha256: 'aa11', size: lintPy.length, referenced_by: [{ step: 'docs-check', via: 'skill.commands' }] },
  { kind: 'key', key: 'hub.verbs', step: 'docs-check', file: 'workflow.yaml', line: 14, path: 'steps[2](docs-check).hub.verbs', value: 'remember' },
];
const flowSteps = (docs: boolean): StepIn[] => [
  { id: 'build', budget: { wall_minutes: 60, tool_minutes: 0 } }, { id: 'review', gate: true, on_fail: 'build', budget: { wall_minutes: 30, tool_minutes: 0 } },
  ...docs ? [{ id: 'docs-check', gate: true, on_fail: 'build', hub: { verbs: ['remember'], attrs: [], allowed: ['remember'] },
    skill: { name: 'lint', description: '', file: '/d/skills/lint.md', from: 'lane', commands: ['lint.py'] } }] : [],
];
type Rev = { rev: number; author: string; note: string; files: Record<string, string>; findings: Json[]; review: Json[]; show: Json | null; simulate: Json | null };
const revOk = (rev: Rev) => !rev.findings.some(item => item.severity === 'error');

const simulation = (name: string) => ({ ok: false, contract: 1, lane: name, dir: '/d', source: 'workspace', scenarios: [
  { name: 'auto:all-green', file: '', auto: 'all-green', ok: true, error: '', final: 'completed', steps: ['build', 'review', 'docs-check'], rewinds: 0,
    expect: null, mismatches: [], timeline: [
      { seq: 1, kind: 'step_start', step: 'build', round: 1, resume: false }, { seq: 2, kind: 'handoff', step: 'build', status: 'done' },
      { seq: 3, kind: 'step_start', step: 'review', round: 1, resume: false }, { seq: 4, kind: 'handoff', step: 'review', status: 'done' },
      { seq: 5, kind: 'step_start', step: 'docs-check', round: 1, resume: false }, { seq: 6, kind: 'handoff', step: 'docs-check', status: 'done' },
      { seq: 7, kind: 'wrap', step: '', status: 'completed' }] },
  { name: 'auto:gate-fail:review', file: '', auto: 'gate-fail', ok: true, error: '', final: 'completed', steps: ['build', 'review', 'build', 'review', 'docs-check'],
    rewinds: 1, expect: null, mismatches: [], timeline: [
      { seq: 1, kind: 'step_start', step: 'build', round: 1, resume: false }, { seq: 2, kind: 'handoff', step: 'build', status: 'done' },
      { seq: 3, kind: 'step_start', step: 'review', round: 1, resume: false }, { seq: 4, kind: 'handoff', step: 'review', status: 'fail', summary: 'tests red' },
      { seq: 5, kind: 'rewind', step: 'review', target: 'build', count: 1, max: 3, class: 'charged' },
      { seq: 6, kind: 'step_start', step: 'build', round: 2, resume: true }, { seq: 7, kind: 'handoff', step: 'build', status: 'done' },
      { seq: 8, kind: 'step_start', step: 'review', round: 2, resume: false }, { seq: 9, kind: 'handoff', step: 'review', status: 'done' },
      { seq: 10, kind: 'step_start', step: 'docs-check', round: 1, resume: false }, { seq: 11, kind: 'handoff', step: 'docs-check', status: 'done' },
      { seq: 12, kind: 'wrap', step: '', status: 'completed' }] },
  // review is a person's step (by: human): its hand-off parks the work item for that person.
  { name: 'happy', file: '/d/tests/happy.yaml', auto: '', ok: false, error: '', final: 'blocked', steps: ['build', 'review'], rewinds: 0,
    expect: { final: 'completed' }, mismatches: ['final: want completed, got blocked'], timeline: [
      { seq: 1, kind: 'step_start', step: 'build', round: 1, resume: false }, { seq: 2, kind: 'handoff', step: 'build', status: 'done' },
      { seq: 3, kind: 'step_start', step: 'review', round: 1, resume: false },
      { seq: 4, kind: 'handoff', step: 'review', status: 'blocked', park: 'human-gate' },
      { seq: 5, kind: 'stop', step: 'review', status: 'blocked', reason: "this step's work is done by a person (by: human)" }] },
  // A run the engine ends blocked: the AIHub parks the work item, so the page says 搁置.
  { name: 'stuck', file: '/d/tests/stuck.yaml', auto: '', ok: true, error: '', final: 'blocked', steps: ['build'], rewinds: 0,
    expect: { final: 'blocked' }, mismatches: [], timeline: [
      { seq: 1, kind: 'step_start', step: 'build', round: 1, resume: false }, { seq: 2, kind: 'handoff', step: 'build', status: 'blocked' },
      { seq: 3, kind: 'wrap', step: '', status: 'blocked' }] },
] });

type Options = {
  /** The lane analyses the host answers: each start (POST) answers the next of `starts`, a read of it answers `then` (or itself). */
  analyses?: { starts: Json[]; then?: Json; existing?: Json[] };
  /** The workspace whose projects lanes are analyzed in (default the fixture's polyforge). */
  hubWorkspace?: string;
  /** The first save answers stale-preview (a script changed after the preview was read). */
  staleOnce?: boolean;
  /** The next AI turn is refused (an epic key, WFL-190). */
  rejectAi?: boolean;
  /** The first draft delete answers session-busy. */
  busyOnce?: boolean;
  /** A draft of develop exists already (id d000000000000001), in this workspace (default the fixture's polyforge). */
  existingDraft?: boolean;
  draftWorkspace?: string;
  /** The projects the workspace maps on the AIHub `public` (default the fixture's polyforge). */
  projects?: string[];
  /** The host's Harness catalogs (GET /api/settings), which name the chain's models; none: the read fails. */
  catalogs?: Json;
  /**
   * Only the workflow routes are faked: the rest goes to the fixture server (the whole App's page), the draft's
   * workflow-author session included — the fixture host makes it and, as the real host, leaves it out of its session list.
   */
  onlyWorkflows?: boolean;
  /** The next request of each kind waits for its gate before the host answers (once); one the page aborted meanwhile gets no answer. */
  hold?: Partial<Record<Held, Promise<void>>>;
  /**
   * Steps declare access (workflow contract, "access keys"): notes' check step and the existing draft's build step as pf
   * shows them, and a hand-written workflow.yaml declaring `access:` shows its work step with the access the spec writes.
   */
  access?: boolean;
  /** Installed lanes' states besides the defaults (each factory lane `factory`, team-review the owner's `user`). */
  states?: Record<string, string>;
  /** The host runs a development checkout's lanes: nothing is saved, restored or removed from the page. */
  devCheckout?: boolean;
  /** No installed lane and no local lane yet. */
  noLanes?: boolean;
};
type Held = 'create' | 'savePreview' | 'save' | 'discard';

const factoryLanes = ['develop', 'epic', 'integrate', 'micro', 'release'];
const teamV1 = { 'workflow.yaml': 'name: team-review\nsteps:\n  - id: review\n', 'README.md': '# team-review\n\n团队评审。\n', 'steps/review.md': '# review\n' };

async function fakeHost(page: Page, options: Options = {}) {
  const requests: string[] = [];
  const bodies: { path: string; method: string; body: Json }[] = [];
  const local: Record<string, ReturnType<typeof row>[]> = { [home]: [row('broken', 'workspace', { ok: false, errors: 2, description: '缺定义' }),
    row('notes', 'workspace'), row('release', 'workspace', { shadowed: true, description: '与已安装的同名' })], '/workspace/web': [] };
  type DraftState = { id: string; lane: string; workspace: string; editing: boolean; base: Json; revs: Rev[];
    rejected: Json | null; sessionId: string | null; turns: number; saved: { rev: number } | null };
  const notesV2 = { 'workflow.yaml': 'name: notes\nsteps:\n  - id: draft\n  - id: check\n', 'README.md': '# notes\n\n起草并核对。\n',
    'steps/draft.md': '# draft\n', 'steps/check.md': '# check\n' };
  // This host's installed lanes: the factory ones and the owner's team-review, each with its origin, state and files.
  const installed = new Map<string, { origin: 'factory' | 'user'; state: string; files: Record<string, string> }>(options.noLanes ? [] : [
    ...factoryLanes.map(name => [name, { origin: 'factory' as const, state: options.states?.[name] ?? 'factory',
      files: { 'workflow.yaml': `name: ${name}\n`, 'README.md': `# ${name}\n` } }] as const),
    ['team-review', { origin: 'user' as const, state: options.states?.['team-review'] ?? 'user', files: teamV1 }]]);
  const factoryFiles = (name: string) => ({ 'workflow.yaml': `name: ${name}\n`, 'README.md': `# ${name}\n` });
  const analyses: Json[] = [...options.analyses?.existing ?? []];
  const drafts = new Map<string, DraftState>();
  let nextDraft = 1;
  let staleOnce = options.staleOnce ?? false;
  let busyOnce = options.busyOnce ?? false;
  let rejectAi = options.rejectAi ?? false;
  const newDraft = (lane: string, workspace: string, from: Json): DraftState => {
    const id = `d${String(nextDraft++).padStart(15, '0')}`;
    const blank = from.source === 'blank';
    const editing = from.source === 'builtin' && from.lane === lane;
    const own = editing && installed.get(lane)?.origin === 'user';
    const copied = from.source === 'workspace';
    const files: Record<string, string> = blank ? { 'workflow.yaml': `name: ${lane}\nsteps:\n  - id: work\n    budget: {wall_minutes: 30}\n`, 'steps/work.md': '# work\n', 'README.md': `# ${lane}\n` }
      : own ? installed.get(lane)!.files : copied ? notesV2 : { 'workflow.yaml': importYaml, 'README.md': '# docs-flow\n\n复制自 develop。\n' };
    const ids = (text: string) => (text.match(/id: [a-z-]+/g) ?? []).map(item => ({ id: item.slice(4) }));
    const state: DraftState = { id, lane, workspace, editing, base: from, rejected: null, sessionId: null, turns: 0, saved: null, revs: [{
      rev: 1, author: 'import', note: '', files, review: [], simulate: null,
      findings: blank || copied || own ? [] : [budgetError('build', 5), budgetError('review', 6)],
      show: blank ? show(lane, 'workspace', [{ id: 'work', budget: { wall_minutes: 30, tool_minutes: 0 } }])
        : own ? show(lane, 'workspace', ids(files['workflow.yaml'])) : copied ? lanes.notes
          : show(lane, 'workspace', flowSteps(false).map(item => ({ ...item, budget: { wall_minutes: 0, tool_minutes: 0 } }))),
    }] };
    drafts.set(id, state);
    return state;
  };
  if (options.existingDraft) newDraft('docs-flow', options.draftWorkspace ?? home, { source: 'builtin', lane: 'develop' });
  /** A shown lane with one step's access set (a copy: the module's lanes stay as they are). */
  const withAccess = (lane: Json, id: string, access: Json) => ({ ...lane, steps: (lane.steps as Json[]).map(item => item.id === id ? { ...item, access } : item) });
  if (options.access) {
    for (const draft of drafts.values()) draft.revs[0].show = withAccess(draft.revs[0].show!, 'build', { network: 'open' });
  }
  const head = (draft: DraftState) => draft.revs.at(-1)!;
  const view = (draft: DraftState, rev = head(draft)) => ({
    draft: { id: draft.id, lane: draft.lane, workspace: draft.workspace, createdAt: 1, updatedAt: 2, head: head(draft).rev, editing: draft.editing,
      base: draft.base },
    rev: { rev: rev.rev, author: rev.author, note: rev.note, at: Date.UTC(2026, 11, 3, 10, rev.rev), contentHash: `hash-${rev.rev}`, ok: revOk(rev),
      errors: rev.findings.filter(item => item.severity === 'error').length, warnings: rev.findings.filter(item => item.severity === 'warning').length,
      files: Object.entries(rev.files).map(([path, text]) => ({ path, kind: 'workflow', size: text.length, sha256: 'x', text })),
      findings: rev.findings, review: rev.review, simulate: rev.simulate, simulatedAt: rev.simulate ? 3 : null, show: rev.show },
    revs: draft.revs.map(item => ({ rev: item.rev, author: item.author, note: item.note, at: Date.UTC(2026, 11, 3, 10, item.rev), contentHash: `hash-${item.rev}`,
      ok: revOk(item), errors: item.findings.filter(finding => finding.severity === 'error').length, warnings: 0 })),
    rejected: draft.rejected, saved: draft.saved, sessionId: draft.sessionId,
  });
  const diff = (before: Record<string, string>, after: Record<string, string>) => [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    .flatMap(path => {
      const a = before[path];
      const b = after[path];
      if (a === b) return [];
      const old = a === undefined ? [] : a.replace(/\n$/, '').split('\n');
      const now = b === undefined ? [] : b.replace(/\n$/, '').split('\n');
      const patch = [`@@ -1,${old.length} +1,${now.length} @@`, ...old.filter(line => !now.includes(line)).map(line => `-${line}`),
        ...now.map(line => old.includes(line) ? ` ${line}` : `+${line}`)].join('\n') + '\n';
      return [{ path, status: a === undefined ? 'added' : b === undefined ? 'removed' : 'modified', patch,
        added: now.filter(line => !old.includes(line)).length, removed: old.filter(line => !now.includes(line)).length }];
    });
  /** The save review of a draft's head: the installed lane it replaces (or a new one) and the diff against it. */
  const preview = (draft: DraftState, reviewHash = `review-${head(draft).rev}`) => {
    const rev = head(draft);
    const target = installed.get(draft.lane);
    const blockers = revOk(rev) ? [] : [`rev ${rev.rev} 没有通过校验`];
    return { draftId: draft.id, lane: draft.lane, workspace: draft.workspace, rev: rev.rev, exists: Boolean(target), origin: target?.origin ?? 'user',
      state: target?.state ?? null, contentHash: `sha256:hash-${rev.rev}`, reviewHash, ok: blockers.length === 0, blockers,
      findings: rev.findings, review: rev.review.map(item => item.kind === 'script' ? { ...item, text: rev.files[item.path as string] } : item),
      diff: diff(target?.files ?? {}, rev.files) };
  };
  const notInstalled = () => ({ error: '这台主机直接运行开发检出里的车道，没有「已安装」车道目录，不能在页面保存或恢复。', code: 'not-installed', ok: false, outcome: 'refused' });

  await page.route(/\/(api|__fixture)\//, async route => {
    const request = route.request();
    const { pathname, search, searchParams } = new URL(request.url());
    const method = request.method();
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    /** Waits for the test's gate of `kind`, once; true when the page aborted the request meanwhile. */
    const held = async (kind: Held) => {
      const gate = options.hold?.[kind];
      if (!gate) return false;
      delete options.hold![kind];
      await gate;
      return route.request().failure() !== null;
    };
    if (options.onlyWorkflows && !/^\/api\/(workflows|workflow-drafts|workflow-analyses)(\/|$)/.test(pathname)) {
      if (pathname !== '/api/sessions' || method !== 'POST') return route.fallback();
      const body = request.postDataJSON() as Json;
      bodies.push({ path: pathname, method, body });
      const response = await route.fetch();
      const answer = await response.json() as Json;
      const target = drafts.get(String(body.draftId));
      if (target && typeof answer.sessionId === 'string') target.sessionId = answer.sessionId;
      return route.fulfill({ response, json: answer });
    }
    if (pathname === '/api/client-state') return send({ state: {} });
    requests.push(`${method} ${pathname}${search}`);
    const body = method === 'GET' || method === 'DELETE' ? {} : (request.postDataJSON() ?? {}) as Json;
    if (method !== 'GET') bodies.push({ path: pathname, method, body });
    const workspace = searchParams.get('workspace') ?? '';
    if (pathname === '/api/settings' && options.catalogs) return send({ harnessCatalogs: options.catalogs });
    if (pathname === '/api/workflows' && method === 'GET') {
      const draftsOf = (name: string) => [...drafts.values()].filter(draft => draft.workspace === workspace && draft.lane === name).map(draft => draft.id);
      return send({ workspace, workflowsDir: options.devCheckout ? '/release/workflows' : '/data/workflows', writable: !options.devCheckout,
        builtin: [...installed].sort(([a], [b]) => a.localeCompare(b)).map(([name, lane]) => ({ ...row(name, 'builtin'), drafts: draftsOf(name),
          ...options.devCheckout ? {} : { origin: lane.origin, state: lane.state } })),
        // By name, as the host lists them.
        local: [...(options.noLanes ? [] : local[workspace] ?? [])].sort((a, b) => a.name.localeCompare(b.name)).map(item => ({ ...item, drafts: draftsOf(item.name) })),
        drafts: [...drafts.values()].filter(draft => draft.workspace === workspace).map(draft => ({ id: draft.id, lane: draft.lane, head: head(draft).rev,
          ok: revOk(head(draft)), updatedAt: 2, base: draft.base, editing: draft.editing, rejected: Boolean(draft.rejected), sessionId: draft.sessionId,
          saved: draft.saved, matchesSaved: draft.saved?.rev === head(draft).rev })),
        places: workspace === (options.hubWorkspace ?? home) ? (options.projects ?? ['polyforge']).map(project => ({ profile: 'public', project })) : [] });
    }
    const laneMatch = pathname.match(/^\/api\/workflows\/([a-z0-9-]+)$/);
    if (laneMatch && method === 'GET') {
      const name = laneMatch[1];
      const known = local[workspace]?.some(item => item.name === name) && name !== 'release' ? lanes[name] ?? show(name, 'workspace', developSteps.slice(0, 2)) : lanes[name];
      const lane = options.access && name === 'notes' && known ? withAccess(known, 'check', { files: 'read-only', deny: ['push'] }) as typeof known : known;
      if (!lane) return send({ error: `${name} 不在该工作空间的工作流里。`, code: 'not-found' }, 404);
      return send({ workspace, show: lane,
        texts: { 'README.md': `# ${name}\n\n${String(lane.description || '工作流说明')}。\n`, 'workflow.yaml': `name: ${name}\n` },
        definitions: Object.fromEntries(lane.steps.map(item => [item.id, { from: item.definition.from, text: `# ${item.id}\n\n${item.id} 的步骤定义。\n` }])),
        skills: Object.fromEntries(lane.steps.flatMap(item => item.skill ? [[item.id, { name: (item.skill as Json).name, from: 'shared', text: '# build skill\n' }]] : [])) });
    }
    // 换成出厂版本 / 保留我的 / 删除 on an installed lane.
    const installedMatch = pathname.match(/^\/api\/workflows\/([a-z0-9-]+)(?:\/(factory|keep))?$/);
    if (installedMatch && (method !== 'GET' || installedMatch[2] === 'factory')) {
      if (options.devCheckout) return send(notInstalled(), 409);
      const [, name, part] = installedMatch;
      const lane = installed.get(name);
      if (!lane) return send({ error: '已安装里没有这个车道。', code: 'not-found' }, 404);
      if (part === 'factory' && method === 'GET') return send({ lane: name, state: lane.state, diff: diff(lane.files, factoryFiles(name)) });
      if (part === 'factory') {
        if (lane.origin !== 'factory') return send({ error: `${name} 不是这个版本的出厂车道，没有出厂版本可换。`, code: 'not-factory', ok: false, outcome: 'refused' }, 409);
        Object.assign(lane, { state: 'factory', files: factoryFiles(name) });
        return send({ ok: true, lane: name, state: 'factory' });
      }
      if (part === 'keep') {
        if (lane.state === 'update') lane.state = 'modified';
        return send({ ok: true, lane: name, state: lane.state });
      }
      if (lane.origin === 'factory' && lane.state !== 'retired') {
        return send({ error: `${name} 是出厂车道，不能删除；可以换成出厂版本。`, code: 'factory-lane', ok: false, outcome: 'refused' }, 409);
      }
      installed.delete(name);
      return send({ ok: true, lane: name, state: null });
    }
    if (pathname === '/api/workflow-analyses' && method === 'POST') {
      const next = options.analyses?.starts.shift();
      if (!next) return send({ error: '没有完成车道分析：DAEMON-503: this AIHub keeps no run summaries', code: 'DAEMON-503' }, 503);
      const started = { ...next, lane: body.lane, project: body.project };
      analyses.unshift(started);
      return send(started);
    }
    if (pathname === '/api/workflow-analyses' && method === 'GET') {
      return send({ analyses: analyses.filter(item => item.lane === searchParams.get('lane') && item.project === searchParams.get('project'))
        .map(item => ({ id: item.id, state: item.state })) });
    }
    const analysisMatch = pathname.match(/^\/api\/workflow-analyses\/(la_[0-9a-f]+)$/);
    if (analysisMatch && method === 'GET') {
      const at = analyses.findIndex(item => item.id === analysisMatch[1]);
      if (at < 0) return send({ error: '分析不存在。', code: 'not-found' }, 404);
      if (analyses[at].state === 'running' && options.analyses?.then) analyses[at] = { ...analyses[at], ...options.analyses.then };
      return send(analyses[at]);
    }
    if (pathname === '/api/workflow-drafts' && method === 'POST') {
      if (await held('create')) return;
      const name = String(body.name);
      const from = body.from as Json;
      if (installed.has(name) && !(from.source === 'builtin' && from.lane === name)) {
        return send({ error: `已安装里已有 ${name}：要改它，请从它本身开始编辑；新车道请换一个名字。`, code: 'name-builtin' }, 409);
      }
      const draft = newDraft(name, String(body.workspace), from);
      return send({ ...view(draft), skipped: [] }, 201);
    }
    const draftMatch = pathname.match(/^\/api\/workflow-drafts\/([0-9a-z]+)(?:\/([a-z]+))?$/);
    const draft = draftMatch ? drafts.get(draftMatch[1]) : undefined;
    if (draftMatch && !draft) return send({ error: '草稿不存在。', code: 'not-found' }, 404);
    if (draft && !draftMatch![2] && method === 'GET') {
      const rev = searchParams.get('rev');
      return send(view(draft, rev ? draft.revs[Number(rev) - 1] : undefined));
    }
    if (draft && !draftMatch![2] && method === 'DELETE') {
      if (await held('discard')) return;
      if (busyOnce) { busyOnce = false; return send({ error: '会话正在运行。', code: 'session-busy' }, 409); }
      drafts.delete(draft.id);
      return send({ ok: true, id: draft.id, sessions: draft.sessionId ? [draft.sessionId] : [] });
    }
    if (draft && draftMatch![2] === 'diff') {
      const from = searchParams.get('from');
      const before = from === 'saved' ? (draft.saved ? draft.revs[draft.saved.rev - 1].files : {}) : draft.revs[Number(from) - 1].files;
      const to = draft.revs[Number(searchParams.get('to') ?? head(draft).rev) - 1];
      return send({ from: from === 'saved' ? 'saved' : Number(from), to: to.rev, files: diff(before, to.files) });
    }
    if (draft && draftMatch![2] === 'validate') return send({ rev: head(draft).rev, ok: revOk(head(draft)), findings: head(draft).findings, review: head(draft).review });
    if (draft && draftMatch![2] === 'simulate') {
      head(draft).simulate = simulation(draft.lane);
      return send({ ok: false, rev: head(draft).rev, at: 3, simulate: head(draft).simulate, error: null });
    }
    if (draft && draftMatch![2] === 'patch') {
      const file = (body.files as Json[])[0];
      if (body.baseRev !== head(draft).rev) return send({ error: '草稿已变。', code: 'stale-rev', head: head(draft).rev }, 409);
      if (String(file.text).includes('epic')) {
        return send({ error: '校验未通过。', code: 'rejected', head: head(draft).rev, findings: [{ code: 'WFL-190', file: 'workflow.yaml', line: 2,
          path: 'epic', message: '自定义工作流不能是 epic 类', severity: 'error', rule: 'S10' }] }, 422);
      }
      const previous = head(draft);
      const shown = options.access && String(file.text).includes('access:')
        ? show(draft.lane, 'workspace', [{ id: 'work', budget: { wall_minutes: 45, tool_minutes: 0 }, access: { files: 'read-only', network: 'open', deny: ['push'] } }])
        : previous.show;
      draft.revs.push({ ...previous, rev: previous.rev + 1, author: 'owner', note: String(body.note), files: { ...previous.files, [String(file.path)]: String(file.text) },
        simulate: null, show: shown });
      draft.rejected = null;
      return send({ ok: true, rev: { rev: previous.rev + 1 }, findings: [], review: [] });
    }
    if (draft && draftMatch![2] === 'save' && method === 'GET') {
      if (await held('savePreview')) return;
      if (options.devCheckout) return send(notInstalled(), 409);
      return send(preview(draft));
    }
    if (draft && draftMatch![2] === 'save' && method === 'POST') {
      if (await held('save')) return;
      if (staleOnce) {
        staleOnce = false;
        return send({ error: '预览已过期。', code: 'stale-preview', preview: preview(draft, `review-${head(draft).rev}b`) }, 409);
      }
      if (body.reviewHash !== `review-${head(draft).rev}b` && options.staleOnce) return send({ error: 'stale', code: 'stale-preview', preview: preview(draft) }, 409);
      const target = installed.get(draft.lane);
      if (target) Object.assign(target, { files: head(draft).files, state: target.origin === 'factory' ? 'modified' : target.state });
      else installed.set(draft.lane, { origin: 'user', state: 'user', files: head(draft).files });
      draft.saved = { rev: head(draft).rev };
      draft.editing = true;
      return send({ ok: true, lane: draft.lane, rev: head(draft).rev, contentHash: `sha256:hash-${head(draft).rev}`, state: installed.get(draft.lane)!.state });
    }
    if (pathname === '/api/sessions' && method === 'POST' && body.kind === 'workflow-author') {
      const target = drafts.get(String(body.draftId));
      if (!target) return send({ error: 'not found', code: 'not-found' }, 404);
      target.sessionId ??= `author-${target.id.slice(-1)}`;
      return send({ success: true, sessionId: target.sessionId, harness: 'pi', cwd: target.workspace, kind: 'workflow-author', draftId: target.id, created: true });
    }
    if (pathname === '/__fixture/ai-turn') return send({}, aiTurn() ? 200 : 404);
    return route.fallback();
  });
  /** The AI's next wf_apply_patch on the open draft (the only one with a session); false without one. */
  function aiTurn() {
    const target = [...drafts.values()].find(item => item.sessionId);
    if (!target) return false;
    const previous = head(target);
    if (rejectAi) {
      rejectAi = false;
      target.rejected = { at: 4, author: 'ai', baseRev: previous.rev, note: '加 epic 键', findings: [{ code: 'WFL-190', file: 'workflow.yaml', line: 2, path: 'epic',
        message: '自定义工作流不能是 epic 类', severity: 'error', rule: 'S10' }] };
      return true;
    }
    target.turns++;
    const docs = target.turns >= 2;
    target.revs.push({ rev: previous.rev + 1, author: 'ai', note: docs ? '加 docs-check 步骤与 lint 脚本' : '补上每步预算', simulate: null,
      files: docs ? { ...previous.files, 'workflow.yaml': docsYaml, 'scripts/lint.py': lintPy, 'skills/lint.md': '# lint\n\n运行 lint.py。\n' }
        : { ...previous.files, 'workflow.yaml': budgetYaml },
      findings: [warning141], review: docs ? docsReview : [], show: show(target.lane, 'workspace', flowSteps(docs), { max_rewinds: 3 }) });
    target.rejected = null;
    return true;
  }
  return { requests, bodies, drafts, installed, aiTurn, analyses };
}

let vite: Awaited<ReturnType<typeof viteHarness>>;
let url: string;
test.use({ viewport: { width: 1440, height: 900 } });
test.beforeAll(async ({}, testInfo) => {
  vite = await viteHarness('test/workflows-fixture.tsx', join(testInfo.project.outputDir, 'workflows-vite-cache'));
  url = `${vite.origin}/test/workflows-fixture.html`;
});
test.afterAll(async () => { await vite?.close(); });

const list = (page: Page) => page.getByRole('navigation', { name: '工作流列表' });
// One list of lanes (已安装), then the drafts; its factory rows carry their state's badge (出厂, 已修改, …), the rest (the
// owner's own installed lanes, the local ones) do not.
type Group = '工作流' | '内置工作流' | '已安装' | '草稿';
const region = (page: Page, name: '工作流' | '草稿') => list(page).getByRole('region', { name: name === '工作流' ? '已安装' : name, exact: true });
const builtinBadge = (page: Page) => page.locator('.wf-badge', { hasText: /^(出厂|已修改|出厂版本有更新|已不随主机发布|已安装)$/ });
const group = (page: Page, name: Group) => name === '草稿' || name === '工作流' ? region(page, name)
  : name === '内置工作流' ? region(page, '工作流').locator('li').filter({ has: builtinBadge(page) })
    : region(page, '工作流').locator('li').filter({ hasNot: builtinBadge(page) });
const names = (page: Page, name: Group) => group(page, name).locator('.wf-row strong');
const detail = (page: Page) => page.getByRole('region', { name: '工作流详情' });
const editor = (page: Page) => page.locator('section.wf-editor');
const title = (page: Page) => detail(page).locator('.wf-detail-head h2');


test('a host with no installed lane and a workspace with none: the empty list says where a lane comes from, and offers no 初始化车道', async ({ page }) => {
  await fakeHost(page, { noLanes: true });
  await page.goto(url);
  await expect(region(page, '工作流')).toContainText('还没有工作流：新建一条，或在工作空间的 .polyforge/workflows/ 里加一条。');
  await expect(page.getByRole('button', { name: '初始化车道' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '工作流市场' })).toHaveCount(0);
});


test('lists the installed workflows of the picked workspace — each factory one with its state, then the owner\'s own and the local ones, marked 本地 — then the drafts, and searches them', async ({ page }, info) => {
  const { requests } = await fakeHost(page);
  await page.goto(url);
  await expect(page.getByRole('heading', { name: '工作流', exact: true })).toBeVisible();
  // One list of lanes — the installed ones, then the local ones — then the drafts: nothing else.
  await expect(list(page).getByRole('region')).toHaveCount(2);
  await expect(list(page).locator('section > h2')).toHaveText(['已安装', '草稿']);
  await expect(page.getByRole('button', { name: '初始化车道' })).toHaveCount(0);
  await expect(names(page, '内置工作流')).toHaveText(['develop', 'epic', 'integrate', 'micro', 'release']);
  // The owner's own installed lane (自建), then the local lanes.
  await expect(names(page, '已安装')).toHaveText(['team-review', 'broken', 'notes', 'release']);
  await expect(group(page, '已安装').getByRole('button', { name: /^team-review/ })).toContainText('自建');
  await expect(group(page, '已安装').getByRole('button', { name: /^team-review/ })).not.toContainText('本地');
  await expect(group(page, '内置工作流').getByRole('button', { name: /^develop/ })).toContainText('出厂');
  for (const name of ['broken', 'notes', 'release']) await expect(group(page, '已安装').getByRole('button', { name: new RegExp(`^${name}`) })).toContainText('本地');
  await expect(group(page, '草稿')).toContainText('没有草稿');
  expect(requests).toContain(`GET /api/workflows?${new URLSearchParams({ workspace: home })}`);
  // Each local row: its step count and what is wrong with it — an installed lane of the same name hides it (WFC-122), or pf refuses it.
  await expect(group(page, '已安装').getByRole('button', { name: /^release/ })).toContainText('被已安装的遮蔽');
  await expect(group(page, '已安装').getByRole('button', { name: /^broken/ })).toContainText('校验失败 2');
  // The page's line under its title: one sentence (UI-COPY R2); its one action: 新建工作流.
  await expect(page.locator('.work-page-head p')).toHaveText('工单按工作流执行。');
  await expect(group(page, '内置工作流').getByRole('button', { name: /^develop/ })).toContainText('6 步');
  await expect(page.getByRole('button', { name: '新建工作流' })).toBeVisible();
  await expect(page.getByRole('button', { name: '工作流市场' })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('wfc-list-1440.png') });
  // The search matches names and descriptions here, in the lists read.
  const search = page.getByRole('searchbox', { name: '搜索工作流' });
  await search.fill('note');
  await expect(names(page, '已安装')).toHaveText(['notes']);
  await expect(names(page, '内置工作流')).toHaveCount(0);
  await search.fill('');
  // A lane pf cannot load: its errors, and no DAG to draw.
  await group(page, '已安装').getByRole('button', { name: /^broken/ }).click();
  await expect(detail(page).getByRole('status').filter({ hasText: '无法画出步骤图' })).toBeVisible();
  await expect(detail(page).getByRole('list', { name: 'broken 校验结果' })).toContainText('WFC-190step lint has no definitionworkflow.yaml · 第 3 行 · steps[0](lint)');
  await expect(detail(page).getByRole('region', { name: '步骤表' })).toHaveCount(0);
  await search.fill('审查');
  await expect(names(page, '内置工作流')).toHaveText(['develop']);
  // …and step ids: integrate's full-gate step.
  await search.fill('full-gate');
  await expect(names(page, '内置工作流')).toHaveText(['integrate']);
  await expect(names(page, '已安装')).toHaveCount(0);
  await search.fill('');
  // Another workspace: no local lane here; the installed ones stay (they are the host's).
  await page.getByRole('button', { name: '工作空间：polyforge' }).click();
  await page.getByRole('radio', { name: 'web' }).click();
  await expect(names(page, '已安装')).toHaveText(['team-review']);
  await expect(names(page, '内置工作流')).toHaveCount(5);
  expect(requests).toContain(`GET /api/workflows?${new URLSearchParams({ workspace: '/workspace/web' })}`);
});

test('an installed factory workflow: its DAG, step table, documents and checks; 复制 starts a draft under a new name, 编辑 one under its own', async ({ page }, info) => {
  const { bodies } = await fakeHost(page);
  await page.goto(url);
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await expect(title(page)).toHaveText('develop');
  await expect(detail(page)).toContainText('已安装 · 出厂');
  await expect(detail(page).getByRole('button', { name: '复制', exact: true })).toBeVisible();
  await expect(detail(page).getByRole('button', { name: '编辑', exact: true })).toBeVisible();
  // A factory lane as shipped: nothing to restore, keep or remove.
  await expect(detail(page).getByRole('button', { name: /^(删除…|换成出厂版本…|保留我的|复制为草稿)$/ })).toHaveCount(0);
  // Two columns: the list stays beside the detail, so no 「返回列表」.
  await expect(detail(page).getByRole('button', { name: '返回列表' })).toBeHidden();
  await expect(list(page)).toBeVisible();
  await expect(detail(page).locator('.wf-badges')).toContainText('自动回退最多 3 次');
  await expect(detail(page).locator('.wf-badges')).toContainText('落地锁 sync..merge');
  const graph = detail(page).getByRole('region', { name: 'develop 步骤图' });
  await expect(graph.getByRole('list', { name: '首轮前进路径' }).locator('code')).toHaveText(['build', 'review', 'sync', 'verification', 'publish', 'merge']);
  // Each gate's rewind is a dashed arrow from the gate back to its target, spanning those columns.
  await expect(graph.locator('.wf-dag-rewind')).toHaveCount(2);
  await expect(graph.locator('.wf-dag-rewind[data-from="verification"][data-to="sync"]')).toHaveCSS('grid-column-start', '3');
  await expect(graph.locator('.wf-dag-rewind[data-from="review"][data-to="build"]')).toHaveCSS('grid-column-end', '3');
  // The landing lock's steps share a band; a person may merge at the marked step.
  await expect(graph.locator('[data-landing]')).toHaveCount(4);
  await expect(graph.locator('[data-human]')).toHaveCount(1);
  await expect(graph.locator('[data-step="merge"]')).toContainText('可人工合并');
  // The step table: a skill from the built-in tree, the gate and its target, this host's model chain and where it comes from.
  const table = detail(page).getByRole('region', { name: '步骤表' });
  // Every step's definition comes from the same place: said once beside 「步骤」, not on each row (UI-COPY R2).
  await expect(detail(page).locator('.wf-steps-source')).toHaveText('定义：内置 _shared');
  await expect(table.locator('tbody th small')).toHaveCount(0);
  await expect(table.locator('tr[data-step="build"]')).toContainText('build内置 _shared');
  // Without the host's model catalogs, each model by its own ID; a connection's internal key never shows.
  await expect(table.locator('tr[data-step="build"]')).toContainText('glm-5.3 · 思考 高 → sol → claude-opus-5-5 · Claude Code（主机默认回退链）');
  await expect(table.locator('tr[data-step="review"]')).toContainText('门禁 · build');
  await expect(table.locator('tr[data-step="review"]')).toContainText('model-a（工作流自带（bundle））');
  await expect(table.locator('tr[data-step="merge"]')).toContainText('锁 merge');
  await expect(detail(page).getByRole('status').filter({ hasText: '校验通过' })).toBeVisible();
  // Documents: the README rendered, each step's definition (from _shared) folded.
  const docs = detail(page).getByRole('region', { name: '文档' });
  await expect(docs.getByRole('heading', { name: 'develop' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('wfc-builtin-detail-1440.png') });
  await docs.getByText('steps/review.md').click();
  await expect(docs.getByText('review 的步骤定义。')).toBeVisible();
  // A rewind-only step runs only after a rewind: its own track that rejoins the flow.
  await group(page, '内置工作流').getByRole('button', { name: /^integrate/ }).click();
  const integrate = detail(page).getByRole('region', { name: 'integrate 步骤图' });
  await expect(integrate.getByRole('list', { name: '首轮前进路径' }).locator('code')).toHaveText(['collect', 'full-gate', 'close']);
  await expect(integrate.getByRole('list', { name: '回退后补跑路径' }).locator('code')).toHaveText(['repair', 'review', 'full-gate']);

  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '复制', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  const name = dialog.getByRole('textbox', { name: '名称' });
  await expect(name).toHaveValue('develop-copy');
  await expect(dialog.getByRole('combobox', { name: '起点' })).toHaveValue('builtin:develop');
  // Another installed lane's name is taken: a draft takes it only to edit that lane, from itself.
  await name.fill('team-review');
  await expect(dialog.getByText('已安装里已有 team-review', { exact: false })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '新建草稿' })).toBeDisabled();
  await name.fill('Docs Flow');
  await expect(dialog.getByText('名称须以小写字母开头', { exact: false })).toBeVisible();
  // Its own name, from itself: the dialog edits it.
  await name.fill('develop');
  const editing = page.getByRole('dialog', { name: '编辑工作流' });
  await expect(editing.getByRole('button', { name: '新建草稿' })).toBeEnabled();
  await editing.getByRole('textbox', { name: '名称' }).fill('docs-flow');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).getByRole('heading', { name: /^docs-flow/ })).toBeVisible();
  await expect(editor(page).getByRole('heading', { name: /^docs-flow/ })).toContainText('复制自 develop');
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  // 编辑: a draft of develop under its own name; saving it replaces the installed lane.
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  const edit = page.getByRole('dialog', { name: '编辑工作流' });
  await expect(edit.getByRole('textbox', { name: '名称' })).toHaveValue('develop');
  await edit.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).getByRole('heading', { name: /^develop/ })).toContainText('编辑已安装的工作流');
  expect(bodies.filter(item => item.path === '/api/workflow-drafts').map(item => item.body)).toEqual([
    { workspace: home, name: 'docs-flow', from: { source: 'builtin', lane: 'develop' } },
    { workspace: home, name: 'develop', from: { source: 'builtin', lane: 'develop' } }]);
});

async function openCopy(page: Page) {
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '复制', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  await dialog.getByRole('textbox', { name: '名称' }).fill('docs-flow');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).getByRole('heading', { name: /^docs-flow/ })).toBeVisible();
}

test('the editor: AI patches move the draft rev by rev, the DAG, diff and checks follow, a simulation draws its path, and saving reviews every script', async ({ page }, info) => {
  const { bodies } = await fakeHost(page, { staleOnce: true });
  await page.goto(url);
  await openCopy(page);
  const status = editor(page).locator('.wf-editor-status');
  // The imported copy misses the budgets pf's authoring check requires: it cannot be saved until a patch fixes it.
  await expect(status).toHaveText('rev 1 有 2 个错误（导入的内容，修改后须通过校验）');
  await expect(editor(page).getByRole('button', { name: '保存到已安装…' })).toBeDisabled();
  await editor(page).getByRole('button', { name: /^校验/ }).click();
  await expect(editor(page).getByRole('list', { name: 'rev 1 校验结果' }).getByRole('listitem')).toHaveCount(2);
  await expect(editor(page).getByRole('list', { name: 'rev 1 校验结果' })).toContainText('WFL-191');
  const graph = editor(page).getByRole('region', { name: 'docs-flow 草稿步骤图' });
  await expect(graph.locator('.wf-dag-node code')).toHaveText(['build', 'review']);

  // The conversation: the draft's workflow-author session, started on request (the host keeps one per draft).
  await editor(page).getByRole('button', { name: '开始对话' }).click();
  const chat = page.getByRole('region', { name: '工作流编辑对话' });
  await expect(chat).toContainText('会话 author-1 · docs-flow');
  expect(bodies.find(item => item.path === '/api/sessions')?.body).toEqual({ kind: 'workflow-author', draftId: 'd000000000000001' });
  await chat.getByRole('button', { name: '假 AI 回合' }).click();
  await expect(status).toHaveText('✓ rev 2 已校验');
  await expect(editor(page).getByRole('list', { name: 'rev 2 校验结果' })).toContainText('WFL-141');
  await expect(editor(page).getByRole('list', { name: 'rev 2 校验结果' }).locator('[data-severity="warning"]')).toHaveCount(1);
  await expect(editor(page).getByRole('button', { name: '保存到已安装…' })).toBeEnabled();
  await chat.getByRole('button', { name: '假 AI 回合' }).click();
  await expect(editor(page).getByRole('heading', { name: /docs-flow/ })).toContainText('草稿 rev 3');
  await expect(graph.locator('.wf-dag-node code')).toHaveText(['build', 'review', 'docs-check']);
  await expect(graph.locator('.wf-dag-rewind')).toHaveCount(2);

  // The inspector: a step's keys beside their names.
  await graph.getByRole('button', { name: '步骤 docs-check' }).click();
  const inspector = editor(page).getByRole('region', { name: '步骤 docs-check 检查器' });
  await expect(inspector).toContainText('AIHub 授权 hub.verbsremember');
  await expect(inspector).toContainText('Skill skilllint（本工作流）');
  // A key without a value is not listed (UI-COPY R3).
  await expect(inspector.locator('dd').filter({ hasText: /^—$/ })).toHaveCount(0);

  // 改动: against the rev saved last (blank before a save), or the rev before.
  await editor(page).getByRole('button', { name: '改动', exact: true }).click();
  const changes = editor(page).getByRole('region', { name: '草稿改动' });
  await expect(changes.locator('summary code')).toHaveText(['README.md', 'scripts/lint.py', 'skills/lint.md', 'workflow.yaml']);
  await editor(page).getByRole('button', { name: '对比上一版本' }).click();
  await expect(changes.locator('summary code')).toHaveText(['scripts/lint.py', 'skills/lint.md', 'workflow.yaml']);
  await expect(changes.locator('details[data-status="modified"] summary')).toContainText('修改');
  await expect(changes.getByLabel('workflow.yaml 的改动').locator('[data-kind="add"]').first()).toHaveText('+  - id: docs-check');

  // 测试案例: a simulation, a scenario's swimlanes and its path on the DAG.
  await editor(page).getByRole('button', { name: '测试案例' }).click();
  await expect(editor(page).getByText('rev 3 尚未运行模拟。')).toBeVisible();
  await editor(page).getByRole('button', { name: '运行模拟' }).click();
  const scenarios = editor(page).getByRole('list', { name: '场景' }).getByRole('button');
  await expect(scenarios).toHaveText([/自动：全部通过.*完成/, /自动：门禁 review 失败一次.*完成/, /happy.*搁置/, /stuck.*搁置/]);
  await scenarios.nth(1).click();
  const timeline = editor(page).getByRole('region', { name: '模拟时间线 自动：门禁 review 失败一次' });
  await expect(timeline.locator('.wf-timeline-summary')).toHaveText('结果：完成 · 5 次派发 · 回退 1 次');
  await expect(timeline.locator('.wf-lane-name')).toHaveText(['build', 'review', 'docs-check']);
  await expect(timeline.locator('.wf-lane-cell[data-status="fail"]')).toHaveCount(1);
  await expect(timeline.getByRole('list', { name: '模拟事件' })).toContainText('review 回退至 build（第 1/3 次）');
  await expect(graph.locator('[data-visited]')).toHaveCount(3);
  await expect(graph.locator('.wf-dag-rewind[data-taken]')).toHaveCount(1);
  await scenarios.nth(2).click();
  await expect(editor(page).getByRole('list', { name: '与预期不符' })).toContainText('final: want completed, got blocked');
  await expect(graph.locator('[data-step="review"]')).toContainText('交人');
  const handed = editor(page).getByRole('region', { name: '模拟时间线 happy' });
  await expect(handed.getByRole('list', { name: '模拟事件' })).toContainText('review 交接：阻塞 · 交给人处理');
  await expect(handed.locator('.wf-lane-cell [data-mark="human"]')).toHaveText('人');
  await scenarios.nth(3).click();
  await expect(editor(page).getByRole('region', { name: '模拟时间线 stuck' }).locator('.wf-timeline-summary')).toContainText('结果：搁置');
  await scenarios.nth(1).click();
  await page.screenshot({ path: info.outputPath('wfc-editor-1440.png') });

  // 保存审阅: the host's fresh preview; every script in full and each high-risk key confirmed one by one.
  await editor(page).getByRole('button', { name: '保存到已安装…' }).click();
  const review = page.getByRole('dialog', { name: '保存到已安装：docs-flow' });
  const publish = review.getByRole('button', { name: '保存', exact: true });
  // A new lane on this host.
  await expect(review).toContainText('作为新的工作流 docs-flow 装到这台主机上。之后新领的工单按它运行');
  await expect(review.getByLabel('脚本 scripts/lint.py 全文')).toHaveText(lintPy.replace(/\n$/, ''));
  await expect(review.locator('.wf-review-items li[data-kind="script"]')).toHaveCSS('border-top-color', 'rgb(156, 51, 65)');
  await expect(review.getByRole('region', { name: '模拟摘要' })).toContainText('3/4 通过');
  await expect(review.getByRole('region', { name: '模拟摘要' })).toContainText('stuck搁置');
  await expect(review.getByRole('region', { name: '保存改动' }).locator('summary code')).toHaveText(['README.md', 'scripts/lint.py', 'skills/lint.md', 'workflow.yaml']);
  await expect(publish).toBeDisabled();
  await page.screenshot({ path: info.outputPath('wfc-save-review-1440.png') });
  await review.getByRole('checkbox', { name: '已审阅 scripts/lint.py' }).check();
  await review.getByRole('checkbox', { name: '已审阅 docs-check · hub.verbs = remember' }).check();
  await expect(publish).toBeDisabled();
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await expect(publish).toBeEnabled();
  await publish.click();
  // The script changed after the preview: the host answers a new preview, reviewed again from the start.
  await expect(review.getByRole('alert').filter({ hasText: '在审阅期间变了' })).toBeVisible();
  await expect(review.getByRole('checkbox', { name: '已审阅 scripts/lint.py' })).not.toBeChecked();
  await expect(publish).toBeDisabled();
  await review.getByRole('checkbox', { name: '已审阅 scripts/lint.py' }).check();
  await review.getByRole('checkbox', { name: '已审阅 docs-check · hub.verbs = remember' }).check();
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await publish.click();
  await expect(review).toBeHidden();
  await expect(page.getByText('已保存 docs-flow，新领的工单按它运行')).toBeVisible();
  expect(bodies.filter(item => item.path.endsWith('/save')).map(item => item.body)).toEqual([
    { rev: 3, contentHash: 'sha256:hash-3', reviewHash: 'review-3' },
    { rev: 3, contentHash: 'sha256:hash-3', reviewHash: 'review-3b' },
  ]);
  // The page shows the new installed lane (the owner's own); the draft stays (it now edits that lane) and holds nothing unsaved.
  await expect(title(page)).toHaveText('docs-flow');
  await expect(detail(page)).toContainText('已安装 · 自建');
  await expect(names(page, '草稿')).toHaveText(['docs-flow']);
  await expect(group(page, '草稿').getByRole('button', { name: /^docs-flow/ })).toContainText('编辑已安装的工作流 · rev 3 · 已保存 rev 3');
  // Nothing was written into the workspace: its local lanes are as they were.
  await expect(names(page, '已安装')).toHaveText(['docs-flow', 'team-review', 'broken', 'notes', 'release']);
});

test('a refused AI patch leaves the rev and says why; a hand edit goes through the same check; discarding a draft asks first', async ({ page }) => {
  const { bodies } = await fakeHost(page, { rejectAi: true, busyOnce: true });
  await page.goto(url);
  await page.getByRole('button', { name: '新建工作流' }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  await expect(dialog.getByRole('combobox', { name: '起点' })).toHaveValue('blank');
  await dialog.getByRole('textbox', { name: '名称' }).fill('quick');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  const status = editor(page).locator('.wf-editor-status');
  await expect(status).toHaveText('✓ rev 1 已校验');
  await editor(page).getByRole('button', { name: '开始对话' }).click();
  await page.getByRole('region', { name: '工作流编辑对话' }).getByRole('button', { name: '假 AI 回合' }).click();
  await expect(status).toHaveText('✗ 最后一次 AI 修改被拒（rev 仍为 1）');
  await editor(page).getByRole('button', { name: /^校验/ }).click();
  await expect(editor(page).locator('.wf-rejected')).toContainText('最后一次 AI 修改被拒（基于 rev 1）：加 epic 键，草稿未变。');
  await expect(editor(page).getByRole('list', { name: '被拒原因' })).toContainText('WFL-190');

  await editor(page).getByRole('button', { name: '手动编辑' }).click();
  const text = editor(page).getByRole('textbox', { name: 'workflow.yaml 内容' });
  await text.fill('name: quick\nepic: true\n');
  await editor(page).getByRole('button', { name: '保存为新版本' }).click();
  await expect(editor(page).getByRole('alert').filter({ hasText: '校验未通过，没有保存' })).toBeVisible();
  await expect(editor(page).getByRole('region', { name: '手动编辑' }).getByRole('list', { name: '被拒原因' })).toContainText('自定义工作流不能是 epic 类');
  await text.fill('name: quick\nsteps:\n  - id: work\n    budget: {wall_minutes: 45}\n');
  await editor(page).getByRole('button', { name: '保存为新版本' }).click();
  await expect(editor(page).getByRole('heading', { name: /quick/ })).toContainText('草稿 rev 2');
  expect(bodies.filter(item => item.path.endsWith('/patch')).map(item => item.body)).toEqual([
    { baseRev: 1, note: '手动编辑 workflow.yaml', files: [{ path: 'workflow.yaml', op: 'replace', text: 'name: quick\nepic: true\n' }] },
    { baseRev: 1, note: '手动编辑 workflow.yaml', files: [{ path: 'workflow.yaml', op: 'replace', text: 'name: quick\nsteps:\n  - id: work\n    budget: {wall_minutes: 45}\n' }] },
  ]);
  await editor(page).locator('.wf-revs summary').click();
  await expect(editor(page).locator('.wf-revs li').first()).toContainText('rev 2 手动 · 手动编辑 workflow.yaml');

  await editor(page).getByRole('button', { name: '放弃草稿' }).click();
  const confirm = page.getByRole('dialog', { name: '放弃草稿' });
  await confirm.getByRole('button', { name: '放弃', exact: true }).click();
  await expect(confirm.getByRole('alert')).toHaveText('草稿的 AI 对话正在运行或等待答复，请先停止它。');
  await confirm.getByRole('button', { name: '放弃', exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByText('已放弃草稿')).toBeVisible();
  await expect(group(page, '草稿')).toContainText('没有草稿');
});

test('a local workflow is read-only: kept by hand in the workspace, copied into a draft — under its own name too, which saving installs on this host', async ({ page }) => {
  const { bodies, requests } = await fakeHost(page);
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^notes/ }).click();
  await expect(detail(page)).toContainText('本地 · 仅映射这个工作空间的主机可执行');
  await expect(detail(page).getByRole('note')).toContainText('本地工作流请在工作空间里手工维护（.polyforge/workflows/notes/）');
  await expect(detail(page).getByRole('button', { name: /^(编辑|删除…|继续编辑草稿|复制|换成出厂版本…)$/ })).toHaveCount(0);
  await detail(page).getByRole('button', { name: '复制为草稿' }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  await expect(dialog.getByRole('textbox', { name: '名称' })).toHaveValue('notes');
  await expect(dialog.getByRole('combobox', { name: '起点' })).toHaveValue('workspace:notes');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).getByRole('heading', { name: /^notes/ })).toBeVisible();
  expect(bodies.at(-1)).toEqual({ path: '/api/workflow-drafts', method: 'POST', body: { workspace: home, name: 'notes', from: { source: 'workspace', lane: 'notes' } } });
  // No route of the page writes the workspace's lanes any more.
  expect(requests.filter(item => /^DELETE \/api\/workflows\//.test(item))).toEqual([]);
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await expect(names(page, '草稿')).toHaveText(['notes']);
  // A lane an installed lane of its name hides never runs: copy it under another name.
  await group(page, '已安装').getByRole('button', { name: /^release/ }).click();
  await expect(detail(page).getByRole('alert')).toContainText('WFC-122');
});

const toastText = (page: Page) => page.locator('.desktop-toast');
const aborted = (page: Page, method: string, path: RegExp) => page.waitForEvent('requestfailed', request =>
  request.method() === method && path.test(new URL(request.url()).pathname) && request.failure()?.errorText === 'net::ERR_ABORTED');

test('新建工作流 closes at any time: a create finishes behind it with a toast', async ({ page }, info) => {
  const create = Promise.withResolvers<void>();
  await fakeHost(page, { hold: { create: create.promise } });
  await page.goto(url);

  // A draft being made goes on after × and is listed; the page does not jump into its editor.
  await page.getByRole('button', { name: '新建工作流' }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  await dialog.getByRole('textbox', { name: '名称' }).fill('later');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(dialog.getByRole('button', { name: '正在新建…' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeEnabled();
  await page.screenshot({ path: info.outputPath('wf-create-pending.png') });
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog).toBeHidden();
  create.resolve();
  await expect(toastText(page)).toHaveText('已新建草稿 later');
  await expect(names(page, '草稿')).toHaveText(['later']);
  await expect(editor(page)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('wf-create-closed.png') });

});

test('保存审阅 and 放弃草稿 close at any time: the preview read is aborted, a save finishes with a toast, a refused discard says why in a toast', async ({ page }) => {
  const publish = Promise.withResolvers<void>();
  const discard = Promise.withResolvers<void>();
  await fakeHost(page, { busyOnce: true, hold: { savePreview: new Promise(() => {}), save: publish.promise, discard: discard.promise } });
  await page.goto(url);
  await page.getByRole('button', { name: '新建工作流' }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  await dialog.getByRole('textbox', { name: '名称' }).fill('quick');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).locator('.wf-editor-status')).toHaveText('✓ rev 1 已校验');

  const review = page.getByRole('dialog', { name: '保存到已安装：quick' });
  await editor(page).getByRole('button', { name: '保存到已安装…' }).click();
  await expect(review.getByRole('status')).toHaveText('正在重新校验并生成保存预览…');
  const previewDropped = aborted(page, 'GET', /^\/api\/workflow-drafts\/[0-9a-z]+\/save$/);
  await review.getByRole('button', { name: '取消' }).click();
  await expect(review).toBeHidden();
  await previewDropped;

  await editor(page).getByRole('button', { name: '保存到已安装…' }).click();
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await review.getByRole('button', { name: '保存', exact: true }).click();
  await expect(review.getByRole('button', { name: '正在保存…' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(review).toBeHidden();
  publish.resolve();
  await expect(toastText(page)).toHaveText('已保存 quick，新领的工单按它运行');
  await expect(toastText(page)).toHaveCount(0, { timeout: 6_000 });

  // The draft's discard is refused (its AI conversation runs): closed meanwhile, the reason comes as a toast and the
  // confirmation stays closed.
  await editor(page).getByRole('button', { name: '放弃草稿' }).click();
  const confirm = page.getByRole('dialog', { name: '放弃草稿' });
  await confirm.getByRole('button', { name: '放弃', exact: true }).click();
  await expect(confirm.getByRole('button', { name: '放弃', exact: true })).toBeDisabled();
  await confirm.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(confirm).toBeHidden();
  discard.resolve();
  await expect(page.getByRole('alert').filter({ hasText: '没有放弃草稿' })).toHaveText('没有放弃草稿：草稿的 AI 对话正在运行或等待答复，请先停止它。');
  await expect(confirm).toHaveCount(0);
  await expect(editor(page).getByRole('heading', { name: /^quick/ })).toBeVisible();
});

test('a discard that finishes after the owner left the editor leaves the page where the owner went', async ({ page }) => {
  const discard = Promise.withResolvers<void>();
  await fakeHost(page, { hold: { discard: discard.promise } });
  await page.goto(url);
  await page.getByRole('button', { name: '新建工作流' }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  await dialog.getByRole('textbox', { name: '名称' }).fill('quick');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).locator('.wf-editor-status')).toHaveText('✓ rev 1 已校验');
  await editor(page).getByRole('button', { name: '放弃草稿' }).click();
  const confirm = page.getByRole('dialog', { name: '放弃草稿' });
  await confirm.getByRole('button', { name: '放弃', exact: true }).click();
  await confirm.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(confirm).toBeHidden();
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await group(page, '已安装').getByRole('button', { name: /^notes/ }).click();
  await expect(title(page)).toHaveText('notes');
  discard.resolve();
  await expect(toastText(page)).toHaveText('已放弃草稿');
  await expect(group(page, '草稿')).toContainText('没有草稿');
  await expect(title(page)).toHaveText('notes');
});

test('a step\'s access shows in the step table and the inspector, and is edited by hand like any other key', async ({ page }) => {
  const { bodies } = await fakeHost(page, { access: true });
  await page.goto(url);
  // A local lane: the step table names the keys a step's access declares.
  await group(page, '已安装').getByRole('button', { name: /^notes/ }).click();
  const table = detail(page).getByRole('region', { name: '步骤表' });
  await expect(table.locator('tr[data-step="check"]')).toContainText('工具权限 文件 不改仓库，禁止 push');
  await expect(table.locator('tr[data-step="draft"]')).not.toContainText('工具权限');

  // A draft: the inspector reads every key, a default marked; the person writes access into workflow.yaml by hand.
  await page.getByRole('button', { name: '新建工作流' }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  await dialog.getByRole('textbox', { name: '名称' }).fill('quick');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  const graph = editor(page).getByRole('region', { name: 'quick 草稿步骤图' });
  await graph.getByRole('button', { name: '步骤 work' }).click();
  const inspector = editor(page).getByRole('region', { name: '步骤 work 检查器' });
  await expect(inspector).toContainText('工具权限 access文件 不限（默认） · 联网 关（默认） · 禁止 无（默认）');
  await editor(page).getByRole('button', { name: '手动编辑' }).click();
  const yaml = 'name: quick\nsteps:\n  - id: work\n    budget: {wall_minutes: 45}\n    access: {files: read-only, network: open, deny: [push]}\n';
  await editor(page).getByRole('textbox', { name: 'workflow.yaml 内容' }).fill(yaml);
  await editor(page).getByRole('button', { name: '保存为新版本' }).click();
  await expect(editor(page).getByRole('heading', { name: /quick/ })).toContainText('草稿 rev 2');
  await expect(inspector).toContainText('工具权限 access文件 不改仓库 · 联网 开 · 禁止 push');
  expect(bodies.filter(item => item.path.endsWith('/patch')).map(item => item.body)).toEqual([
    { baseRev: 1, note: '手动编辑 workflow.yaml', files: [{ path: 'workflow.yaml', op: 'replace', text: yaml }] },
  ]);
});

const phoneAgent = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';

// The host's Harness catalogs as 设置 reads them: a managed connection (named by providerName), a provider of the user's
// own, Claude Code.
const chainCatalogs = {
  pi: [{ id: 'glm-5.3', name: 'GLM 5.3', provider: managedKey, providerName: 'gmi-sub2' }, { id: 'sol', name: 'Sol', provider: 'gw' }],
  claude: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
};
const namedChain = 'GLM 5.3 · gmi-sub2 · 思考 高 → Sol · gw → Claude Opus 5.5 · Claude Code（主机默认回退链）';

/** 本机模型 of develop's build step names each model as 设置 does; the full candidates only in its title. */
async function expectNamedChain(page: Page) {
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  const cell = detail(page).getByRole('region', { name: '步骤表' }).locator('tr[data-step="build"] td[data-label="本机模型"]');
  await expect(cell).toHaveText(namedChain);
  await expect(cell.locator('[title]')).toHaveAttribute('title', hostChain.join(' → '));
  await expect(detail(page)).not.toContainText(/polyforge-[0-9a-f]{8}/);
}

test('本机模型 names a chain\'s models as 设置 does: a managed connection by its name, never its polyforge-<uuid> key', async ({ page }, info) => {
  await fakeHost(page, { catalogs: chainCatalogs });
  await page.goto(url);
  await expectNamedChain(page);
  await page.screenshot({ path: info.outputPath('wf-chain-1440.png') });
});

test.describe('on a phone, 本机模型', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });

  test('names a chain\'s models on the step card as on a desktop', async ({ page }, info) => {
    await fakeHost(page, { catalogs: chainCatalogs });
    await page.goto(url);
    await expectNamedChain(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('wf-chain-390.png'), fullPage: true });
  });
});


test.describe('on a phone', () => {
  // A touch screen at the phone layout (owner 12-04 Q4: workflows stay read-only on a phone; polyforge#318: no drafts).
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });

  test('the list and details are read-only, one column at a time, and the list has no drafts', async ({ page }, info) => {
    await fakeHost(page, { existingDraft: true });
    await page.goto(url);
    await expect(names(page, '内置工作流')).toHaveCount(5);
    await expect(page.getByRole('button', { name: '新建工作流' })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('wfc-list-390.png'), fullPage: true });
    await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
    await expect(list(page)).toBeHidden();
    await expect(detail(page).getByRole('region', { name: 'develop 步骤图' })).toBeVisible();
    await expect(detail(page).getByRole('button', { name: /^(复制|编辑)$/ })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('wfc-builtin-detail-390.png'), fullPage: true });
    await detail(page).getByRole('button', { name: '返回列表' }).click();
    // The owner's own installed lane reads on a phone too, without an edit, a copy or a removal.
    await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
    await expect(detail(page)).toContainText('已安装 · 自建');
    await expect(detail(page).getByRole('button', { name: /^(编辑|复制|删除…|换成出厂版本…|保留我的)$/ })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('wfc-own-detail-390.png'), fullPage: true });
    await detail(page).getByRole('button', { name: '返回列表' }).click();
    // A local lane: no copy either.
    await group(page, '已安装').getByRole('button', { name: /^notes/ }).click();
    await expect(detail(page).getByRole('button', { name: '复制为草稿' })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await detail(page).getByRole('button', { name: '返回列表' }).click();
    await expect(list(page)).toBeVisible();
    await expect(group(page, '草稿')).toHaveCount(0);
  });

  // A draft is opened only where it can be edited; one left open as the screen turns into a phone's (a phone's browser
  // turned upright) reads only, its steps' access too.
  test('a draft opened on a wider touch screen reads only once the screen is a phone\'s', async ({ page }, info) => {
    await fakeHost(page, { access: true, existingDraft: true });
    await page.setViewportSize({ width: 900, height: 420 });
    await page.goto(url);
    await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
    await expect(editor(page).getByRole('note')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(editor(page).getByRole('note')).toHaveText('手机上只能查看草稿：编辑工作流请在电脑或平板上打开。');
    await expect(page.getByRole('button', { name: '开始对话' })).toHaveCount(0);
    await expect(editor(page).getByRole('button', { name: /^(保存到已安装…|放弃草稿|手动编辑|收起 AI 对话)$/ })).toHaveCount(0);
    await editor(page).getByRole('region', { name: 'docs-flow 草稿步骤图' }).getByRole('button', { name: '步骤 build' }).click();
    await expect(editor(page).getByRole('region', { name: '步骤 build 检查器' })).toContainText('工具权限 access文件 不限（默认） · 联网 开 · 禁止 无（默认）');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('wfc-editor-390.png'), fullPage: true });
  });
});

test.describe('on a phone, a step\'s access', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });

  test('reads in the step table, with nothing to edit it', async ({ page }) => {
    await fakeHost(page, { access: true, existingDraft: true });
    await page.goto(url);
    await group(page, '已安装').getByRole('button', { name: /^notes/ }).click();
    await expect(detail(page).getByRole('region', { name: '步骤表' }).locator('tr[data-step="check"]')).toContainText('工具权限 文件 不改仓库，禁止 push');
    // A step's card lists no empty field (UI-COPY R3): draft has no skill, gate, flag or resource.
    const draft = detail(page).getByRole('region', { name: '步骤表' }).locator('tr[data-step="draft"]');
    for (const label of ['Skill', '门禁', '标记']) await expect(draft.locator(`td[data-label="${label}"]`), label).toBeHidden();
    await expect(detail(page).getByRole('button', { name: /^(复制为草稿|编辑)$/ })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});

test.describe('in a phone app', () => {
  // The Android app at a tablet's width (phoneShell): still a phone, still read-only.
  test.use({ viewport: { width: 1024, height: 768 }, userAgent: `${phoneAgent} PolyforgeAndroid/0.3.0` });

  test('lists no drafts and creates none however wide the app is', async ({ page }) => {
    await fakeHost(page, { existingDraft: true });
    await page.goto(url);
    await expect(page.locator('html')).toHaveAttribute('data-shell', 'android');
    await expect(names(page, '内置工作流')).toHaveCount(5);
    await expect(page.getByRole('button', { name: '新建工作流' })).toHaveCount(0);
    await expect(group(page, '草稿')).toHaveCount(0);
  });

  // 「返回列表」 is what the app's back does on a lane (mobile-shell.ts [data-back-action]); the page, here
  // the fixture's, is left only from the list.
  test('the app\'s back returns from a lane to the list', async ({ page }) => {
    await page.addInitScript(() => {
      const root = window as unknown as { __wfBack?: () => boolean; polyforgeClient: unknown };
      root.polyforgeClient = Object.freeze({ platform: 'android', version: '0.3.0-test',
        onBack(listener: () => boolean) { root.__wfBack = listener; return () => {}; } });
    });
    const back = () => page.evaluate(() => (window as unknown as { __wfBack: () => boolean }).__wfBack());
    await fakeHost(page, { existingDraft: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url);
    await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
    await expect(detail(page).getByRole('region', { name: 'develop 步骤图' })).toBeVisible();
    await expect(list(page)).toBeHidden();
    expect(await back()).toBe(true);
    await expect(list(page)).toBeVisible();
    await expect(detail(page)).toHaveCount(0);
    // Nothing open on the list: the app goes on.
    expect(await back()).toBe(false);
  });
});

test('a window narrower than 900 px edits in one column: the conversation folds away, a hand edit and a save go through', async ({ page }, info) => {
  const { bodies } = await fakeHost(page, { existingDraft: true });
  await page.setViewportSize({ width: 800, height: 900 });
  await page.goto(url);
  await expect(page.getByRole('button', { name: '新建工作流' })).toBeVisible();
  await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
  await expect(editor(page).getByRole('note')).toHaveCount(0);
  await editor(page).getByRole('button', { name: '开始对话' }).click();
  const chat = page.getByRole('region', { name: '工作流编辑对话' });
  await chat.getByRole('button', { name: '假 AI 回合' }).click();
  const status = editor(page).locator('.wf-editor-status');
  await expect(status).toHaveText('✓ rev 2 已校验');
  // One column: the conversation above the preview, nothing wider than the window.
  const talk = (await editor(page).locator('.wf-chat').boundingBox())!;
  const graph = (await editor(page).getByRole('region', { name: '草稿步骤图', exact: true }).boundingBox())!;
  expect(graph.y).toBeGreaterThanOrEqual(talk.y + talk.height);
  expect(Math.abs(graph.x - talk.x)).toBeLessThan(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(800);
  await page.screenshot({ path: info.outputPath('wfedit-editor-800.png'), fullPage: true });
  // Folded, the preview has the page; the conversation stays as it was.
  await editor(page).getByRole('button', { name: '收起 AI 对话' }).click();
  await expect(chat).toBeHidden();
  await editor(page).getByRole('button', { name: '展开 AI 对话' }).click();
  await expect(chat).toContainText('会话 author-1 · docs-flow');
  await editor(page).getByRole('button', { name: '收起 AI 对话' }).click();
  await editor(page).getByRole('button', { name: '手动编辑' }).click();
  await editor(page).getByRole('combobox', { name: '文件' }).selectOption('README.md');
  await editor(page).getByRole('textbox', { name: 'README.md 内容' }).fill('# docs-flow\n\n在窄窗口里改的。\n');
  await editor(page).getByRole('button', { name: '保存为新版本' }).click();
  await expect(editor(page).getByRole('heading', { name: /^docs-flow/ })).toContainText('草稿 rev 3');
  await page.screenshot({ path: info.outputPath('wfedit-editor-800-folded.png'), fullPage: true });
  await editor(page).getByRole('button', { name: '保存到已安装…' }).click();
  const review = page.getByRole('dialog', { name: '保存到已安装：docs-flow' });
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await review.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('已保存 docs-flow，新领的工单按它运行')).toBeVisible();
  expect(bodies.filter(item => item.path.endsWith('/save')).map(item => item.body)).toEqual([
    { rev: 3, contentHash: 'sha256:hash-3', reviewHash: 'review-3' }]);
  await expect(title(page)).toHaveText('docs-flow');
});

test('an edited factory lane shows its state; 换成出厂版本 shows the diff first, a waiting factory version offers 保留我的, and only the owner\'s own lane is removed', async ({ page }, info) => {
  const { bodies, installed } = await fakeHost(page, { states: { micro: 'modified', integrate: 'update', epic: 'retired' } });
  installed.get('micro')!.files = { 'workflow.yaml': 'name: micro\n# mine\n', 'README.md': '# micro\n' };
  await page.goto(url);
  await expect(group(page, '内置工作流').getByRole('button', { name: /^micro/ })).toContainText('已修改');
  await expect(group(page, '内置工作流').getByRole('button', { name: /^integrate/ })).toContainText('出厂版本有更新');
  await expect(group(page, '内置工作流').getByRole('button', { name: /^epic/ })).toContainText('已不随主机发布');
  // An edited factory lane: restored from its detail after its diff is shown; never removed.
  await group(page, '内置工作流').getByRole('button', { name: /^micro/ }).click();
  await expect(detail(page)).toContainText('已安装 · 已修改');
  await expect(detail(page).getByRole('button', { name: /^(删除…|保留我的)$/ })).toHaveCount(0);
  await detail(page).getByRole('button', { name: '换成出厂版本…' }).click();
  const restore = page.getByRole('dialog', { name: '换成出厂版本：micro' });
  await expect(restore.getByRole('region', { name: '与出厂版本的差异' }).locator('summary code')).toHaveText(['workflow.yaml']);
  await page.screenshot({ path: info.outputPath('wf-factory-restore-1440.png') });
  await restore.getByRole('button', { name: '换成出厂版本', exact: true }).click();
  await expect(restore).toBeHidden();
  await expect(toastText(page)).toHaveText('已把 micro 换成出厂版本');
  await expect(group(page, '内置工作流').getByRole('button', { name: /^micro/ })).toContainText('出厂');
  // A newer factory version waits beside the owner's edit: kept, it is no longer offered.
  await group(page, '内置工作流').getByRole('button', { name: /^integrate/ }).click();
  await expect(detail(page).getByRole('note').filter({ hasText: '主机升级后带来了新的出厂版本' })).toBeVisible();
  await detail(page).getByRole('button', { name: '保留我的' }).click();
  await page.getByRole('dialog', { name: '保留我的：integrate' }).getByRole('button', { name: '保留我的', exact: true }).click();
  await expect(group(page, '内置工作流').getByRole('button', { name: /^integrate/ })).toContainText('已修改');
  // A factory lane the release no longer ships, and the owner's own lane: removed after a confirmation.
  await group(page, '内置工作流').getByRole('button', { name: /^epic/ }).click();
  await detail(page).getByRole('button', { name: '删除…' }).click();
  await page.getByRole('dialog', { name: '删除工作流：epic' }).getByRole('button', { name: '删除工作流', exact: true }).click();
  await expect(names(page, '内置工作流')).toHaveText(['develop', 'integrate', 'micro', 'release']);
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '删除…' }).click();
  const remove = page.getByRole('dialog', { name: '删除工作流：team-review' });
  await expect(remove).toContainText('绑定它、还没领取的工单会停在队列里');
  await remove.getByRole('button', { name: '删除工作流', exact: true }).click();
  await expect(toastText(page).filter({ hasText: '已删除 team-review' })).toBeVisible();
  await expect(names(page, '已安装')).toHaveText(['broken', 'notes', 'release']);
  await expect(detail(page)).toHaveCount(0);
  expect(bodies.filter(item => item.path.startsWith('/api/workflows/')).map(item => `${item.method} ${item.path}`)).toEqual([
    'POST /api/workflows/micro/factory', 'POST /api/workflows/integrate/keep', 'DELETE /api/workflows/epic', 'DELETE /api/workflows/team-review']);
});

test('a host running a development checkout\'s lanes saves, restores and removes nothing from the page', async ({ page }) => {
  await fakeHost(page, { devCheckout: true, existingDraft: true });
  await page.goto(url);
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await expect(detail(page)).toContainText('已安装 · 只读');
  await expect(detail(page).getByRole('button', { name: /^(编辑|删除…|换成出厂版本…|保留我的)$/ })).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '复制', exact: true })).toBeVisible();
  await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
  await expect(editor(page).getByRole('button', { name: '保存到已安装…' })).toBeDisabled();
  await expect(editor(page).getByRole('note').filter({ hasText: '开发检出' })).toHaveText('这台主机的工作流来自开发检出，不能在页面保存。');
});


test('without a signed-in host or a workspace the page says what is needed', async ({ page }) => {
  await fakeHost(page);
  await page.goto(`${url}?blocked=${encodeURIComponent('请先登录主机。')}`);
  await expect(page.getByText('请先登录主机。')).toBeVisible();
  await page.goto(`${url}?empty=1`);
  await expect(page.getByText('尚未添加工作空间', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '添加工作空间' })).toBeVisible();
});


// A lane analysis record as the station answers it (execution lane_analysis.ts), counted by hand: five tickets, three
// reworked by review, one parked when its rework ran out.
const block = (tickets: number, firstPass: number | null) => ({ tickets, final: { done: tickets - 1, parked: 1, failed: 0 },
  parked: { tickets: 1, by_kind: [{ kind: 'rework_exhausted', count: 1, tickets: ['polyforge#4'] }] }, failed: { tickets: 0, by_kind: [] },
  first_pass: { yes: 2, no: 3, unknown: 0, rate: firstPass }, rework: { '0': 2, '1': 1, '2': 2, '3+': 0, exhausted: 1 },
  step_failures: [{ step: 'build', count: 2, tickets: ['polyforge#3', 'polyforge#5'] }],
  durations: [{ step: 'build', n: 8, median_s: 1500, p90_s: 2700 }, { step: 'review', n: 8, median_s: 240, p90_s: 400 }],
  tokens: { tickets_known: tickets, total: { input: 10, cache_read: 0, cache_write: 0, output: 52000 } } });
const findingsOf = [
  { id: 'F1', kind: 'parked', key: 'rework_exhausted', count: 1, tickets: ['polyforge#4'], metric: 'park_rate', text: '1 张票搁置，原因：返工次数用完' },
  { id: 'F2', kind: 'rewind', key: 'review→build', count: 5, tickets: ['polyforge#2', 'polyforge#3', 'polyforge#4'], metric: 'rework_rounds',
    text: 'review 退回 build 5 次，涉及 3 张票' },
];
const suggestionsOf = [
  { finding: 'F2', problem: 'review 反复退回 build', change: '在 build 的说明里加一份交付前自查清单', metric: 'rework_rounds', expected: '返工轮数下降',
    evidence: { kind: 'rewind', key: 'review→build', count: 5, tickets: ['polyforge#2', 'polyforge#3', 'polyforge#4'] } },
  { finding: 'F1', problem: '返工次数用完后搁置', change: '把 max_rewinds 从 2 调到 3', metric: 'park_rate', expected: '',
    evidence: { kind: 'parked', key: 'rework_exhausted', count: 1, tickets: ['polyforge#4'] } },
];
const analysisOf = (over: Json = {}) => ({ id: 'la_00000000000000a1', project: 'polyforge', lane: 'team-review', version: null, all_projects: false,
  since: '2026-09-08T00:00:00Z', until: '2026-12-07T00:00:00Z', created_at: '2026-12-07T00:00:00Z', state: 'done', verdict: 'ask', rows: 9, skipped: 0,
  truncated: false, stats: { tickets: 5, versions: ['v1', 'v2'], overall: block(5, 0.4), by_version: { v1: block(3, 0), v2: block(2, 1) } },
  findings: findingsOf, task_id: 'task_1', suggestions: suggestionsOf, dropped: 1, error: '', ...over });
const analysisDialog = (page: Page, lane: string) => page.getByRole('dialog', { name: `分析 ${lane}` });

test('分析 an installed lane: its statistics, versions, findings and the suggestions that stand on them; 改进 edits it with the chosen ones', async ({ page }, info) => {
  const { bodies } = await fakeHost(page, { analyses: { starts: [analysisOf({ state: 'running', suggestions: [], dropped: 0 })], then: { state: 'done', suggestions: suggestionsOf, dropped: 1 } } });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'team-review');
  await expect(dialog.getByText('这条工作流还没有分析过。')).toBeVisible();
  await dialog.getByRole('button', { name: '开始分析' }).click();
  expect(bodies.filter(item => item.path === '/api/workflow-analyses').map(item => ({ ...item.body, since: typeof item.body.since }))).toEqual([
    { workspace: home, profile: 'public', project: 'polyforge', lane: 'team-review', since: 'string' }]);
  // Running, then read again until its task ended.
  await expect(dialog.getByText('改进意见（2）')).toBeVisible();
  await expect(dialog.getByRole('region', { name: '运行统计' })).toContainText('首轮审查通过率40%');
  await expect(dialog.getByRole('region', { name: '版本对比' }).locator('tbody tr')).toHaveText([/v1.*3.*0%/, /v2.*2.*100%/]);
  await expect(dialog.locator('[data-finding="F2"]')).toContainText('review 退回 build 5 次，涉及 3 张票工单：polyforge#2、polyforge#3、polyforge#4');
  await expect(dialog.locator('[data-suggestion="F2"]')).toContainText('证据：polyforge#2、polyforge#3、polyforge#4，共 5 次（F2）');
  await expect(dialog.getByText('另有 1 条意见没有对应的发现，已略去。')).toBeVisible();
  await page.screenshot({ path: info.outputPath('analysis-1440.png') });
  // One of the two chosen; 改进 edits the installed lane under its own name.
  await dialog.locator('[data-suggestion="F1"]').getByRole('checkbox').uncheck();
  await dialog.getByRole('button', { name: '改进（1 条）' }).click();
  const create = page.getByRole('dialog', { name: '改进工作流' });
  await expect(create.getByRole('textbox', { name: '名称' })).toHaveValue('team-review');
  await expect(create.getByRole('combobox', { name: '起点' })).toHaveValue('builtin:team-review');
  await expect(create.getByRole('note')).toContainText('改进已安装的 team-review：保存后替换它');
  await create.getByRole('button', { name: '新建草稿' }).click();
  // The editor opens with its conversation, the suggestion waiting in the composer.
  const composer = page.getByRole('textbox', { name: '对话输入框' });
  await expect(composer).toHaveValue(/^请按下面 1 条改进意见修改工作流 team-review。/);
  await expect(composer).toHaveValue(/证据：polyforge#2、polyforge#3、polyforge#4，共 5 次（发现 F2）\n   建议改动：在 build 的说明里加一份交付前自查清单/);
  await expect(composer).not.toHaveValue(/max_rewinds/);
});

test('分析 opens with the latest analysis\'s own choices — all projects, its window, its version — and another project with its own or the defaults', async ({ page }, info) => {
  await fakeHost(page, { projects: ['polyforge', 'sandbox', 'web'], analyses: { starts: [], existing: [
    analysisOf({ all_projects: true, version: 'v2', since: '2026-11-07T00:00:00Z' }),
    analysisOf({ id: 'la_00000000000000b2', project: 'sandbox', since: '2026-06-10T00:00:00Z' })] } });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'team-review');
  const all = dialog.getByRole('checkbox', { name: '包括这个 AIHub 上我能读的所有项目' });
  const days = dialog.getByRole('combobox', { name: '时间' });
  const version = dialog.getByRole('combobox', { name: '版本' });
  const choices = async (checked: boolean, window: string, picked: string) => {
    await expect(all).toBeChecked({ checked });
    await expect(days).toHaveValue(window);
    await expect(version).toHaveValue(picked);
  };
  // Run over all readable projects, the last 30 days, v2: the choices say so, as the result line does.
  await expect(dialog.locator('[data-analysis]')).toContainText('版本 v2 · 2026-11-07 至 2026-12-07 · 所有可读项目');
  await choices(true, '30', 'v2');
  await page.screenshot({ path: info.outputPath('analysis-choices-1440.png') });
  // The owner may change them before 重新分析; another project reads its own latest.
  await all.uncheck();
  await days.selectOption('90');
  await dialog.getByRole('combobox', { name: '项目' }).selectOption({ label: 'sandbox' });
  await expect(dialog.locator('[data-analysis]')).toContainText('2026-06-10 至 2026-12-07 · 项目 sandbox');
  await choices(false, '180', '');
  // A project never analyzed: the defaults.
  await dialog.getByRole('combobox', { name: '项目' }).selectOption({ label: 'web' });
  await expect(dialog.getByText('这条工作流还没有分析过。')).toBeVisible();
  await choices(false, '90', '');
  await dialog.getByRole('combobox', { name: '项目' }).selectOption({ label: 'polyforge' });
  await choices(true, '30', 'v2');
});

test.describe('on a phone, the latest analysis\'s choices', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });

  test('read with it, nothing to change', async ({ page }, info) => {
    await fakeHost(page, { analyses: { starts: [], existing: [analysisOf({ all_projects: true })] } });
    await page.goto(url);
    await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
    await detail(page).getByRole('button', { name: '分析' }).click();
    const dialog = analysisDialog(page, 'team-review');
    await expect(dialog.locator('[data-analysis]')).toContainText('所有可读项目');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('analysis-choices-390.png'), fullPage: true });
  });
});

test('分析 says when there is nothing to improve, and too few tickets', async ({ page }) => {
  await fakeHost(page, { analyses: { starts: [analysisOf({ lane: 'develop', verdict: 'none', findings: [], suggestions: [], task_id: null, dropped: 0 }),
    analysisOf({ id: 'la_00000000000000a2', verdict: 'insufficient', findings: [], suggestions: [], task_id: null, dropped: 0,
      stats: { tickets: 2, versions: ['builtin'], overall: block(2, null), by_version: { builtin: block(2, null) } } })] } });
  await page.goto(url);
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'develop');
  await dialog.getByRole('button', { name: '开始分析' }).click();
  await expect(dialog.getByRole('status').filter({ hasText: '没有改进意见' })).toHaveText('没有改进意见：这段时间里没有发现反复出现的问题。');
  await expect(dialog.getByRole('button', { name: /^改进/ })).toHaveCount(0);
  await dialog.getByRole('button', { name: '重新分析' }).click();
  await expect(dialog.getByText('样本不足（2 张工单），没有改进意见。')).toBeVisible();
});

test.describe('on a phone, a lane\'s analysis', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });

  test('reads the latest one, with nothing to start or improve', async ({ page }) => {
    await fakeHost(page, { analyses: { starts: [], existing: [analysisOf()] } });
    await page.goto(url);
    await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
    await detail(page).getByRole('button', { name: '分析' }).click();
    const dialog = analysisDialog(page, 'team-review');
    await expect(dialog.getByText('改进意见（2）')).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^(开始分析|重新分析)$/ })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: /^改进/ })).toHaveCount(0);
    await expect(dialog.getByRole('checkbox', { name: /返工/ })).toHaveCount(0);
  });
});

test('改进 an installed lane where the host writes them edits it under its own name; a station that cannot read run summaries says why', async ({ page }) => {
  await fakeHost(page, { analyses: { starts: [analysisOf({ lane: 'develop' })] } });
  await page.goto(url);
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'develop');
  await dialog.getByRole('button', { name: '开始分析' }).click();
  await dialog.getByRole('button', { name: '改进（2 条）' }).click();
  const create = page.getByRole('dialog', { name: '改进工作流' });
  await expect(create.getByRole('textbox', { name: '名称' })).toHaveValue('develop');
  await expect(create.getByRole('combobox', { name: '起点' })).toHaveValue('builtin:develop');
  await expect(create.getByRole('note')).toContainText('改进已安装的 develop：保存后替换它，新领的工单按改进后的版本运行。');
  await create.getByRole('button', { name: '取消' }).click();
  // The next start finds an AIHub that keeps no run summaries.
  await detail(page).getByRole('button', { name: '分析' }).click();
  await dialog.getByRole('button', { name: '重新分析' }).click();
  await expect(dialog.getByRole('alert')).toContainText('没有开始分析：没有完成车道分析：DAEMON-503');
});

test.describe('in the whole page', () => {
  const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
  test.beforeEach(async ({ page, request }) => {
    expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack' } })).ok()).toBe(true);
    await page.goto('/');
  });

  test('the rail opens 工作流 under 工单 and 记忆, and the editor\'s conversation is the regular session component', async ({ page }) => {
    const { bodies } = await fakeHost(page, { onlyWorkflows: true, existingDraft: true, draftWorkspace: '/fixture/work' });
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    await expect(rail(page).locator('.shell-rail-links').getByRole('button')).toHaveText(['工单', '记忆', '工作流', 'AIHub']);
    const nav = rail(page).getByRole('button', { name: '工作流', exact: true });
    await nav.click();
    await expect(nav).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('navigation', { name: '面包屑' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: '工作流', exact: true })).toBeVisible();
    await expect(names(page, '内置工作流')).toHaveCount(5);
    await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
    await editor(page).getByRole('button', { name: '开始对话' }).click();
    // SessionPanel (SessionView.tsx) for the session the host made and keeps out of its session list (owner 12-04: dev.28
    // refused it as 「会话不在当前主机的列表中」 and kept reconnecting): the same history, rows and composer as a conversation.
    const chat = page.getByRole('region', { name: '工作流编辑对话' });
    const message = chat.getByRole('textbox', { name: '消息', exact: true });
    await expect(message).toBeVisible();
    await message.fill('把 review 的预算改成 45 分钟');
    await message.press('Enter');
    await expect(chat.getByText('把 review 的预算改成 45 分钟')).toBeVisible();
    await expect(chat.getByText('流式')).toBeVisible();
    await expect(chat.getByText('会话不在当前主机的列表中', { exact: false })).toHaveCount(0);
    await expect(chat.getByText('连接已断开', { exact: false })).toHaveCount(0);
    expect(bodies.find(item => item.path === '/api/sessions')?.body).toEqual({ kind: 'workflow-author', draftId: 'd000000000000001' });
    await expect(rail(page).getByText('把 review 的预算改成 45 分钟')).toHaveCount(0);
    // Leaving through the rail returns to the conversations; the rail's 工单 and 记忆 still work.
    await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
    await expect(nav).not.toHaveAttribute('aria-current', 'page');
  });

  const emitTo = (request: APIRequestContext, id: string) => (event: object) => request.post('/__fixture/emit', { data: { id, event } });
  let calls = 0;
  const patchCall = (emit: (event: object) => Promise<unknown>, id: string, toolName: string, args: object, text: string) => (async () => {
    const call = { toolCallId: id, toolName, toolKey: `00000000-0000-4000-8000-${String(900 + ++calls).padStart(12, '0')}` };
    await emit({ type: 'tool_execution_start', ...call, args });
    await emit({ type: 'tool_execution_end', ...call, isError: false, result: { content: [{ type: 'text', text }] } });
  })();
  /** A prompt starts a turn the fixture keeps running (until /__fixture/release): its stream carries the calls emitted then. */
  async function startTurn(region: ReturnType<Page['getByRole']>, text: string) {
    await region.getByRole('textbox', { name: '消息', exact: true }).fill(text);
    await region.getByRole('button', { name: '发送', exact: true }).click();
    await expect(region.locator('.session-state')).toHaveText('运行中');
  }

  test('the editor\'s conversation shows each AI patch as a card: what it changed, its diff and its steps on the DAG', async ({ page, request }, info) => {
    const { aiTurn } = await fakeHost(page, { onlyWorkflows: true, existingDraft: true, draftWorkspace: '/fixture/work' });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    await rail(page).getByRole('button', { name: '工作流', exact: true }).click();
    await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
    await editor(page).getByRole('button', { name: '开始对话' }).click();
    const chat = page.getByRole('region', { name: '工作流编辑对话' });
    // The draft's workflow-author session (the fixture host names it after the draft) runs a turn with the AI's patches.
    await startTurn(chat, '给每步加上预算，再加一个文档检查步骤');
    const emit = emitTo(request, 'author-d000000000000001');
    aiTurn();
    await patchCall(emit, 'p1', 'wf_apply_patch', { base_rev: 1, note: '补上每步预算', files: [{ path: 'workflow.yaml', op: 'replace', text: budgetYaml }] },
      'rev 1 → 2 ✓\nWFL-141 workflow.yaml:6 steps[1](review) — 回退区间重叠 [warning]');
    const cards = chat.locator('details[data-kind="workflow-patch"]');
    await expect(cards).toHaveCount(1);
    await expect(cards.first().locator('.session-tool-label')).toHaveText('补丁 rev 1 → 2');
    await expect(cards.first().locator('.session-tool-preview')).toHaveText('build：预算 · review：预算 · 工作流：自动回退上限 · 1 个文件');
    // The editor heard the call end and read the draft again.
    await expect(editor(page).locator('.wf-editor-status')).toHaveText('✓ rev 2 已校验');
    await cards.first().locator('summary').click();
    await expect(cards.first()).toContainText('说明：补上每步预算');
    await expect(cards.first().getByRole('list', { name: '改动的步骤' })).toContainText('build改了 预算');
    await expect(cards.first().getByRole('list', { name: '校验提示' })).toContainText('WFL-141');
    const diff = cards.first().getByRole('region', { name: 'rev 1 → 2 的改动' });
    await expect(diff.locator('summary code')).toHaveText(['workflow.yaml']);
    await expect(diff.getByLabel('workflow.yaml 的改动').locator('[data-kind="add"]').first()).toHaveText('+    budget: {wall_minutes: 60}');
    await cards.first().getByRole('button', { name: '在步骤图中查看 review' }).click();
    await expect(editor(page).getByRole('region', { name: '步骤 review 检查器' })).toBeVisible();

    aiTurn();
    await patchCall(emit, 'p2', 'wf_apply_patch', { base_rev: 2, note: '加 docs-check 步骤与 lint 脚本',
      files: [{ path: 'workflow.yaml', op: 'replace', text: docsYaml }, { path: 'scripts/lint.py', op: 'create', text: lintPy }] }, 'rev 2 → 3 ✓');
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(1).locator('.session-tool-preview')).toHaveText('新增 docs-check · 3 个文件');
    await expect(editor(page).getByRole('heading', { name: /^docs-flow/ })).toContainText('草稿 rev 3');
    await cards.nth(1).locator('summary').click();
    await cards.nth(1).getByRole('button', { name: '在步骤图中查看 docs-check' }).click();
    await expect(editor(page).getByRole('region', { name: '步骤 docs-check 检查器' })).toBeVisible();
    // A refused patch: the rev stayed, and why.
    await patchCall(emit, 'p3', 'wf_apply_patch', { base_rev: 3, note: '加 epic 键', files: [{ path: 'workflow.yaml', op: 'edit' }] },
      '被拒（rev 仍为 3）：1 个错误\nWFL-190 workflow.yaml:2 epic — 自定义工作流不能是 epic 类');
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(2).locator('.session-tool-label')).toHaveText('补丁被拒 · rev 仍为 3');
    await expect(cards.nth(2)).toHaveAttribute('data-state', 'error');
    await expect(cards.nth(2).locator('.session-tool-preview')).toHaveText('WFL-190 workflow.yaml:2 epic — 自定义工作流不能是 epic 类');
    // A call that is no patch keeps the session's own card.
    await patchCall(emit, 'v1', 'wf_validate', {}, 'rev 3：校验通过');
    await expect(chat.locator('details.session-tool:not([data-kind="workflow-patch"])').filter({ hasText: 'wf_validate' })).toHaveCount(1);
    await page.screenshot({ path: info.outputPath('wfedit-patch-cards-1280.png') });
    expect((await request.post('/__fixture/release', { data: { id: 'author-d000000000000001' } })).ok()).toBe(true);
  });

  test('a regular session shows a wf_* patch call as the regular tool card', async ({ page, request }) => {
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
    await startTurn(page.getByRole('main'), '看看这个补丁');
    const emit = emitTo(request, 'seed-pi');
    await patchCall(emit, 'p1', 'wf_apply_patch', { base_rev: 1, note: 'n', files: [] }, 'rev 1 → 2 ✓');
    const thread = page.getByRole('region', { name: '会话历史' });
    await expect(thread.locator('details.session-tool').filter({ hasText: 'wf_apply_patch' })).toHaveCount(1);
    await expect(thread.locator('details[data-kind="workflow-patch"]')).toHaveCount(0);
    expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  });

  test('unsent text in the editor\'s conversation stays when the editor is left and opened again, as in a conversation tab', async ({ page }) => {
    await fakeHost(page, { onlyWorkflows: true, existingDraft: true, draftWorkspace: '/fixture/work' });
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    const nav = rail(page).getByRole('button', { name: '工作流', exact: true });
    await nav.click();
    await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
    await editor(page).getByRole('button', { name: '开始对话' }).click();
    const message = page.getByRole('region', { name: '工作流编辑对话' }).getByRole('textbox', { name: '消息', exact: true });
    await message.fill('把 review 的预算改成 45 分钟');
    // Back to the list and into the draft again: the draft's conversation opens with the text.
    await editor(page).getByRole('button', { name: '返回列表' }).click();
    await expect(message).toHaveCount(0);
    await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
    await expect(message).toHaveValue('把 review 的预算改成 45 分钟');
    // Away through the rail (the page unmounts) and back.
    await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
    await expect(message).toHaveCount(0);
    await nav.click();
    await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
    await expect(message).toHaveValue('把 review 的预算改成 45 分钟');
  });

  test('改进 opens the editor\'s conversation with the chosen suggestions in its composer, once', async ({ page }) => {
    await fakeHost(page, { onlyWorkflows: true, hubWorkspace: '/fixture/work', analyses: { starts: [analysisOf({ lane: 'develop' })] } });
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    await rail(page).getByRole('button', { name: '工作流', exact: true }).click();
    await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
    await detail(page).getByRole('button', { name: '分析' }).click();
    await analysisDialog(page, 'develop').getByRole('button', { name: '开始分析' }).click();
    await analysisDialog(page, 'develop').getByRole('button', { name: '改进（2 条）' }).click();
    await page.getByRole('dialog', { name: '改进工作流' }).getByRole('button', { name: '新建草稿' }).click();
    const message = page.getByRole('region', { name: '工作流编辑对话' }).getByRole('textbox', { name: '消息', exact: true });
    await expect(message).toHaveValue(/^请按下面 2 条改进意见修改工作流 develop。/);
    // Cleared by the owner, it stays cleared when the draft opens again.
    await message.fill('');
    await editor(page).getByRole('button', { name: '返回列表' }).click();
    await group(page, '草稿').getByRole('button', { name: /^develop/ }).click();
    await expect(message).toHaveValue('');
  });
});
