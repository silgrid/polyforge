// carries: apps/client/src/renderer/WorkflowsView.tsx, apps/client/src/renderer/App.tsx, apps/client/src/renderer/workflow-client.ts, apps/client/src/renderer/workflow-dag.tsx, apps/client/src/renderer/workflow-detail.tsx, apps/client/src/renderer/workflow-editor.tsx, apps/client/src/renderer/workflow-parts.tsx, apps/client/src/renderer/workflow-publish.tsx, apps/client/src/renderer/workflow-model.ts, apps/client/src/renderer/workflow-view.css, apps/client/src/renderer/workflow-history.tsx, apps/client/src/renderer/workflow-patch.tsx, apps/client/src/renderer/SessionTools.tsx
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { join } from 'node:path';
import { viteHarness } from './vite-harness.ts';

// The host's 工作流 routes as workstation/service/workflows.ts answers them (lanes/D26-dist/WFS/interface.md), the lane
// documents as `pf workflows show / simulate` print them (lanes/D26-dist/WFG/interface.md), held in memory per test.
const home = '/workspace/polyforge';
type Json = Record<string, unknown>;
type StepIn = { id: string } & Json;

function step(input: StepIn, index: number) {
  return {
    index, gate: false, on_fail: '', waivable: false, skippable: false, rewind_only: false, protected_stop: false, human_mergeable: false,
    model_tier: '', model_candidates: [], tier_candidates: [], budget: { wall_minutes: 0, tool_minutes: 0 }, resources: { admission: '', locks: [] },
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
    defaults: { model_candidates: [], tiers: {}, effective: {} }, steps: steps.map(step), files: [], ...extra,
  };
}

const developSteps: StepIn[] = [
  { id: 'build', model_tier: 'standard', budget: { wall_minutes: 60, tool_minutes: 0 }, host_effective: { models: ['pi:gw/sol'], from: 'step_tiers.standard' },
    skill: { name: 'build', description: '构建', file: '/release/workflows/_shared/skills/build.md', from: 'shared', commands: [] } },
  { id: 'review', gate: true, on_fail: 'build', model_tier: 'strong', host_effective: { models: ['pi:example-gateway/model-a'], from: 'bundle' } },
  { id: 'sync' },
  { id: 'verification', gate: true, on_fail: 'sync' },
  { id: 'publish', protected_stop: true },
  { id: 'merge', human_mergeable: true, resources: { admission: '', locks: ['merge'] } },
];
const lanes: Record<string, ReturnType<typeof show>> = {
  develop: show('develop', 'builtin', developSteps, { description: '普通开发：构建、审查、同步、验证、发布、合并', max_rewinds: 3,
    landing_lock: { enter: 'sync', exit: 'merge' } }),
  epic: show('epic', 'builtin', [{ id: 'plan' }, { id: 'children' }], { epic: true }),
  integrate: show('integrate', 'builtin', [{ id: 'collect' }, { id: 'repair', rewind_only: true }, { id: 'review', rewind_only: true },
    { id: 'full-gate', gate: true, on_fail: 'repair' }, { id: 'close' }], { description: '集成', max_rewinds: 2 }),
  micro: show('micro', 'builtin', [{ id: 'fix' }, { id: 'evidence', gate: true, on_fail: 'fix' }], { description: '微改' }),
  release: show('release', 'builtin', [{ id: 'cut' }, { id: 'ship', protected_stop: true }], { description: '发布' }),
  notes: show('notes', 'workspace', [{ id: 'draft', budget: { wall_minutes: 20, tool_minutes: 0 }, definition: { file: '/x/notes/steps/draft.md', from: 'lane' } },
    { id: 'check', gate: true, on_fail: 'draft', budget: { wall_minutes: 10, tool_minutes: 0 }, definition: { file: '/x/notes/steps/check.md', from: 'lane' } }],
  { description: '起草并核对一篇笔记', max_rewinds: 2 }),
  // A lane pf cannot load: show answers its errors and no steps (WFG handoff).
  broken: show('broken', 'workspace', [], { ok: false, description: '缺定义',
    errors: [{ code: 'WFC-190', file: '/workspace/polyforge/.polyforge/workflows/broken/workflow.yaml', line: 3, path: 'steps[0](lint)', message: 'step lint has no definition' }] }),
};

const row = (name: string, source: string, extra: Json = {}) => ({ name, source, description: String(lanes[name]?.description ?? ''),
  steps: lanes[name]?.steps.length ?? 2, stepIds: lanes[name]?.steps.map(step => step.id) ?? [], ok: true, errors: 0, shadowed: false,
  version: null, drafts: [] as string[], ...extra });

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
  { name: 'auto:all-green', file: '', auto: 'all-green', ok: true, error: '', final: 'completed', steps: ['build', 'review', 'docs-check'], asks: 0, rewinds: 0,
    expect: null, mismatches: [], timeline: [
      { seq: 1, kind: 'step_start', step: 'build', round: 1, resume: false }, { seq: 2, kind: 'handoff', step: 'build', status: 'done' },
      { seq: 3, kind: 'step_start', step: 'review', round: 1, resume: false }, { seq: 4, kind: 'handoff', step: 'review', status: 'done' },
      { seq: 5, kind: 'step_start', step: 'docs-check', round: 1, resume: false }, { seq: 6, kind: 'handoff', step: 'docs-check', status: 'done' },
      { seq: 7, kind: 'wrap', step: '', status: 'completed' }] },
  { name: 'auto:gate-fail:review', file: '', auto: 'gate-fail', ok: true, error: '', final: 'completed', steps: ['build', 'review', 'build', 'review', 'docs-check'],
    asks: 0, rewinds: 1, expect: null, mismatches: [], timeline: [
      { seq: 1, kind: 'step_start', step: 'build', round: 1, resume: false }, { seq: 2, kind: 'handoff', step: 'build', status: 'done' },
      { seq: 3, kind: 'step_start', step: 'review', round: 1, resume: false }, { seq: 4, kind: 'handoff', step: 'review', status: 'fail', summary: 'tests red' },
      { seq: 5, kind: 'rewind', step: 'review', target: 'build', count: 1, max: 3, class: 'charged' },
      { seq: 6, kind: 'step_start', step: 'build', round: 2, resume: true }, { seq: 7, kind: 'handoff', step: 'build', status: 'done' },
      { seq: 8, kind: 'step_start', step: 'review', round: 2, resume: false }, { seq: 9, kind: 'handoff', step: 'review', status: 'done' },
      { seq: 10, kind: 'step_start', step: 'docs-check', round: 1, resume: false }, { seq: 11, kind: 'handoff', step: 'docs-check', status: 'done' },
      { seq: 12, kind: 'wrap', step: '', status: 'completed' }] },
  { name: 'happy', file: '/d/tests/happy.yaml', auto: '', ok: false, error: '', final: 'awaiting_owner', steps: ['build', 'review'], asks: 1, rewinds: 0,
    expect: { final: 'completed' }, mismatches: ['final: want completed, got awaiting_owner'], timeline: [
      { seq: 1, kind: 'step_start', step: 'build', round: 1, resume: false }, { seq: 2, kind: 'handoff', step: 'build', status: 'done' },
      { seq: 3, kind: 'step_start', step: 'review', round: 1, resume: false },
      { seq: 4, kind: 'ask', step: 'review', who: 'owner', why: '用哪种版式？' }, { seq: 5, kind: 'stop', step: 'review', status: 'awaiting_owner' }] },
] });

type Options = {
  /** The first publish answers stale-preview (a script changed after the preview was read). */
  staleOnce?: boolean;
  /** The next AI turn is refused (an epic key, WFL-190). */
  rejectAi?: boolean;
  /** The first draft delete answers session-busy. */
  busyOnce?: boolean;
  /** The first lane delete answers stale-preview (the queued work item finished meanwhile). */
  staleDelete?: boolean;
  /** A draft of develop exists already (id d000000000000001), in this workspace (default the fixture's polyforge). */
  existingDraft?: boolean;
  draftWorkspace?: string;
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
};
type Held = 'create' | 'deletePreview' | 'delete' | 'publishPreview' | 'publish' | 'discard';

async function fakeHost(page: Page, options: Options = {}) {
  const requests: string[] = [];
  const bodies: { path: string; method: string; body: Json }[] = [];
  const custom: Record<string, ReturnType<typeof row>[]> = { [home]: [row('broken', 'workspace', { ok: false, errors: 2, description: '缺定义' }),
    row('notes', 'workspace', { version: 2 }), row('release', 'workspace', { shadowed: true, description: '与内置同名' })], '/workspace/web': [] };
  // publishedRev: the rev whose content the workspace's lane holds (the copied rev 1 of a published lane, or the last one
  // published), so the host's DraftRow.matchesPublished.
  type DraftState = { id: string; lane: string; workspace: string; editing: boolean; publishedVersion: number | null; revs: Rev[];
    rejected: Json | null; sessionId: string | null; turns: number; publishedRev: number | null; restoredFrom?: number };
  // The host's history of each custom lane (WFS §1.3), newest last here: notes was published twice, v2 is what runs.
  type Version = { version: number; at: number; files: Record<string, string>; draftId?: string; rev?: number; deleted?: true };
  const notesV2 = { 'workflow.yaml': 'name: notes\nsteps:\n  - id: draft\n  - id: check\n', 'README.md': '# notes\n\n起草并核对。\n',
    'steps/draft.md': '# draft\n', 'steps/check.md': '# check\n' };
  const history: Record<string, Version[]> = { notes: [
    { version: 1, at: Date.UTC(2026, 11, 1, 9), files: { 'workflow.yaml': 'name: notes\nsteps:\n  - id: draft\n', 'README.md': '# notes\n',
      'steps/draft.md': '# draft\n' }, draftId: 'd00000000000000a', rev: 2 },
    { version: 2, at: Date.UTC(2026, 11, 2, 9), files: notesV2, draftId: 'd00000000000000a', rev: 5 },
  ] };
  /** What a workspace lane holds now: its last history version, unless deleted since. */
  const running = (lane: string) => { const last = history[lane]?.at(-1); return last && !last.deleted ? last : undefined; };
  const drafts = new Map<string, DraftState>();
  let nextDraft = 1;
  let staleOnce = options.staleOnce ?? false;
  let busyOnce = options.busyOnce ?? false;
  let staleDelete = options.staleDelete ?? false;
  let rejectAi = options.rejectAi ?? false;
  const newDraft = (lane: string, workspace: string, from: Json): DraftState => {
    const id = `d${String(nextDraft++).padStart(15, '0')}`;
    const blank = from.source === 'blank';
    const restored = from.source === 'history' ? history[lane]?.find(item => item.version === from.version) : undefined;
    const editing = from.source === 'workspace' || Boolean(restored && running(lane));
    const files: Record<string, string> = blank ? { 'workflow.yaml': `name: ${lane}\nsteps:\n  - id: work\n    budget: {wall_minutes: 30}\n`, 'steps/work.md': '# work\n', 'README.md': `# ${lane}\n` }
      : restored ? restored.files : editing ? notesV2 : { 'workflow.yaml': importYaml, 'README.md': '# docs-flow\n\n复制自 develop。\n' };
    const state: DraftState = { id, lane, workspace, editing, publishedVersion: editing ? running(lane)?.version ?? null : null, rejected: null,
      sessionId: null, turns: 0, publishedRev: editing && !restored ? 1 : null, ...(restored ? { restoredFrom: restored.version } : {}), revs: [{
      rev: 1, author: 'import', note: '', files, review: [], simulate: null,
      findings: blank || editing || restored ? [] : [budgetError('build', 5), budgetError('review', 6)],
      show: blank ? show(lane, 'workspace', [{ id: 'work', budget: { wall_minutes: 30, tool_minutes: 0 } }])
        : restored ? show(lane, 'workspace', (restored.files['workflow.yaml'].match(/id: [a-z-]+/g) ?? []).map(item => ({ id: item.slice(4) })))
          : editing ? lanes.notes : show(lane, 'workspace', flowSteps(false).map(item => ({ ...item, budget: { wall_minutes: 0, tool_minutes: 0 } }))),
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
      base: draft.restoredFrom ? { source: 'history', lane: draft.lane, version: draft.restoredFrom }
        : draft.editing ? { source: 'workspace', lane: draft.lane, contentHash: 'c0' } : { source: 'builtin', lane: 'develop' } },
    rev: { rev: rev.rev, author: rev.author, note: rev.note, at: Date.UTC(2026, 11, 3, 10, rev.rev), contentHash: `hash-${rev.rev}`, ok: revOk(rev),
      errors: rev.findings.filter(item => item.severity === 'error').length, warnings: rev.findings.filter(item => item.severity === 'warning').length,
      files: Object.entries(rev.files).map(([path, text]) => ({ path, kind: 'workflow', size: text.length, sha256: 'x', text })),
      findings: rev.findings, review: rev.review, simulate: rev.simulate, simulatedAt: rev.simulate ? 3 : null, show: rev.show },
    revs: draft.revs.map(item => ({ rev: item.rev, author: item.author, note: item.note, at: Date.UTC(2026, 11, 3, 10, item.rev), contentHash: `hash-${item.rev}`,
      ok: revOk(item), errors: item.findings.filter(finding => finding.severity === 'error').length, warnings: 0 })),
    rejected: draft.rejected, published: draft.publishedVersion ? { contentHash: 'c0', version: draft.publishedVersion } : null, sessionId: draft.sessionId,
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
      return [{ path, status: a === undefined ? 'added' : b === undefined ? 'removed' : 'modified', before: a ?? null, after: b ?? null, patch,
        added: now.filter(line => !old.includes(line)).length, removed: old.filter(line => !now.includes(line)).length }];
    });
  const preview = (draft: DraftState, reviewHash = `review-${head(draft).rev}`) => {
    const rev = head(draft);
    return { draftId: draft.id, lane: draft.lane, workspace: draft.workspace, rev: rev.rev, contentHash: `hash-${rev.rev}`, ok: revOk(rev),
      refusal: revOk(rev) ? null : '校验未通过', findings: rev.findings,
      review: rev.review.map(item => item.kind === 'script' ? { ...item, text: rev.files[item.path as string] } : item), reviewHash,
      target: { exists: draft.editing, contentHash: draft.editing ? 'c0' : null, version: draft.publishedVersion, editing: draft.editing },
      diff: diff(draft.editing ? { 'workflow.yaml': 'name: notes\n' } : {}, rev.files), workItems: [], queueIssues: [] };
  };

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
    if (options.onlyWorkflows && !/^\/api\/(workflows|workflow-drafts)(\/|$)/.test(pathname)) {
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
    if (pathname === '/api/workflows' && method === 'GET') {
      return send({ workspace, workflowsDir: '/release/workflows', builtin: ['develop', 'epic', 'integrate', 'micro', 'release'].map(name => row(name, 'builtin')),
        // By name, as the host lists them.
        custom: [...custom[workspace] ?? []].sort((a, b) => a.name.localeCompare(b.name)).map(item => ({ ...item, drafts: [...drafts.values()].filter(draft => draft.workspace === workspace && draft.lane === item.name).map(draft => draft.id) })),
        drafts: [...drafts.values()].filter(draft => draft.workspace === workspace).map(draft => ({ id: draft.id, lane: draft.lane, head: head(draft).rev,
          ok: revOk(head(draft)), updatedAt: 2, base: draft.editing ? { source: 'workspace', lane: draft.lane, contentHash: 'c0' } : { source: 'builtin', lane: 'develop' },
          rejected: Boolean(draft.rejected), sessionId: draft.sessionId, matchesPublished: draft.publishedRev === head(draft).rev })),
        // A lane whose last history version is its delete, while none of its name runs (WFS §1.1 deleted).
        deleted: workspace === home ? Object.entries(history).flatMap(([name, versions]) => {
          const last = versions.at(-1);
          return last?.deleted && !custom[workspace]?.some(item => item.name === name) ? [{ name, version: last.version, at: last.at }] : [];
        }) : [] });
    }
    const historyMatch = pathname.match(/^\/api\/workflows\/([a-z0-9-]+)\/history(?:\/(\d+))?$/);
    if (historyMatch && method === 'GET') {
      const versions = history[historyMatch[1]] ?? [];
      const meta = (item: Version) => ({ version: item.version, contentHash: `v-${item.version}`, at: item.at,
        ...(item.draftId ? { draftId: item.draftId, rev: item.rev } : {}), ...(item.deleted ? { deleted: true } : {}) });
      if (!historyMatch[2]) return send({ lane: historyMatch[1], workspace, versions: [...versions].reverse().map(meta) });
      const item = versions.find(entry => entry.version === Number(historyMatch[2]));
      if (!item) return send({ error: '历史版本不存在。', code: 'not-found' }, 404);
      const now = running(historyMatch[1]);
      return send({ lane: historyMatch[1], workspace, version: meta(item), files: item.files,
        current: now ? { contentHash: `v-${now.version}`, version: now.version } : null,
        diff: diff(item.files, now?.files ?? {}).map(({ path, status, patch, added, removed }) => ({ path, status, patch, added, removed })) });
    }
    const laneMatch = pathname.match(/^\/api\/workflows\/([a-z0-9-]+)(\/delete)?$/);
    if (laneMatch && method === 'GET' && !laneMatch[2]) {
      const name = laneMatch[1];
      const known = custom[workspace]?.some(item => item.name === name) && name !== 'release' ? lanes[name] ?? show(name, 'workspace', developSteps.slice(0, 2)) : lanes[name];
      const lane = options.access && name === 'notes' && known ? withAccess(known, 'check', { files: 'read-only', deny: ['push'] }) as typeof known : known;
      if (!lane) return send({ error: `${name} 不在该工作空间的工作流里。`, code: 'not-found' }, 404);
      return send({ workspace, show: lane, version: custom[workspace]?.find(item => item.name === name)?.version ?? null,
        texts: { 'README.md': `# ${name}\n\n${String(lane.description || '工作流说明')}。\n`, 'workflow.yaml': `name: ${name}\n` },
        definitions: Object.fromEntries(lane.steps.map(item => [item.id, { from: item.definition.from, text: `# ${item.id}\n\n${item.id} 的步骤定义。\n` }])),
        skills: Object.fromEntries(lane.steps.flatMap(item => item.skill ? [[item.id, { name: (item.skill as Json).name, from: 'shared', text: '# build skill\n' }]] : [])) });
    }
    if (laneMatch && laneMatch[2] && method === 'GET') {
      if (await held('deletePreview')) return;
      return send({ lane: laneMatch[1], workspace, dir: `${workspace}/.polyforge/workflows/${laneMatch[1]}`, contentHash: 'c0', version: 2, expect: 'e1',
        workItems: [{ id: 'wi_9', slug: 'polyforge#9', project: 'polyforge', profile: 'public', status: 'queued', goal: '整理笔记' }],
        queueIssues: ['lab · sandbox：AIHub 未运行，读不到它的工单。'] });
    }
    if (laneMatch && method === 'DELETE') {
      if (await held('delete')) return;
      if (staleDelete) {
        staleDelete = false;
        return send({ error: '工作流或它的工单变了。', code: 'stale-preview', preview: { lane: laneMatch[1], workspace, dir: '', contentHash: 'c0', version: 2,
          expect: 'e2', workItems: [], queueIssues: [] } }, 409);
      }
      if (searchParams.get('expect') !== 'e2' && searchParams.get('expect') !== 'e1') return send({ error: 'bad expect', code: 'bad-request' }, 400);
      custom[workspace] = custom[workspace].filter(item => item.name !== laneMatch[1]);
      // The host keeps what it deleted as a history version.
      const kept = running(laneMatch[1]);
      const version = (history[laneMatch[1]]?.at(-1)?.version ?? 0) + 1;
      (history[laneMatch[1]] ??= []).push({ version, at: Date.UTC(2026, 11, 4, 9), files: kept?.files ?? { 'workflow.yaml': `name: ${laneMatch[1]}\n` }, deleted: true });
      return send({ ok: true, lane: laneMatch[1], workspace, version });
    }
    if (pathname === '/api/workflow-drafts' && method === 'POST') {
      if (await held('create')) return;
      const name = String(body.name);
      if (lanes[name]?.source === 'builtin') return send({ error: `${name} 与内置工作流同名。`, code: 'name-builtin' }, 409);
      const draft = newDraft(name, String(body.workspace), body.from as Json);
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
      const before = from === 'published' ? (draft.editing ? running(draft.lane)?.files ?? { 'workflow.yaml': 'name: notes\n' } : {}) : draft.revs[Number(from) - 1].files;
      const to = draft.revs[Number(searchParams.get('to') ?? head(draft).rev) - 1];
      return send({ from: from === 'published' ? 'published' : Number(from), to: to.rev, files: diff(before, to.files) });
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
    if (draft && draftMatch![2] === 'publish' && method === 'GET') {
      if (await held('publishPreview')) return;
      return send(preview(draft));
    }
    if (draft && draftMatch![2] === 'publish' && method === 'POST') {
      if (await held('publish')) return;
      if (staleOnce) {
        staleOnce = false;
        return send({ error: '预览已过期。', code: 'stale-preview', preview: preview(draft, `review-${head(draft).rev}b`) }, 409);
      }
      if (body.reviewHash !== `review-${head(draft).rev}b` && options.staleOnce) return send({ error: 'stale', code: 'stale-preview', preview: preview(draft) }, 409);
      const version = (history[draft.lane]?.at(-1)?.version ?? 0) + 1;
      (history[draft.lane] ??= []).push({ version, at: Date.UTC(2026, 11, 5, 9), files: head(draft).files, draftId: draft.id, rev: head(draft).rev });
      const rows = custom[draft.workspace] ??= [];
      const steps = (head(draft).show as { steps: unknown[] }).steps.length;
      const known = rows.find(item => item.name === draft.lane);
      if (known) Object.assign(known, { version, steps });
      else rows.push(row(draft.lane, 'workspace', { version, description: '文档流程', steps }));
      lanes[draft.lane] = head(draft).show as ReturnType<typeof show>;
      draft.publishedRev = head(draft).rev;
      draft.editing = true;
      draft.publishedVersion = version;
      return send({ ok: true, lane: draft.lane, workspace: draft.workspace, dir: '', version, contentHash: `hash-${head(draft).rev}` });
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
  return { requests, bodies, drafts, history, aiTurn };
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
const group = (page: Page, name: '内置工作流' | '自定义工作流' | '草稿') => list(page).getByRole('region', { name, exact: true });
const names = (page: Page, name: '内置工作流' | '自定义工作流' | '草稿') => group(page, name).locator('.wf-row strong');
const detail = (page: Page) => page.getByRole('region', { name: '工作流详情' });
const editor = (page: Page) => page.locator('section.wf-editor');
const title = (page: Page) => detail(page).locator('.wf-detail-head h2');

test('lists built-in, custom and draft workflows of the picked workspace with their state, and searches them', async ({ page }, info) => {
  const { requests } = await fakeHost(page);
  await page.goto(url);
  await expect(page.getByRole('heading', { name: '工作流', exact: true })).toBeVisible();
  await expect(names(page, '内置工作流')).toHaveText(['develop', 'epic', 'integrate', 'micro', 'release']);
  await expect(names(page, '自定义工作流')).toHaveText(['broken', 'notes', 'release']);
  await expect(group(page, '草稿')).toContainText('没有草稿');
  expect(requests).toContain(`GET /api/workflows?${new URLSearchParams({ workspace: home })}`);
  // Each row: its step count and what is wrong with it — a built-in of the same name hides it (WFC-122), or pf refuses it.
  await expect(group(page, '自定义工作流').getByRole('button', { name: /^release/ })).toContainText('被内置遮蔽');
  await expect(group(page, '自定义工作流').getByRole('button', { name: /^broken/ })).toContainText('校验失败 2');
  await expect(group(page, '内置工作流').getByRole('button', { name: /^develop/ })).toContainText('6 步');
  await expect(page.getByRole('button', { name: '新建自定义工作流' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('wfc-list-1440.png') });
  // The search matches names and descriptions here, in the lists read.
  const search = page.getByRole('searchbox', { name: '搜索工作流' });
  await search.fill('note');
  await expect(names(page, '自定义工作流')).toHaveText(['notes']);
  await expect(group(page, '内置工作流')).toContainText('没有匹配的内置工作流');
  await search.fill('');
  // A lane pf cannot load: its errors, and no DAG to draw.
  await group(page, '自定义工作流').getByRole('button', { name: /^broken/ }).click();
  await expect(detail(page).getByRole('status').filter({ hasText: '无法画出步骤图' })).toBeVisible();
  await expect(detail(page).getByRole('list', { name: 'broken 校验结果' })).toContainText('WFC-190step lint has no definitionworkflow.yaml · 第 3 行 · steps[0](lint)');
  await expect(detail(page).getByRole('region', { name: '步骤表' })).toHaveCount(0);
  await search.fill('审查');
  await expect(names(page, '内置工作流')).toHaveText(['develop']);
  // …and step ids: integrate's full-gate step.
  await search.fill('full-gate');
  await expect(names(page, '内置工作流')).toHaveText(['integrate']);
  await expect(group(page, '自定义工作流')).toContainText('没有匹配的自定义工作流');
  await search.fill('');
  // Another workspace: its own lanes (none here); the built-in ones stay.
  await page.getByRole('button', { name: '工作空间：polyforge' }).click();
  await page.getByRole('radio', { name: 'web' }).click();
  await expect(group(page, '自定义工作流')).toContainText('这个工作空间还没有自定义工作流');
  await expect(names(page, '内置工作流')).toHaveCount(5);
  expect(requests).toContain(`GET /api/workflows?${new URLSearchParams({ workspace: '/workspace/web' })}`);
});

test('a built-in workflow is read-only: its DAG, step table, documents and checks; copying it starts a custom draft', async ({ page }, info) => {
  const { bodies } = await fakeHost(page);
  await page.goto(url);
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await expect(title(page)).toHaveText('develop');
  await expect(detail(page)).toContainText('内置 · 只读');
  await expect(detail(page).getByRole('button', { name: '复制为自定义' })).toBeVisible();
  await expect(detail(page).getByRole('button', { name: /^(编辑|删除)$/ })).toHaveCount(0);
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
  // The landing lock's steps share a band; a person stops or merges at the marked steps.
  await expect(graph.locator('[data-landing]')).toHaveCount(4);
  await expect(graph.locator('[data-step="publish"]')).toContainText('人工确认点');
  await expect(graph.locator('[data-step="merge"]')).toContainText('可人工合并');
  // The step table: a skill from the built-in tree, the gate and its target, this host's model chain and where it comes from.
  const table = detail(page).getByRole('region', { name: '步骤表' });
  await expect(table.locator('tr[data-step="build"]')).toContainText('build内置 _shared');
  await expect(table.locator('tr[data-step="build"]')).toContainText('pi:gw/sol（主机能力档 standard）');
  await expect(table.locator('tr[data-step="review"]')).toContainText('门禁 · build');
  await expect(table.locator('tr[data-step="review"]')).toContainText('pi:example-gateway/model-a（工作流自带（bundle））');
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
  await detail(page).getByRole('button', { name: '复制为自定义' }).click();
  const dialog = page.getByRole('dialog', { name: '新建自定义工作流' });
  const name = dialog.getByRole('textbox', { name: '名称' });
  await expect(name).toHaveValue('develop-copy');
  await expect(dialog.getByRole('combobox', { name: '起点' })).toHaveValue('builtin:develop');
  // A built-in's name would never run (the built-in wins); the name rule is the host's.
  await name.fill('develop');
  await expect(dialog.getByText('与内置工作流同名', { exact: false })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '新建草稿' })).toBeDisabled();
  await name.fill('Docs Flow');
  await expect(dialog.getByText('名称须以小写字母开头', { exact: false })).toBeVisible();
  await name.fill('docs-flow');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).getByRole('heading', { name: /^docs-flow/ })).toBeVisible();
  expect(bodies.filter(item => item.path === '/api/workflow-drafts')).toEqual([{ path: '/api/workflow-drafts', method: 'POST',
    body: { workspace: home, name: 'docs-flow', from: { source: 'builtin', lane: 'develop' } } }]);
});

async function openCopy(page: Page) {
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '复制为自定义' }).click();
  const dialog = page.getByRole('dialog', { name: '新建自定义工作流' });
  await dialog.getByRole('textbox', { name: '名称' }).fill('docs-flow');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).getByRole('heading', { name: /^docs-flow/ })).toBeVisible();
}

test('the editor: AI patches move the draft rev by rev, the DAG, diff and checks follow, a simulation draws its path, and publishing reviews every script', async ({ page }, info) => {
  const { bodies } = await fakeHost(page, { staleOnce: true });
  await page.goto(url);
  await openCopy(page);
  const status = editor(page).locator('.wf-editor-status');
  // The imported copy misses the budgets pf's authoring check requires: it cannot be published until a patch fixes it.
  await expect(status).toHaveText('rev 1 有 2 个错误（导入的内容，修改后须通过校验）');
  await expect(editor(page).getByRole('button', { name: '发布…' })).toBeDisabled();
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
  await expect(editor(page).getByRole('button', { name: '发布…' })).toBeEnabled();
  await chat.getByRole('button', { name: '假 AI 回合' }).click();
  await expect(editor(page).getByRole('heading', { name: /docs-flow/ })).toContainText('草稿 rev 3');
  await expect(graph.locator('.wf-dag-node code')).toHaveText(['build', 'review', 'docs-check']);
  await expect(graph.locator('.wf-dag-rewind')).toHaveCount(2);

  // The inspector: a step's keys beside their names.
  await graph.getByRole('button', { name: '步骤 docs-check' }).click();
  const inspector = editor(page).getByRole('region', { name: '步骤 docs-check 检查器' });
  await expect(inspector).toContainText('AIHub 授权 hub.verbsremember');
  await expect(inspector).toContainText('Skill skilllint（本工作流）');

  // 改动: against the published lane (blank for a new one), or the rev before.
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
  await expect(scenarios).toHaveText([/自动：全部通过.*完成/, /自动：门禁 review 失败一次.*完成/, /happy.*等待负责人/]);
  await scenarios.nth(1).click();
  const timeline = editor(page).getByRole('region', { name: '模拟时间线 自动：门禁 review 失败一次' });
  await expect(timeline.locator('.wf-timeline-summary')).toHaveText('结果：完成 · 5 次派发 · 回退 1 次 · 人工点 0 个');
  await expect(timeline.locator('.wf-lane-name')).toHaveText(['build', 'review', 'docs-check']);
  await expect(timeline.locator('.wf-lane-cell[data-status="fail"]')).toHaveCount(1);
  await expect(timeline.getByRole('list', { name: '模拟事件' })).toContainText('review 回退至 build（第 1/3 次）');
  await expect(graph.locator('[data-visited]')).toHaveCount(3);
  await expect(graph.locator('.wf-dag-rewind[data-taken]')).toHaveCount(1);
  await scenarios.nth(2).click();
  await expect(editor(page).getByRole('list', { name: '与预期不符' })).toContainText('final: want completed, got awaiting_owner');
  await expect(graph.locator('[data-asked]')).toHaveCount(1);
  await scenarios.nth(1).click();
  await page.screenshot({ path: info.outputPath('wfc-editor-1440.png') });

  // 发布审阅: the host's fresh preview; every script in full and each high-risk key confirmed one by one.
  await editor(page).getByRole('button', { name: '发布…' }).click();
  const review = page.getByRole('dialog', { name: '发布工作流 docs-flow' });
  const publish = review.getByRole('button', { name: '发布 rev 3' });
  await expect(review.getByLabel('脚本 scripts/lint.py 全文')).toHaveText(lintPy.replace(/\n$/, ''));
  await expect(review.locator('.wf-review-items li[data-kind="script"]')).toHaveCSS('border-top-color', 'rgb(156, 51, 65)');
  await expect(review.getByRole('region', { name: '模拟摘要' })).toContainText('2/3 通过');
  await expect(review.getByRole('region', { name: '发布改动' }).locator('summary code')).toHaveText(['README.md', 'scripts/lint.py', 'skills/lint.md', 'workflow.yaml']);
  await expect(publish).toBeDisabled();
  await page.screenshot({ path: info.outputPath('wfc-publish-review-1440.png') });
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
  await expect(page.getByText('已发布 docs-flow v1')).toBeVisible();
  expect(bodies.filter(item => item.path.endsWith('/publish')).map(item => item.body)).toEqual([
    { rev: 3, contentHash: 'hash-3', reviewHash: 'review-3', target: null },
    { rev: 3, contentHash: 'hash-3', reviewHash: 'review-3b', target: null },
  ]);
  await expect(title(page)).toHaveText('docs-flow');
  await expect(names(page, '自定义工作流')).toContainText(['docs-flow']);
  // The draft stays (it now edits the lane), and holds nothing unpublished.
  await expect(names(page, '草稿')).toHaveText(['docs-flow']);
  await expect(group(page, '自定义工作流').getByRole('button', { name: /^docs-flow/ })).not.toContainText('有未发布草稿');
});

test('a refused AI patch leaves the rev and says why; a hand edit goes through the same check; discarding a draft asks first', async ({ page }) => {
  const { bodies } = await fakeHost(page, { rejectAi: true, busyOnce: true });
  await page.goto(url);
  await page.getByRole('button', { name: '新建自定义工作流' }).click();
  const dialog = page.getByRole('dialog', { name: '新建自定义工作流' });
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

test('a custom workflow is edited through a draft of it and deleted only after its unfinished work items are shown', async ({ page }) => {
  const { bodies, requests } = await fakeHost(page, { staleDelete: true });
  await page.goto(url);
  await group(page, '自定义工作流').getByRole('button', { name: /^notes/ }).click();
  await expect(detail(page)).toContainText('自定义 · v2 · 仅本主机');
  await expect(detail(page).getByRole('button', { name: '复制为自定义' })).toBeVisible();
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor(page).getByRole('heading', { name: /^notes/ })).toContainText('编辑已发布 v2');
  expect(bodies.at(-1)).toEqual({ path: '/api/workflow-drafts', method: 'POST', body: { workspace: home, name: 'notes', from: { source: 'workspace', lane: 'notes' } } });
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  // A draft still holding what the workspace runs is no unpublished change; it is listed among the drafts all the same.
  await expect(names(page, '草稿')).toHaveText(['notes']);
  await expect(group(page, '自定义工作流').getByRole('button', { name: /^notes/ })).not.toContainText('有未发布草稿');
  // Changed, the list marks the lane's draft; 编辑 opens that draft again instead of starting another.
  await group(page, '草稿').getByRole('button', { name: /^notes/ }).click();
  await editor(page).getByRole('button', { name: '手动编辑' }).click();
  await editor(page).getByRole('textbox', { name: 'workflow.yaml 内容' }).fill('name: notes\nsteps:\n  - id: draft\n');
  await editor(page).getByRole('button', { name: '保存为新版本' }).click();
  await expect(editor(page).getByRole('heading', { name: /^notes/ })).toContainText('rev 2');
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await expect(group(page, '自定义工作流').getByRole('button', { name: /^notes/ })).toContainText('有未发布草稿');
  await group(page, '自定义工作流').getByRole('button', { name: /^notes/ }).click();
  await detail(page).getByRole('button', { name: '继续编辑草稿' }).click();
  await expect(editor(page).getByRole('heading', { name: /^notes/ })).toBeVisible();
  expect(bodies.filter(item => item.path === '/api/workflow-drafts')).toHaveLength(1);
  await editor(page).getByRole('button', { name: '返回列表' }).click();

  await group(page, '自定义工作流').getByRole('button', { name: /^notes/ }).click();
  await detail(page).getByRole('button', { name: '删除' }).click();
  const confirm = page.getByRole('dialog', { name: '删除工作流 notes' });
  await expect(confirm).toContainText('还有 1 个未完成的工单使用它');
  await expect(confirm.locator('.wf-work-items')).toContainText('polyforge#9整理笔记queued');
  await expect(confirm).toContainText('lab · sandbox：AIHub 未运行，读不到它的工单。');
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  // The queue changed meanwhile: the host's new preview is confirmed again.
  await expect(confirm.getByRole('alert').filter({ hasText: '确认期间变了' })).toBeVisible();
  await expect(confirm).toContainText('没有未完成的工单使用它。');
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByText('已删除工作流 notes')).toBeVisible();
  expect(requests.filter(item => item.startsWith('DELETE /api/workflows/notes'))).toEqual([
    `DELETE /api/workflows/notes?${new URLSearchParams({ workspace: home, expect: 'e1' })}`,
    `DELETE /api/workflows/notes?${new URLSearchParams({ workspace: home, expect: 'e2' })}`,
  ]);
  await expect(names(page, '自定义工作流')).toHaveText(['broken', 'release']);
  // A lane a built-in of its name hides never runs: no editing it, only a copy under another name.
  await group(page, '自定义工作流').getByRole('button', { name: /^release/ }).click();
  await expect(detail(page).getByRole('alert')).toContainText('WFC-122');
  await expect(detail(page).getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
});

const toastText = (page: Page) => page.locator('.desktop-toast');
const aborted = (page: Page, method: string, path: RegExp) => page.waitForEvent('requestfailed', request =>
  request.method() === method && path.test(new URL(request.url()).pathname) && request.failure()?.errorText === 'net::ERR_ABORTED');

test('新建自定义工作流 and 删除工作流 close at any time: the delete preview read is aborted, a create or delete finishes behind them with a toast', async ({ page }, info) => {
  const create = Promise.withResolvers<void>();
  const remove = Promise.withResolvers<void>();
  const { requests } = await fakeHost(page, { hold: { create: create.promise, deletePreview: new Promise(() => {}), delete: remove.promise } });
  await page.goto(url);

  // A draft being made goes on after × and is listed; the page does not jump into its editor.
  await page.getByRole('button', { name: '新建自定义工作流' }).click();
  const dialog = page.getByRole('dialog', { name: '新建自定义工作流' });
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

  // The preview read under the confirmation is a read: Esc drops it.
  await group(page, '自定义工作流').getByRole('button', { name: /^notes/ }).click();
  await detail(page).getByRole('button', { name: '删除' }).click();
  const confirm = page.getByRole('dialog', { name: '删除工作流 notes' });
  await expect(confirm.getByRole('button', { name: '删除', exact: true })).toBeDisabled();
  const previewDropped = aborted(page, 'GET', /^\/api\/workflows\/notes\/delete$/);
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  await previewDropped;
  await expect(confirm).toHaveCount(0);

  // The delete itself is a write: 取消 closes the confirmation, the lane goes all the same and a toast says so.
  await detail(page).getByRole('button', { name: '删除' }).click();
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm.getByRole('button', { name: '删除', exact: true })).toBeDisabled();
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toBeHidden();
  remove.resolve();
  await expect(toastText(page)).toHaveText('已删除工作流 notes');
  await expect(names(page, '自定义工作流')).toHaveText(['broken', 'release']);
  await expect(confirm).toHaveCount(0);
  expect(requests.filter(item => item.startsWith('DELETE /api/workflows/notes'))).toHaveLength(1);
});

test('发布审阅 and 放弃草稿 close at any time: the preview read is aborted, a publish finishes with a toast, a refused discard says why in a toast', async ({ page }) => {
  const publish = Promise.withResolvers<void>();
  const discard = Promise.withResolvers<void>();
  await fakeHost(page, { busyOnce: true, hold: { publishPreview: new Promise(() => {}), publish: publish.promise, discard: discard.promise } });
  await page.goto(url);
  await page.getByRole('button', { name: '新建自定义工作流' }).click();
  const dialog = page.getByRole('dialog', { name: '新建自定义工作流' });
  await dialog.getByRole('textbox', { name: '名称' }).fill('quick');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).locator('.wf-editor-status')).toHaveText('✓ rev 1 已校验');

  const review = page.getByRole('dialog', { name: '发布工作流 quick' });
  await editor(page).getByRole('button', { name: '发布…' }).click();
  await expect(review.getByRole('status')).toHaveText('正在重新校验并生成发布预览…');
  const previewDropped = aborted(page, 'GET', /^\/api\/workflow-drafts\/[0-9a-z]+\/publish$/);
  await review.getByRole('button', { name: '取消' }).click();
  await expect(review).toBeHidden();
  await previewDropped;

  await editor(page).getByRole('button', { name: '发布…' }).click();
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await review.getByRole('button', { name: '发布 rev 1' }).click();
  await expect(review.getByRole('button', { name: '正在发布…' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(review).toBeHidden();
  publish.resolve();
  await expect(toastText(page)).toHaveText('已发布 quick v1');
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
  await page.getByRole('button', { name: '新建自定义工作流' }).click();
  const dialog = page.getByRole('dialog', { name: '新建自定义工作流' });
  await dialog.getByRole('textbox', { name: '名称' }).fill('quick');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).locator('.wf-editor-status')).toHaveText('✓ rev 1 已校验');
  await editor(page).getByRole('button', { name: '放弃草稿' }).click();
  const confirm = page.getByRole('dialog', { name: '放弃草稿' });
  await confirm.getByRole('button', { name: '放弃', exact: true }).click();
  await confirm.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(confirm).toBeHidden();
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await group(page, '自定义工作流').getByRole('button', { name: /^notes/ }).click();
  await expect(title(page)).toHaveText('notes');
  discard.resolve();
  await expect(toastText(page)).toHaveText('已放弃草稿');
  await expect(group(page, '草稿')).toContainText('没有草稿');
  await expect(title(page)).toHaveText('notes');
});

test('a step\'s access shows in the step table and the inspector, and is edited by hand like any other key', async ({ page }) => {
  const { bodies } = await fakeHost(page, { access: true });
  await page.goto(url);
  // A published lane: the step table names the keys a step's access declares.
  await group(page, '自定义工作流').getByRole('button', { name: /^notes/ }).click();
  const table = detail(page).getByRole('region', { name: '步骤表' });
  await expect(table.locator('tr[data-step="check"]')).toContainText('工具权限 文件 不改仓库，禁止 push');
  await expect(table.locator('tr[data-step="draft"]')).not.toContainText('工具权限');

  // A draft: the inspector reads every key, a default marked; the person writes access into workflow.yaml by hand.
  await page.getByRole('button', { name: '新建自定义工作流' }).click();
  const dialog = page.getByRole('dialog', { name: '新建自定义工作流' });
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

test.describe('on a phone', () => {
  // A touch screen at the phone layout (owner 12-04 Q4: workflows stay read-only on a phone).
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });

  test('the list and details are read-only, one column at a time, and a draft opens without editing', async ({ page }, info) => {
    await fakeHost(page, { existingDraft: true });
    await page.goto(url);
    await expect(names(page, '内置工作流')).toHaveCount(5);
    await expect(page.getByRole('button', { name: '新建自定义工作流' })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('wfc-list-390.png'), fullPage: true });
    await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
    await expect(list(page)).toBeHidden();
    await expect(detail(page).getByRole('region', { name: 'develop 步骤图' })).toBeVisible();
    await expect(detail(page).getByRole('button', { name: '复制为自定义' })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('wfc-builtin-detail-390.png'), fullPage: true });
    await detail(page).getByRole('button', { name: '返回列表' }).click();
    // A custom lane's history reads on a phone too, without a rollback.
    await group(page, '自定义工作流').getByRole('button', { name: /^notes/ }).click();
    const versions = detail(page).getByRole('region', { name: '历史版本' }).getByRole('listitem');
    await expect(versions).toHaveCount(2);
    await versions.nth(1).getByRole('button', { name: '查看' }).click();
    await expect(detail(page).getByRole('region', { name: 'v1 与当前版本的差异' })).toBeVisible();
    await expect(detail(page).getByRole('button', { name: /^(回滚到此版本…|编辑|删除)$/ })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await detail(page).getByRole('button', { name: '返回列表' }).click();
    await expect(list(page)).toBeVisible();
    await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
    await expect(editor(page).getByRole('note')).toHaveText('手机上只能查看草稿：编辑工作流请在电脑或平板上打开。');
    await expect(page.getByRole('button', { name: '开始对话' })).toHaveCount(0);
    await expect(editor(page).getByRole('button', { name: /^(发布…|放弃草稿|手动编辑|收起 AI 对话)$/ })).toHaveCount(0);
    await expect(editor(page).getByRole('region', { name: 'docs-flow 草稿步骤图' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('wfc-editor-390.png'), fullPage: true });
  });
});

test.describe('on a phone, a step\'s access', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });

  test('reads in the step table and the draft\'s inspector, with nothing to edit it', async ({ page }) => {
    await fakeHost(page, { access: true, existingDraft: true });
    await page.goto(url);
    await group(page, '自定义工作流').getByRole('button', { name: /^notes/ }).click();
    await expect(detail(page).getByRole('region', { name: '步骤表' }).locator('tr[data-step="check"]')).toContainText('工具权限 文件 不改仓库，禁止 push');
    await detail(page).getByRole('button', { name: '返回列表' }).click();
    await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
    await editor(page).getByRole('region', { name: 'docs-flow 草稿步骤图' }).getByRole('button', { name: '步骤 build' }).click();
    await expect(editor(page).getByRole('region', { name: '步骤 build 检查器' })).toContainText('工具权限 access文件 不限（默认） · 联网 开 · 禁止 无（默认）');
    await expect(editor(page).getByRole('button', { name: '手动编辑' })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});

test.describe('on a phone, a deleted workflow', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });

  test('reads its history under 已删除 but cannot be copied back', async ({ page }) => {
    const { history } = await fakeHost(page);
    history.old = [{ version: 1, at: Date.UTC(2026, 10, 30, 9), files: { 'workflow.yaml': 'name: old\nsteps:\n  - id: work\n' }, draftId: 'd00000000000000c', rev: 1 },
      { version: 2, at: Date.UTC(2026, 11, 1, 9), files: { 'workflow.yaml': 'name: old\nsteps:\n  - id: work\n' }, deleted: true }];
    await page.goto(url);
    const gone = list(page).getByRole('region', { name: '已删除', exact: true });
    await gone.getByText('已删除（1）').click();
    await gone.getByRole('button', { name: /^old/ }).click();
    await expect(list(page)).toBeHidden();
    const versions = detail(page).getByRole('region', { name: '历史版本' }).getByRole('listitem');
    await expect(versions).toHaveCount(2);
    await versions.first().getByRole('button', { name: '查看' }).click();
    await expect(versions.first()).toContainText('工作空间里已没有这个工作流：下面是 v2 的全部内容。');
    await expect(detail(page).getByRole('button', { name: /^(复制回来…|回滚到此版本…)$/ })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});

test.describe('in a phone app', () => {
  // The Android app at a tablet's width (phoneShell): still a phone, still read-only.
  test.use({ viewport: { width: 1024, height: 768 }, userAgent: `${phoneAgent} PolyforgeAndroid/0.3.0` });

  test('a draft opens read-only however wide the app is', async ({ page }) => {
    await fakeHost(page, { existingDraft: true });
    await page.goto(url);
    await expect(page.locator('html')).toHaveAttribute('data-shell', 'android');
    await expect(page.getByRole('button', { name: '新建自定义工作流' })).toHaveCount(0);
    await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
    await expect(editor(page).getByRole('note')).toContainText('手机上只能查看草稿');
    await expect(page.getByRole('button', { name: '开始对话' })).toHaveCount(0);
    await expect(editor(page).getByRole('button', { name: /^(发布…|放弃草稿)$/ })).toHaveCount(0);
  });

  // 「返回列表」 is what the app's back does on a lane and on a draft (mobile-shell.ts [data-back-action]); the page, here
  // the fixture's, is left only from the list.
  test('the app\'s back returns from a lane and from a draft to the list', async ({ page }) => {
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
    await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
    await expect(editor(page).getByRole('note')).toContainText('手机上只能查看草稿');
    expect(await back()).toBe(true);
    await expect(list(page)).toBeVisible();
    await expect(editor(page)).toHaveCount(0);
    // Nothing open on the list: the app goes on.
    expect(await back()).toBe(false);
  });
});

test('a window narrower than 900 px edits in one column: the conversation folds away, a hand edit and a publish go through', async ({ page }, info) => {
  const { bodies } = await fakeHost(page, { existingDraft: true });
  await page.setViewportSize({ width: 800, height: 900 });
  await page.goto(url);
  await expect(page.getByRole('button', { name: '新建自定义工作流' })).toBeVisible();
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
  await editor(page).getByRole('button', { name: '发布…' }).click();
  const review = page.getByRole('dialog', { name: '发布工作流 docs-flow' });
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await review.getByRole('button', { name: '发布 rev 3' }).click();
  await expect(page.getByText('已发布 docs-flow v1')).toBeVisible();
  expect(bodies.filter(item => item.path.endsWith('/publish')).map(item => item.body)).toEqual([
    { rev: 3, contentHash: 'hash-3', reviewHash: 'review-3', target: null }]);
  await expect(title(page)).toHaveText('docs-flow');
});

test('a custom workflow\'s history: each version read and compared with the current one; a rollback asks first and publishes as a new version', async ({ page }, info) => {
  const { bodies, history } = await fakeHost(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url);
  await group(page, '自定义工作流').getByRole('button', { name: /^notes/ }).click();
  const versions = detail(page).getByRole('region', { name: '历史版本' }).getByRole('list', { name: '版本列表' }).getByRole('listitem');
  await expect(versions.locator('.wf-history-name strong')).toHaveText(['v2', 'v1']);
  await expect(versions.first()).toContainText('当前');
  await expect(versions.first()).toContainText('发布自草稿 rev 5');
  // What runs now is no rollback.
  await expect(versions.first().getByRole('button', { name: '回滚到此版本…' })).toHaveCount(0);
  await versions.nth(1).getByRole('button', { name: '查看' }).click();
  const shown = versions.nth(1).getByRole('region', { name: 'v1 的内容' });
  await expect(shown).toContainText('从 v1 到当前版本（v2）的改动');
  const changes = shown.getByRole('region', { name: 'v1 与当前版本的差异' });
  await expect(changes.locator('summary code')).toHaveText(['README.md', 'steps/check.md', 'workflow.yaml']);
  await expect(changes.getByLabel('workflow.yaml 的改动').locator('[data-kind="add"]')).toHaveText(['+  - id: check']);
  await page.screenshot({ path: info.outputPath('wfedit-history-1280.png') });
  await shown.getByRole('button', { name: '文件', exact: true }).click();
  await expect(shown.getByRole('region', { name: '文档' }).getByRole('heading', { name: 'notes' })).toBeVisible();

  await versions.nth(1).getByRole('button', { name: '回滚到此版本…' }).click();
  const confirm = page.getByRole('dialog', { name: '回滚到 v1？' });
  await expect(confirm).toContainText('用 v1 的内容新建草稿，审阅发布后成为新版本 v3。');
  await expect(confirm).toContainText('当前的 v2 仍留在历史里，历史不删不改。');
  await expect(confirm).toContainText('发布前，工作空间里的工作流不变。');
  await page.screenshot({ path: info.outputPath('wfedit-rollback-confirm-1280.png') });
  await confirm.getByRole('button', { name: '新建回滚草稿' }).click();
  await expect(confirm).toBeHidden();
  expect(bodies.filter(item => item.path === '/api/workflow-drafts').map(item => item.body)).toEqual([
    { workspace: home, name: 'notes', from: { source: 'history', lane: 'notes', version: 1 } }]);
  const heading = editor(page).getByRole('heading', { name: /^notes/ });
  await expect(heading).toContainText('回滚自 v1');
  await expect(heading).toContainText('编辑已发布 v2');
  // 改动 against what runs: the rollback takes the check step away again.
  const draftChanges = editor(page).getByRole('region', { name: '草稿改动' });
  await expect(draftChanges.getByLabel('workflow.yaml 的改动').locator('[data-kind="del"]')).toHaveText(['-  - id: check']);
  await editor(page).getByRole('button', { name: '发布…' }).click();
  const review = page.getByRole('dialog', { name: '发布工作流 notes' });
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await review.getByRole('button', { name: '发布 rev 1' }).click();
  await expect(page.getByText('已发布 notes v3')).toBeVisible();
  await expect(title(page)).toHaveText('notes');
  await expect(detail(page)).toContainText('自定义 · v3 · 仅本主机');
  await expect(versions.locator('.wf-history-name strong')).toHaveText(['v3', 'v2', 'v1']);
  await expect(versions.first()).toContainText('当前');
  // Nothing was removed or rewritten: v3 holds v1's content, and v2 can be rolled back to in its turn.
  expect(history.notes.map(item => [item.version, item.files['workflow.yaml']])).toEqual([[1, 'name: notes\nsteps:\n  - id: draft\n'],
    [2, 'name: notes\nsteps:\n  - id: draft\n  - id: check\n'], [3, 'name: notes\nsteps:\n  - id: draft\n']]);
  await expect(versions.nth(1).getByRole('button', { name: '回滚到此版本…' })).toBeVisible();
});

test('a deleted custom workflow is listed under 已删除: its history reads, and a copy from its last version publishes it back as a new version', async ({ page }, info) => {
  const { bodies, history } = await fakeHost(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url);
  const gone = list(page).getByRole('region', { name: '已删除', exact: true });
  await expect(names(page, '自定义工作流')).toHaveText(['broken', 'notes', 'release']);
  await expect(gone).toHaveCount(0);
  await group(page, '自定义工作流').getByRole('button', { name: /^notes/ }).click();
  await detail(page).getByRole('button', { name: '删除' }).click();
  const confirm = page.getByRole('dialog', { name: '删除工作流 notes' });
  await expect(confirm).toContainText('删除前的内容留在主机的历史里，可以在列表底部「已删除」里复制回来。');
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(names(page, '自定义工作流')).toHaveText(['broken', 'release']);
  await gone.getByText('已删除（1）').click();
  await gone.getByRole('button', { name: /^notes/ }).click();
  await expect(detail(page).locator('.wf-detail-head')).toContainText('已删除 · 删除前是 v3');
  const versions = detail(page).getByRole('region', { name: '历史版本' }).getByRole('list', { name: '版本列表' }).getByRole('listitem');
  await expect(versions.locator('.wf-history-name strong')).toHaveText(['v3', 'v2', 'v1']);
  await expect(versions.first()).toContainText('删除前的内容');
  await expect(versions).not.toContainText(['当前']);
  await versions.first().getByRole('button', { name: '查看' }).click();
  await expect(versions.first()).toContainText('工作空间里已没有这个工作流：下面是 v3 的全部内容。');
  await page.screenshot({ path: info.outputPath('wfedit-deleted-1280.png') });
  await versions.first().getByRole('button', { name: '复制回来…' }).click();
  const restore = page.getByRole('dialog', { name: '把 v3 复制回来？' });
  await expect(restore).toContainText('用 v3 的内容新建草稿，审阅发布后成为新版本 v4。');
  await expect(restore).toContainText('这个工作流已删除：发布后重新回到工作空间。');
  await expect(restore).toContainText('历史不删不改，发布前什么都不变。');
  await restore.getByRole('button', { name: '新建草稿' }).click();
  await expect(restore).toBeHidden();
  expect(bodies.filter(item => item.path === '/api/workflow-drafts').map(item => item.body)).toEqual([
    { workspace: home, name: 'notes', from: { source: 'history', lane: 'notes', version: 3 } }]);
  const heading = editor(page).getByRole('heading', { name: /^notes/ });
  await expect(heading).toContainText('复制自历史 v3');
  await expect(heading).not.toContainText('编辑已发布');
  await editor(page).getByRole('button', { name: '发布…' }).click();
  const review = page.getByRole('dialog', { name: '发布工作流 notes' });
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await review.getByRole('button', { name: '发布 rev 1' }).click();
  await expect(page.getByText('已发布 notes v4')).toBeVisible();
  await expect(title(page)).toHaveText('notes');
  await expect(names(page, '自定义工作流')).toHaveText(['broken', 'notes', 'release']);
  await expect(gone).toHaveCount(0);
  // Nothing in the history was removed or rewritten: v4 is v2's content again, after the delete's v3.
  expect(history.notes.map(item => [item.version, Boolean(item.deleted)])).toEqual([[1, false], [2, false], [3, true], [4, false]]);
  expect(history.notes[3].files).toEqual(history.notes[1].files);
});

test('rolling back a lane whose content is in no version says that content will be replaced, not kept', async ({ page }) => {
  const { history } = await fakeHost(page);
  // broken was written by hand after this page published it once: what runs is no version of its history.
  history.broken = [{ version: 1, at: Date.UTC(2026, 11, 1, 9), files: { 'workflow.yaml': 'name: broken\n' }, draftId: 'd00000000000000b', rev: 1 }];
  await page.goto(url);
  await group(page, '自定义工作流').getByRole('button', { name: /^broken/ }).click();
  const versions = detail(page).getByRole('region', { name: '历史版本' }).getByRole('listitem');
  await expect(versions).toHaveCount(1);
  await expect(versions.first()).not.toContainText('当前');
  await versions.first().getByRole('button', { name: '回滚到此版本…' }).click();
  const confirm = page.getByRole('dialog', { name: '回滚到 v1？' });
  await expect(confirm).toContainText('现在的内容不是从这里发布的，发布后会被替换。');
  await expect(confirm).not.toContainText('仍留在历史里');
});

test('without a signed-in host or a workspace the page says what is needed', async ({ page }) => {
  await fakeHost(page);
  await page.goto(`${url}?blocked=${encodeURIComponent('请先登录主机。')}`);
  await expect(page.getByText('请先登录主机。')).toBeVisible();
  await page.goto(`${url}?empty=1`);
  await expect(page.getByText('尚未添加工作空间', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '添加工作空间' })).toBeVisible();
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
    await expect(rail(page).locator('.shell-rail-links').getByRole('button')).toHaveText(['工单', '记忆', '工作流', 'AIHub', '预览']);
    const nav = rail(page).getByRole('button', { name: '工作流', exact: true });
    await nav.click();
    await expect(nav).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('navigation', { name: '面包屑' }).getByText('工作流', { exact: true })).toHaveAttribute('aria-current', 'page');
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
});
