// carries: apps/client/src/renderer/WorkflowsView.tsx, apps/client/src/renderer/workflow-analysis.tsx, apps/client/src/renderer/lane-analysis-client.ts, apps/client/src/renderer/App.tsx, apps/client/src/renderer/workflow-client.ts, apps/client/src/renderer/workflow-dag.tsx, apps/client/src/renderer/workflow-detail.tsx, apps/client/src/renderer/workflow-editor.tsx, apps/client/src/renderer/workflow-parts.tsx, apps/client/src/renderer/workflow-publish.tsx, apps/client/src/renderer/workflow-model.ts, apps/client/src/renderer/workflow-view.css, apps/client/src/renderer/workflow-history.tsx, apps/client/src/renderer/workflow-install.tsx, apps/client/src/renderer/workflow-patch.tsx, apps/client/src/renderer/workflow-market.tsx, apps/client/src/renderer/SessionTools.tsx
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
  /** Installed versions besides team-review v1 (name → version). */
  installed?: Record<string, number>;
  /** The lane analyses the host answers: each start (POST) answers the next of `starts`, a read of it answers `then` (or itself). */
  analyses?: { starts: Json[]; then?: Json; existing?: Json[] };
  /** The workspace whose AIHub is `public` (default the fixture's polyforge). */
  hubWorkspace?: string;
  /** The first publish answers stale-preview (a script changed after the preview was read). */
  staleOnce?: boolean;
  /** The next AI turn is refused (an epic key, WFL-190). */
  rejectAi?: boolean;
  /** The first draft delete answers session-busy. */
  busyOnce?: boolean;
  /** A draft of develop exists already (id d000000000000001), in this workspace (default the fixture's polyforge). */
  existingDraft?: boolean;
  draftWorkspace?: string;
  /** The workspace's AIHub has no public workflows (its registry routes answer the router's 404). */
  oldHub?: boolean;
  /** With oldHub: the host's sentence for it (the service picks it by pf's reason); default the unmigrated one. */
  hubIssue?: string;
  /** The page's key is an admin's on the AIHub (it may delete anyone's public workflow). */
  admin?: boolean;
  /** The local lane `notes` was published by the old editor: the one-time migration offers it. */
  migration?: boolean;
  /** The projects the workspace maps on the AIHub `public` (default the fixture's polyforge). */
  projects?: string[];
  /** The host's Harness catalogs (GET /api/settings), which name the chain's models; none: the read fails. */
  catalogs?: Json;
  /** team-review's v2 carries a step whose network access is looser than the default (OD-AM15). */
  looser?: boolean;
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
  /**
   * The public AIHub's market as the host's setting names it: listed over http (marked 未加密连接), closed by its admin,
   * or turned off in 设置. Its one lane `tidy` copies into the AIHub `public`.
   */
  market?: 'open' | 'closed' | 'off';
  /**
   * This host's official set names tidy v1 (the market's newest is v2): its row and its copy under its own name are
   * 官方; the market also lists `ahead`, whose only version needs a newer host.
   */
  marketOfficial?: boolean;
  /** The page's key may not install lanes on the AIHub `public` (neither its admin nor a maintainer of polyforge). */
  noInstall?: boolean;
  /** The AIHub `public`'s own workflow market is open (GET /api/v1/market there); its admin switches it. */
  hubMarket?: boolean;
  /** A host that ships no lanes, no install and no local lane yet: 初始化车道 (POST /api/workflow-market/init) installs team-review v1. */
  noLanes?: boolean;
};
type Held = 'create' | 'publishPreview' | 'publish' | 'discard' | 'install';

const absentText = '这个 AIHub 还没开通公共工作流（要等 v0.3.1 的数据库升级）；草稿仍可在本工作空间使用。';
const oldProgramText = '这个 AIHub 的程序版本过旧，不支持公共工作流，请 AIHub 管理员升级；草稿仍可在本工作空间使用。';
const teamV1 = { 'workflow.yaml': 'name: team-review\nsteps:\n  - id: review\n', 'README.md': '# team-review\n\n团队评审。\n', 'steps/review.md': '# review\n' };
const teamV2 = { ...teamV1, 'workflow.yaml': 'name: team-review\nsteps:\n  - id: review\n  - id: check\n', 'steps/check.md': '# check\n' };

async function fakeHost(page: Page, options: Options = {}) {
  const requests: string[] = [];
  const bodies: { path: string; method: string; body: Json }[] = [];
  const local: Record<string, ReturnType<typeof row>[]> = { [home]: [row('broken', 'workspace', { ok: false, errors: 2, description: '缺定义' }),
    row('notes', 'workspace'), row('release', 'workspace', { shadowed: true, description: '与内置同名' })], '/workspace/web': [] };
  type DraftState = { id: string; lane: string; workspace: string; editing: boolean; base: Json; derivedFrom: string | null; revs: Rev[];
    rejected: Json | null; sessionId: string | null; turns: number; published: { profile: string; version: number; rev: number } | null };
  type Public = { name: string; publisher: string; publisherId: string; status: 'active' | 'deleted'; derivedFrom: string | null;
    versions: { version: number; files: Record<string, string>; publishedAt: string }[] };
  const notesV2 = { 'workflow.yaml': 'name: notes\nsteps:\n  - id: draft\n  - id: check\n', 'README.md': '# notes\n\n起草并核对。\n',
    'steps/draft.md': '# draft\n', 'steps/check.md': '# check\n' };
  // The AIHub `public` the polyforge workspace maps (its project polyforge): two public workflows, one its author deleted.
  const publics = new Map<string, Public>([
    ['team-review', { name: 'team-review', publisher: '林', publisherId: 'usr_lin', status: 'active', derivedFrom: 'builtin:develop@v0.3.0#sha256:ab',
      versions: [{ version: 1, files: teamV1, publishedAt: '2026-12-01T09:00:00Z' }, { version: 2, files: teamV2, publishedAt: '2026-12-02T09:00:00Z' }] }],
    ['old-flow', { name: 'old-flow', publisher: 'Owner', publisherId: 'usr_owner', status: 'deleted', derivedFrom: null,
      versions: [{ version: 1, files: { 'workflow.yaml': 'name: old-flow\nsteps:\n  - id: work\n' }, publishedAt: '2026-11-20T09:00:00Z' }] }],
    // A workflow of mine, not installed.
    ['lab-check', { name: 'lab-check', publisher: 'Owner', publisherId: 'usr_owner', status: 'active', derivedFrom: null,
      versions: [{ version: 1, files: { 'workflow.yaml': 'name: lab-check\nsteps:\n  - id: check\n' }, publishedAt: '2026-12-04T09:00:00Z' }] }],
  ]);
  const installs = new Map<string, number>([...(options.noLanes ? [] : [['team-review', 1] as const]), ...Object.entries(options.installed ?? {})]);
  const analyses: Json[] = [...options.analyses?.existing ?? []];
  const repinned: string[][] = [];
  let migrated = !options.migration;
  let hubMarket = options.hubMarket === true;
  const me = { id: 'usr_owner', admin: options.admin === true };
  const latestOf = (item: Public) => item.versions.at(-1)!;
  const publicRow = (item: Public) => ({ name: item.name, status: item.status, latest: latestOf(item).version, publisher: item.publisher,
    publisherId: item.publisherId, derivedFrom: item.derivedFrom, publishedAt: latestOf(item).publishedAt, deletedAt: item.status === 'deleted' ? 't' : null,
    mine: item.publisherId === me.id, canDelete: item.status === 'active' && (item.publisherId === me.id || me.admin),
    drafts: [...drafts.values()].filter(draft => draft.lane === item.name).map(draft => draft.id) });
  const installRow = (name: string, version: number) => ({ name, version, latest: latestOf(publics.get(name)!).version,
    status: publics.get(name)!.status, contentHash: `h-${name}-${version}`, installedBy: 'usr_owner', installedAt: '2026-12-03T09:00:00Z' });
  const hubOf = (workspace: string) => workspace !== (options.hubWorkspace ?? home) ? [] : [{ profile: 'public', builtin: false,
    registry: options.oldHub ? 'absent' : 'ok', ...(options.oldHub ? { issue: options.hubIssue ?? absentText } : {}), me: options.oldHub ? null : me,
    catalog: options.oldHub ? [] : [...publics.values()].filter(item => item.status === 'active').map(publicRow).sort((a, b) => a.name.localeCompare(b.name)),
    deleted: options.oldHub ? [] : [...publics.values()].filter(item => item.status === 'deleted').map(publicRow),
    projects: options.projects ?? ['polyforge'], canInstall: !options.oldHub && !options.noInstall,
    installs: options.oldHub ? [] : [...installs].map(([name, version]) => installRow(name, version)) }];
  // The public AIHub's market: one lane, tidy, with a script; copied into `public` under its name or another.
  const marketUrl = 'http://market.example';
  const tidyFiles = { 'workflow.yaml': 'name: tidy\nsteps:\n  - id: tidy\n', 'README.md': '# tidy\n\n整理仓库。\n', 'scripts/tidy.py': 'print("tidy")\n' };
  const marketCopy = (as: string) => {
    const taken = publics.has(as);
    return { workspace: home, profile: 'public', url: marketUrl, encrypted: false, as, source: { name: 'tidy', version: 1, content_hash: 'sha256:tidy1',
      derived_from: `market:${marketUrl}/tidy@v1#sha256:tidy1` }, name: as, base: 0, version: 1, exists: taken, status: '', publisher: '', latest: 0, install: true,
      contentHash: as === 'tidy' ? 'sha256:tidy1' : `sha256:${as}`, reviewHash: `review-${as}`, derivedFrom: `market:${marketUrl}/tidy@v1#sha256:tidy1`, looser: [],
      official: options.marketOfficial && as === 'tidy' ? { name: 'tidy', release: '0.3.0-rc.3' } : null,
      ok: !taken, blockers: taken ? [`${as} is already published (newest v1)`] : [], findings: [],
      review: [{ kind: 'script', path: 'scripts/tidy.py', sha256: 'cc33', size: 14, referenced_by: [{ step: 'tidy', via: 'definition' }], text: tidyFiles['scripts/tidy.py'] }],
      diff: diff({}, tidyFiles) };
  };
  const drafts = new Map<string, DraftState>();
  let nextDraft = 1;
  let staleOnce = options.staleOnce ?? false;
  let busyOnce = options.busyOnce ?? false;
  let rejectAi = options.rejectAi ?? false;
  const newDraft = (lane: string, workspace: string, from: Json): DraftState => {
    const id = `d${String(nextDraft++).padStart(15, '0')}`;
    const blank = from.source === 'blank';
    const source = from.source === 'public' ? publics.get(String(from.name)) : undefined;
    const version = source ? source.versions.find(item => item.version === (from.version ?? latestOf(source).version)) ?? latestOf(source) : undefined;
    const editing = Boolean(source && from.name === lane);
    const copied = from.source === 'workspace';
    const files: Record<string, string> = blank ? { 'workflow.yaml': `name: ${lane}\nsteps:\n  - id: work\n    budget: {wall_minutes: 30}\n`, 'steps/work.md': '# work\n', 'README.md': `# ${lane}\n` }
      : version ? version.files : copied ? notesV2 : { 'workflow.yaml': importYaml, 'README.md': '# docs-flow\n\n复制自 develop。\n' };
    const base = from.source === 'public' ? { source: 'public', profile: from.profile, name: from.name, version: version?.version }
      : from.source === 'builtin' ? { source: 'builtin', lane: from.lane, derivedFrom: 'builtin:develop@dev#sha256:aa' } : from;
    const ids = (text: string) => (text.match(/id: [a-z-]+/g) ?? []).map(item => ({ id: item.slice(4) }));
    const state: DraftState = { id, lane, workspace, editing, base, rejected: null, sessionId: null, turns: 0, published: null,
      derivedFrom: from.source === 'builtin' ? 'builtin:develop@dev#sha256:aa' : source && !editing ? `${source.name}@v${version!.version}` : null, revs: [{
        rev: 1, author: 'import', note: '', files, review: [], simulate: null,
        findings: blank || copied || version ? [] : [budgetError('build', 5), budgetError('review', 6)],
        show: blank ? show(lane, 'workspace', [{ id: 'work', budget: { wall_minutes: 30, tool_minutes: 0 } }])
          : version ? show(lane, 'workspace', ids(version.files['workflow.yaml'])) : copied ? lanes.notes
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
      base: draft.base, derivedFrom: draft.derivedFrom },
    rev: { rev: rev.rev, author: rev.author, note: rev.note, at: Date.UTC(2026, 11, 3, 10, rev.rev), contentHash: `hash-${rev.rev}`, ok: revOk(rev),
      errors: rev.findings.filter(item => item.severity === 'error').length, warnings: rev.findings.filter(item => item.severity === 'warning').length,
      files: Object.entries(rev.files).map(([path, text]) => ({ path, kind: 'workflow', size: text.length, sha256: 'x', text })),
      findings: rev.findings, review: rev.review, simulate: rev.simulate, simulatedAt: rev.simulate ? 3 : null, show: rev.show },
    revs: draft.revs.map(item => ({ rev: item.rev, author: item.author, note: item.note, at: Date.UTC(2026, 11, 3, 10, item.rev), contentHash: `hash-${item.rev}`,
      ok: revOk(item), errors: item.findings.filter(finding => finding.severity === 'error').length, warnings: 0 })),
    rejected: draft.rejected, published: draft.published, sessionId: draft.sessionId,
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
  /** The publish review of a draft's head to the AIHub `public`: based on the newest version there (0: a new workflow). */
  const preview = (draft: DraftState, reviewHash = `review-${head(draft).rev}`, install = false) => {
    const rev = head(draft);
    const target = publics.get(draft.lane);
    const base = target ? latestOf(target).version : 0;
    const blockers = [...revOk(rev) ? [] : ['the lane does not load'], ...target && target.publisherId !== me.id ? ['only its publisher adds a version'] : []];
    return { draftId: draft.id, lane: draft.lane, workspace: draft.workspace, rev: rev.rev, profile: 'public', profiles: [{ profile: 'public', builtin: false }],
      install: !target && install,
      name: draft.lane, base, version: base + 1, exists: Boolean(target), status: target?.status ?? '', publisher: target?.publisher ?? '', latest: base,
      contentHash: `sha256:hash-${rev.rev}`, reviewHash, derivedFrom: base === 0 ? draft.derivedFrom : null, looser: [], ok: blockers.length === 0, blockers,
      findings: rev.findings, review: rev.review.map(item => item.kind === 'script' ? { ...item, text: rev.files[item.path as string] } : item),
      diff: diff(target ? latestOf(target).files : {}, rev.files) };
  };
  const looser = options.looser ? [{ step: 'check', key: 'network', value: 'open' }] : [];
  const plan = (name: string, version: number) => {
    const item = publics.get(name)!;
    const at = item.versions.find(entry => entry.version === version)!;
    const from = installs.has(name) ? installRow(name, installs.get(name)!) : null;
    const before = from ? item.versions.find(entry => entry.version === from.version)!.files : {};
    return { profile: 'public', name, version, contentHash: `h-${name}-${version}`, status: item.status, latest: latestOf(item).version,
      from, looser: version === 2 ? looser : [], review: [], diff: from?.version === version ? [] : diff(before, at.files),
      blockers: item.status === 'deleted' ? ['deleted by its publisher'] : [], queued: 3 };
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
    if (options.onlyWorkflows && !/^\/api\/(workflows|workflow-drafts|public-workflows|workflow-installs|workflow-migrations|workflow-market|workflow-analyses)(\/|$)/.test(pathname)) {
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
    if (pathname === '/api/workflow-market/init' && method === 'POST') {
      installs.set('team-review', 1);
      return send({ url: 'http://market.example', needed: false, cells: [{ profile: 'public', lanes: [{ name: 'team-review', state: 'copied', version: 1, reason: '' }] }] });
    }
    if (pathname === '/api/workflows' && method === 'GET') {
      return send({ workspace, workflowsDir: '/release/workflows', builtin: options.noLanes ? [] : ['develop', 'epic', 'integrate', 'micro', 'release'].map(name => row(name, 'builtin')),
        // By name, as the host lists them.
        local: [...(options.noLanes ? [] : local[workspace] ?? [])].sort((a, b) => a.name.localeCompare(b.name)).map(item => ({ ...item, drafts: [...drafts.values()].filter(draft => draft.workspace === workspace && draft.lane === item.name).map(draft => draft.id) })),
        drafts: [...drafts.values()].filter(draft => draft.workspace === workspace).map(draft => ({ id: draft.id, lane: draft.lane, head: head(draft).rev,
          ok: revOk(head(draft)), updatedAt: 2, base: draft.base, editing: draft.editing, rejected: Boolean(draft.rejected), sessionId: draft.sessionId,
          published: draft.published && { profile: draft.published.profile, version: draft.published.version },
          matchesPublished: draft.published?.rev === head(draft).rev })),
        hubs: hubOf(workspace), migration: workspace === home && !migrated ? [{ lane: 'notes', published: [] }] : [] });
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
    const publicMatch = pathname.match(/^\/api\/public-workflows\/([a-z0-9-]+)(?:\/versions\/(\d+))?$/);
    if (publicMatch) {
      const item = publics.get(publicMatch[1]);
      if (options.oldHub) return send({ error: options.hubIssue ?? absentText, code: 'registry-absent' }, 501);
      if (!item) return send({ error: '无法读取公共工作流：CORE-404: workflow not found', code: 'CORE-404' }, 404);
      if (publicMatch[2]) {
        const at = item.versions.find(entry => entry.version === Number(publicMatch[2]))!;
        return send({ profile: 'public', name: item.name, version: { version: at.version, contentHash: `h-${at.version}`, publishedAt: at.publishedAt, builtAgainst: 'dev', size: 1, contract: 1 },
          latest: latestOf(item).version, status: item.status, files: at.files, diff: diff(at.files, latestOf(item).files) });
      }
      if (method === 'DELETE') {
        if (searchParams.get('confirm') !== item.name) return send({ error: '请输入工作流的名字确认删除。', code: 'bad-request' }, 400);
        if (item.publisherId !== me.id && !me.admin) return send({ error: `没有删除 ${item.name}：AUTH-403: only its publisher or an admin deletes it`, code: 'AUTH-403', ok: false, outcome: 'refused' }, 403);
        item.status = 'deleted';
        return send({ ok: true, profile: 'public', name: item.name, status: 'deleted', latest: latestOf(item).version });
      }
      const version = Number(searchParams.get('version') || latestOf(item).version);
      const at = item.versions.find(entry => entry.version === version)!;
      const steps = (at.files['workflow.yaml'].match(/id: [a-z-]+/g) ?? []).map(entry => ({ id: entry.slice(4), definition: { file: `steps/${entry.slice(4)}.md`, from: 'lane' } }));
      const lane = show(item.name, 'workspace', steps, { source: 'public', description: '团队评审流程' });
      return send({ profile: 'public', version, show: lane, texts: at.files, policySummary: null,
        definitions: Object.fromEntries(steps.map(entry => [entry.id, { from: 'lane', text: at.files[`steps/${entry.id}.md`] ?? null }])), skills: {},
        workflow: { ...publicRow(item), versions: [...item.versions].reverse().map(entry => ({ version: entry.version, contentHash: `h-${entry.version}`,
          publishedAt: entry.publishedAt, builtAgainst: 'dev', size: 1, contract: 1 })) } });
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
    if (pathname === '/api/workflow-installs/plan' && method === 'GET') return send(plan(String(searchParams.get('name')), Number(searchParams.get('version'))));
    if (pathname === '/api/workflow-installs') {
      if (method === 'GET') return send({ profile: 'public', registry: 'ok', installs: [...installs].map(([name, version]) => installRow(name, version)) });
      if (method === 'PUT') {
        if (await held('install')) return;
        const name = String(body.name);
        const from = installs.get(name);
        installs.set(name, Number(body.version));
        const moved = from !== undefined && from !== body.version && body.repinUnclaimed ? ['wi_7', 'wi_8'] : [];
        repinned.push(moved);
        return send({ ok: true, profile: 'public', install: installRow(name, Number(body.version)), repinned: moved,
          from: from === undefined ? null : installRow(name, from) });
      }
      if (method === 'DELETE') {
        const name = String(searchParams.get('name'));
        const version = installs.get(name)!;
        installs.delete(name);
        return send({ ok: true, profile: 'public', removed: installRow(name, version) });
      }
    }
    if (pathname === '/api/workflow-migrations') {
      const files = notesV2;
      const migration = { lane: 'notes', workspace: home, profile: 'public', install: true,
        name: 'notes', base: 0, version: 1, exists: false, status: '',
        publisher: '', latest: 0, contentHash: 'sha256:notes', reviewHash: 'review-notes', derivedFrom: null, looser: [], ok: true, blockers: [], findings: [],
        review: [], diff: diff({}, files) };
      if (method === 'GET') return send(migration);
      migrated = true;
      publics.set('notes', { name: 'notes', publisher: 'Owner', publisherId: 'usr_owner', status: 'active', derivedFrom: null,
        versions: [{ version: 1, files, publishedAt: '2026-12-05T09:00:00Z' }] });
      installs.set('notes', 1);
      return send({ ok: true, lane: 'notes', profile: 'public', version: 1, installed: true });
    }
    if (pathname === '/api/workflow-market' && method === 'GET') {
      const hubRows = hubOf(workspace).map(hub => ({ profile: hub.profile, builtin: hub.builtin, registry: hub.registry, ...'issue' in hub ? { issue: hub.issue } : {},
        canInstall: hub.canInstall, admin: hub.me?.admin === true, market: hub.registry === 'ok' ? hubMarket : null,
        rows: hub.catalog.map(item => ({ ...item, installed: installs.get(item.name) ?? null })) }));
      const copies = [...publics.values()].filter(item => item.derivedFrom?.startsWith(`market:${marketUrl}/tidy@v`))
        .map(item => ({ profile: 'public', name: item.name, installed: installs.get(item.name) ?? null }));
      return send({ workspace, hubs: hubRows, public: options.market === 'off' ? { url: null } : { url: marketUrl, encrypted: false, sameAs: null,
        state: options.market === 'closed' ? 'closed' : 'ok', ...options.market === 'closed' ? { issue: '这个 AIHub 没有开放工作流市场。' } : {},
        rows: options.market === 'closed' ? [] : options.marketOfficial ? [
          { name: 'ahead', publisher: '公开', latest: 1, version: 0, newer: 0, official: null, unavailable: '最新 v1 需要契约 3，本主机支持 1–2，请升级主机。', contentHash: '', publishedAt: 't', copies: [] },
          { name: 'tidy', publisher: '公开', latest: 2, version: 1, newer: 2, official: { name: 'tidy', release: '0.3.0-rc.3' }, contentHash: 'sha256:tidy1', publishedAt: 't', copies }]
          : [{ name: 'tidy', publisher: '公开', latest: 1, contentHash: 'sha256:tidy1', publishedAt: 't', copies }] } });
    }
    if (pathname === '/api/workflow-market' && method === 'PUT') {
      // AIHub alone decides: only its admin switches its market.
      if (!me.admin) return send({ error: '没有打开工作流市场：admin role required', code: 'AUTH-403', ok: false, outcome: 'refused' }, 403);
      hubMarket = body.open === true;
      return send({ ok: true, profile: body.profile, open: hubMarket });
    }
    if (pathname === '/api/workflow-market/copy') {
      if (method === 'GET') return send(marketCopy(searchParams.get('as') || 'tidy'));
      const copy = marketCopy(String(body.as));
      if (body.reviewHash !== copy.reviewHash || body.contentHash !== copy.contentHash) return send({ error: 'stale', code: 'stale-preview', preview: copy }, 409);
      publics.set(copy.as, { name: copy.as, publisher: 'Owner', publisherId: me.id, status: 'active', derivedFrom: copy.derivedFrom,
        versions: [{ version: 1, files: tidyFiles, publishedAt: '2026-12-07T09:00:00Z' }] });
      installs.set(copy.as, 1);
      return send({ ok: true, profile: 'public', name: copy.as, version: 1, contentHash: copy.contentHash, derivedFrom: copy.derivedFrom });
    }
    if (pathname === '/api/workflow-drafts' && method === 'POST') {
      if (await held('create')) return;
      const name = String(body.name);
      if (lanes[name]?.source === 'builtin') return send({ error: `${name} 与内置工作流同名。`, code: 'name-builtin' }, 409);
      const from = body.from as Json;
      if (from.source === 'public' && options.looser && from.name === 'team-review' && body.confirmRelaxations !== true && (from.version ?? 2) === 2) {
        return send({ error: 'team-review 的步骤权限比默认宽松，确认后才能克隆。', code: 'relaxations', ok: false, outcome: 'refused', looser }, 409);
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
      const before = from === 'published' ? (draft.published ? draft.revs[draft.published.rev - 1].files : {}) : draft.revs[Number(from) - 1].files;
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
      if (options.oldHub) return send({ error: options.hubIssue ?? absentText, code: 'registry-absent' }, 501);
      return send(preview(draft, undefined, searchParams.get('install') === '1'));
    }
    if (draft && draftMatch![2] === 'publish' && method === 'POST') {
      if (await held('publish')) return;
      if (staleOnce) {
        staleOnce = false;
        return send({ error: '预览已过期。', code: 'stale-preview', preview: preview(draft, `review-${head(draft).rev}b`) }, 409);
      }
      if (body.reviewHash !== `review-${head(draft).rev}b` && options.staleOnce) return send({ error: 'stale', code: 'stale-preview', preview: preview(draft) }, 409);
      const target: Public = publics.get(draft.lane) ?? { name: draft.lane, publisher: 'Owner', publisherId: me.id, status: 'active' as const, derivedFrom: draft.derivedFrom,
        versions: [] };
      const version = (target.versions.at(-1)?.version ?? 0) + 1;
      target.versions.push({ version, files: head(draft).files, publishedAt: '2026-12-05T09:00:00Z' });
      // A new lane published with install is installed for every project in the same step.
      if (version === 1 && body.install === true) installs.set(draft.lane, 1);
      publics.set(draft.lane, target);
      draft.published = { profile: 'public', version, rev: head(draft).rev };
      draft.editing = true;
      return send({ ok: true, lane: draft.lane, profile: 'public', version, contentHash: `sha256:hash-${head(draft).rev}` });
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
  return { requests, bodies, drafts, publics, installs, repinned, aiTurn, analyses };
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
// One list of lanes (全部), then the drafts; its built-in rows carry the 内置 badge, the rest (installed, local) do not.
type Group = '工作流' | '内置工作流' | '已安装' | '草稿';
const region = (page: Page, name: '工作流' | '草稿') => list(page).getByRole('region', { name: name === '工作流' ? '全部工作流' : name, exact: true });
const builtinBadge = (page: Page) => page.locator('.wf-badge', { hasText: /^内置$/ });
const group = (page: Page, name: Group) => name === '草稿' || name === '工作流' ? region(page, name)
  : name === '内置工作流' ? region(page, '工作流').locator('li').filter({ has: builtinBadge(page) })
    : region(page, '工作流').locator('li').filter({ hasNot: builtinBadge(page) });
const names = (page: Page, name: Group) => group(page, name).locator('.wf-row strong');
const detail = (page: Page) => page.getByRole('region', { name: '工作流详情' });
const editor = (page: Page) => page.locator('section.wf-editor');
const title = (page: Page) => detail(page).locator('.wf-detail-head h2');
const market = (page: Page) => page.getByRole('dialog', { name: '工作流市场' });

test('a host that ships no lanes and installs none: the empty list offers 初始化车道, and the official lanes it installs are listed', async ({ page }) => {
  const { bodies } = await fakeHost(page, { noLanes: true });
  await page.goto(url);
  await expect(region(page, '工作流')).toContainText('还没有工作流：主机不自带工作流');
  await region(page, '工作流').getByRole('button', { name: '初始化车道' }).click();
  await expect(names(page, '已安装')).toHaveText(['team-review']);
  await expect(region(page, '工作流').getByRole('status')).toHaveCount(0);
  expect(bodies.some(row => row.path === '/api/workflow-market/init' && row.method === 'POST')).toBe(true);
});

test('lists the built-in and the installed workflows of the picked workspace — the local ones among the installed, marked 本地 — then the drafts, and searches them', async ({ page }, info) => {
  const { requests } = await fakeHost(page);
  await page.goto(url);
  await expect(page.getByRole('heading', { name: '工作流', exact: true })).toBeVisible();
  // One list of lanes — built-in first, then the installed and the local ones — then the drafts: nothing else.
  await expect(list(page).getByRole('region')).toHaveCount(2);
  await expect(list(page).locator('section > h2')).toHaveText(['全部', '草稿']);
  await expect(page.getByRole('button', { name: '初始化车道' })).toHaveCount(0);
  await expect(names(page, '内置工作流')).toHaveText(['develop', 'epic', 'integrate', 'micro', 'release']);
  // The AIHub's lane installs (every project's): the version new work items pin and a newer one; then the local lanes.
  await expect(names(page, '已安装')).toHaveText(['team-review', 'broken', 'notes', 'release']);
  await expect(group(page, '已安装').getByRole('button', { name: /^team-review/ })).toContainText('已安装 v1有新版本 v2');
  await expect(group(page, '已安装').getByRole('button', { name: /^team-review/ })).not.toContainText('本地');
  for (const name of ['broken', 'notes', 'release']) await expect(group(page, '已安装').getByRole('button', { name: new RegExp(`^${name}`) })).toContainText('本地');
  await expect(group(page, '草稿')).toContainText('没有草稿');
  expect(requests).toContain(`GET /api/workflows?${new URLSearchParams({ workspace: home })}`);
  // Each local row: its step count and what is wrong with it — a built-in of the same name hides it (WFC-122), or pf refuses it.
  await expect(group(page, '已安装').getByRole('button', { name: /^release/ })).toContainText('被内置遮蔽');
  await expect(group(page, '已安装').getByRole('button', { name: /^broken/ })).toContainText('校验失败 2');
  // The page's line under its title: one sentence (UI-COPY R2); its actions: 工作流市场 and 新建工作流.
  await expect(page.locator('.work-page-head p')).toHaveText('工单按工作流执行。');
  await expect(group(page, '内置工作流').getByRole('button', { name: /^develop/ })).toContainText('6 步');
  await expect(page.getByRole('button', { name: '新建工作流' })).toBeVisible();
  await expect(page.getByRole('button', { name: '工作流市场' })).toBeVisible();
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
  // Another workspace: no local lane and no AIHub mapped here; the built-in ones stay.
  await page.getByRole('button', { name: '工作空间：polyforge' }).click();
  await page.getByRole('radio', { name: 'web' }).click();
  await expect(names(page, '已安装')).toHaveCount(0);
  await expect(names(page, '内置工作流')).toHaveCount(5);
  expect(requests).toContain(`GET /api/workflows?${new URLSearchParams({ workspace: '/workspace/web' })}`);
});

test('a built-in workflow is read-only: its DAG, step table, documents and checks; cloning it starts a draft with its derivation', async ({ page }, info) => {
  const { bodies } = await fakeHost(page);
  await page.goto(url);
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await expect(title(page)).toHaveText('develop');
  await expect(detail(page)).toContainText('内置 · 只读');
  await expect(detail(page).getByRole('button', { name: '克隆', exact: true })).toBeVisible();
  await expect(detail(page).getByRole('button', { name: /^(编辑|删除|复制为草稿)$/ })).toHaveCount(0);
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
  await detail(page).getByRole('button', { name: '克隆', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  const name = dialog.getByRole('textbox', { name: '名称' });
  await expect(name).toHaveValue('develop-copy');
  await expect(dialog.getByRole('combobox', { name: '起点' })).toHaveValue('builtin:develop');
  // A built-in's name would never run (the built-in wins); the name rule is the host's.
  await name.fill('develop');
  await expect(dialog.getByText('与内置工作流同名', { exact: false })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '新建草稿' })).toBeDisabled();
  await name.fill('Docs Flow');
  await expect(dialog.getByText('名称须以小写字母开头', { exact: false })).toBeVisible();
  // A public workflow's name is taken for good (a deleted one's too).
  await name.fill('team-review');
  await expect(dialog.getByText('AIHub 上已有公共工作流 team-review', { exact: false })).toBeVisible();
  await name.fill('old-flow');
  await expect(dialog.getByText('AIHub 上已有公共工作流 old-flow', { exact: false })).toBeVisible();
  await name.fill('docs-flow');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).getByRole('heading', { name: /^docs-flow/ })).toBeVisible();
  // The clone keeps where it came from: its first publish carries it.
  await expect(editor(page).getByRole('heading', { name: /^docs-flow/ })).toContainText('克隆自 builtin:develop@dev');
  expect(bodies.filter(item => item.path === '/api/workflow-drafts')).toEqual([{ path: '/api/workflow-drafts', method: 'POST',
    body: { workspace: home, name: 'docs-flow', from: { source: 'builtin', lane: 'develop' } } }]);
});

async function openCopy(page: Page) {
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '克隆', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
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
  await expect(editor(page).getByRole('button', { name: '发布到 AIHub…' })).toBeDisabled();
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
  await expect(editor(page).getByRole('button', { name: '发布到 AIHub…' })).toBeEnabled();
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

  // 发布审阅: the host's fresh preview; every script in full and each high-risk key confirmed one by one.
  await editor(page).getByRole('button', { name: '发布到 AIHub…' }).click();
  const review = page.getByRole('dialog', { name: '发布到 AIHub：docs-flow' });
  const publish = review.getByRole('button', { name: '发布为 v1' });
  // A new public workflow on the workspace's one AIHub (no choice to make), its derivation carried.
  await expect(review).toContainText('发布到 AIHub public 的公共工作流 docs-flow：新的公共工作流，第一个版本 v1。');
  await expect(review).toContainText('派生自 builtin:develop@dev#sha256:aa');
  await expect(review.getByRole('combobox', { name: '发布到' })).toHaveCount(0);
  await expect(review.getByLabel('脚本 scripts/lint.py 全文')).toHaveText(lintPy.replace(/\n$/, ''));
  await expect(review.locator('.wf-review-items li[data-kind="script"]')).toHaveCSS('border-top-color', 'rgb(156, 51, 65)');
  await expect(review.getByRole('region', { name: '模拟摘要' })).toContainText('3/4 通过');
  await expect(review.getByRole('region', { name: '模拟摘要' })).toContainText('stuck搁置');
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
    { rev: 3, profile: 'public', base: 0, contentHash: 'sha256:hash-3', reviewHash: 'review-3' },
    { rev: 3, profile: 'public', base: 0, contentHash: 'sha256:hash-3', reviewHash: 'review-3b' },
  ]);
  // The page shows the new public workflow; the draft stays (it now continues that workflow) and holds nothing unpublished.
  await expect(title(page)).toHaveText('docs-flow');
  await expect(detail(page)).toContainText('公共 · AIHub public · v1');
  await expect(names(page, '草稿')).toHaveText(['docs-flow']);
  await expect(group(page, '草稿').getByRole('button', { name: /^docs-flow/ })).toContainText('编辑公共工作流 · rev 3 · 已发布 v1');
  // Published without install: not among the installed; nothing was written into the workspace, its local lanes are as they were.
  await expect(names(page, '已安装')).toHaveText(['team-review', 'broken', 'notes', 'release']);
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

test('a local workflow is read-only: kept by hand in the workspace, copied into a draft — under its own name too, which moves it to AIHub', async ({ page }) => {
  const { bodies, requests } = await fakeHost(page);
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^notes/ }).click();
  await expect(detail(page)).toContainText('本地 · 仅映射这个工作空间的主机可执行');
  await expect(detail(page).getByRole('note')).toContainText('本地工作流请在工作空间里手工维护（.polyforge/workflows/notes/）');
  await expect(detail(page).getByRole('button', { name: /^(编辑|删除|继续编辑草稿|克隆)$/ })).toHaveCount(0);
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
  // A lane a built-in of its name hides never runs: copy it under another name.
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

test('发布审阅 and 放弃草稿 close at any time: the preview read is aborted, a publish finishes with a toast, a refused discard says why in a toast', async ({ page }) => {
  const publish = Promise.withResolvers<void>();
  const discard = Promise.withResolvers<void>();
  await fakeHost(page, { busyOnce: true, hold: { publishPreview: new Promise(() => {}), publish: publish.promise, discard: discard.promise } });
  await page.goto(url);
  await page.getByRole('button', { name: '新建工作流' }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  await dialog.getByRole('textbox', { name: '名称' }).fill('quick');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).locator('.wf-editor-status')).toHaveText('✓ rev 1 已校验');

  const review = page.getByRole('dialog', { name: '发布到 AIHub：quick' });
  await editor(page).getByRole('button', { name: '发布到 AIHub…' }).click();
  await expect(review.getByRole('status')).toHaveText('正在重新校验并生成发布预览…');
  const previewDropped = aborted(page, 'GET', /^\/api\/workflow-drafts\/[0-9a-z]+\/publish$/);
  await review.getByRole('button', { name: '取消' }).click();
  await expect(review).toBeHidden();
  await previewDropped;

  await editor(page).getByRole('button', { name: '发布到 AIHub…' }).click();
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await review.getByRole('button', { name: '发布为 v1' }).click();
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
    await expect(detail(page).getByRole('button', { name: '克隆', exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('wfc-builtin-detail-390.png'), fullPage: true });
    await detail(page).getByRole('button', { name: '返回列表' }).click();
    // A public workflow's versions read on a phone too, without a clone, an install or a delete.
    await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
    const versions = detail(page).getByRole('region', { name: '历史版本' }).getByRole('listitem');
    await expect(versions).toHaveCount(2);
    await versions.nth(1).getByRole('button', { name: '查看' }).click();
    await expect(detail(page).getByRole('region', { name: 'v1 与最新版本的差异' })).toBeVisible();
    await expect(detail(page).getByRole('button', { name: /^(克隆|编辑新版本|安装…|删除…|从此版本克隆…)$/ })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('wfc-public-detail-390.png'), fullPage: true });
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
    await expect(editor(page).getByRole('button', { name: /^(发布到 AIHub…|放弃草稿|手动编辑|收起 AI 对话)$/ })).toHaveCount(0);
    await editor(page).getByRole('region', { name: 'docs-flow 草稿步骤图' }).getByRole('button', { name: '步骤 build' }).click();
    await expect(editor(page).getByRole('region', { name: '步骤 build 检查器' })).toContainText('工具权限 access文件 不限（默认） · 联网 开 · 禁止 无（默认）');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('wfc-editor-390.png'), fullPage: true });
  });
});

test.describe('on a phone, an AIHub\'s market switch', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });

  test('reads only, even for its admin', async ({ page }, info) => {
    await fakeHost(page, { admin: true });
    await page.goto(url);
    await page.getByRole('button', { name: '工作流市场' }).click();
    const state = market(page).getByRole('group', { name: 'AIHub public 的工作流市场' });
    await expect(state).toContainText('工作流市场：已关闭');
    await expect(state.getByRole('switch')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('wfmarket-switch-390.png') });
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

test.describe('on a phone, an installed workflow its author deleted', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });

  test('reads its versions under 已安装 but cannot be cloned', async ({ page }) => {
    const { installs } = await fakeHost(page);
    installs.set('old-flow', 1);
    await page.goto(url);
    await group(page, '已安装').getByRole('button', { name: /^old-flow/ }).click();
    await expect(list(page)).toBeHidden();
    await expect(detail(page)).toContainText('作者已删除，不再更新');
    const versions = detail(page).getByRole('region', { name: '历史版本' }).getByRole('listitem');
    await expect(versions).toHaveCount(1);
    await versions.first().getByRole('button', { name: '查看' }).click();
    await expect(versions.first()).toContainText('v1 就是最新版本。');
    await expect(detail(page).getByRole('button', { name: /^(克隆|从此版本克隆…|安装…)$/ })).toHaveCount(0);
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

test('a window narrower than 900 px edits in one column: the conversation folds away, a hand edit and a publish go through', async ({ page }, info) => {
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
  await editor(page).getByRole('button', { name: '发布到 AIHub…' }).click();
  const review = page.getByRole('dialog', { name: '发布到 AIHub：docs-flow' });
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await review.getByRole('button', { name: '发布为 v1' }).click();
  await expect(page.getByText('已发布 docs-flow v1')).toBeVisible();
  expect(bodies.filter(item => item.path.endsWith('/publish')).map(item => item.body)).toEqual([
    { rev: 3, profile: 'public', base: 0, contentHash: 'sha256:hash-3', reviewHash: 'review-3' }]);
  await expect(title(page)).toHaveText('docs-flow');
});

test('a public workflow: its versions read and compared with the newest; a clone from one records it; its publisher continues it with 编辑新版本', async ({ page }, info) => {
  const { bodies } = await fakeHost(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  await expect(detail(page).locator('.wf-detail-head p')).toContainText('公共 · AIHub public · v2 · 发布者 林');
  await expect(detail(page)).toContainText('派生自 builtin:develop@v0.3.0#sha256:ab');
  // Installed for every project, with a newer version there.
  await expect(detail(page).getByRole('list', { name: '安装' })).toContainText('所有项目已安装 v1有新版本 v2');
  // Not its publisher, not an admin: no 删除, no 编辑新版本.
  await expect(detail(page).getByRole('button', { name: /^(删除…|编辑新版本)$/ })).toHaveCount(0);
  const versions = detail(page).getByRole('region', { name: '历史版本' }).getByRole('list', { name: '版本列表' }).getByRole('listitem');
  await expect(versions.locator('.wf-history-name strong')).toHaveText(['v2', 'v1']);
  await expect(versions.first()).toContainText('最新');
  await versions.nth(1).getByRole('button', { name: '查看' }).click();
  const shown = versions.nth(1).getByRole('region', { name: 'v1 的内容' });
  await expect(shown).toContainText('从 v1 到最新的 v2 的改动');
  const changes = shown.getByRole('region', { name: 'v1 与最新版本的差异' });
  await expect(changes.locator('summary code')).toHaveText(['steps/check.md', 'workflow.yaml']);
  await expect(changes.getByLabel('workflow.yaml 的改动').locator('[data-kind="add"]')).toHaveText(['+  - id: check']);
  await page.screenshot({ path: info.outputPath('wfreg-public-versions-1280.png') });
  await shown.getByRole('button', { name: '文件', exact: true }).click();
  await expect(shown.getByRole('region', { name: '文档' }).getByRole('heading', { name: 'team-review' })).toBeVisible();

  // A clone from v1: a draft under a new name; the derivation goes with its first publish.
  await versions.nth(1).getByRole('button', { name: '从此版本克隆…' }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  await expect(dialog.getByRole('textbox', { name: '名称' })).toHaveValue('team-review-copy');
  await expect(dialog.getByRole('combobox', { name: '起点' })).toHaveValue('public:public:team-review');
  // Its own name would add a version to someone else's workflow: only its publisher does that.
  await dialog.getByRole('textbox', { name: '名称' }).fill('team-review');
  await expect(dialog.getByText('team-review 不是你发布的', { exact: false })).toBeVisible();
  await dialog.getByRole('textbox', { name: '名称' }).fill('my-review');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).getByRole('heading', { name: /^my-review/ })).toContainText('克隆自 team-review@v1');
  expect(bodies.filter(item => item.path === '/api/workflow-drafts').map(item => item.body)).toEqual([
    { workspace: home, name: 'my-review', from: { source: 'public', profile: 'public', name: 'team-review', version: 1 } }]);
  await editor(page).getByRole('button', { name: '发布到 AIHub…' }).click();
  const review = page.getByRole('dialog', { name: '发布到 AIHub：my-review' });
  await expect(review).toContainText('派生自 team-review@v1');
  await review.getByRole('button', { name: '取消' }).click();
  await editor(page).getByRole('button', { name: '返回列表' }).click();

  // My own published workflow: 编辑新版本 is a draft of it under its name; its publish is the next version, based on the newest.
  await group(page, '草稿').getByRole('button', { name: /^my-review/ }).click();
  await editor(page).getByRole('button', { name: '发布到 AIHub…' }).click();
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await review.getByRole('button', { name: '发布为 v1' }).click();
  await expect(title(page)).toHaveText('my-review');
  await expect(detail(page).getByRole('button', { name: '删除…' })).toBeVisible();
  await detail(page).getByRole('button', { name: '编辑新版本' }).click();
  await expect(dialog.getByRole('textbox', { name: '名称' })).toHaveValue('my-review');
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).getByRole('heading', { name: /^my-review/ })).toContainText('编辑公共工作流（来自 v1）');
  await editor(page).getByRole('button', { name: '手动编辑' }).click();
  await editor(page).getByRole('combobox', { name: '文件' }).selectOption('README.md');
  await editor(page).getByRole('textbox', { name: 'README.md 内容' }).fill('# my-review\n\n第二版。\n');
  await editor(page).getByRole('button', { name: '保存为新版本' }).click();
  await expect(editor(page).getByRole('heading', { name: /^my-review/ })).toContainText('草稿 rev 2');
  await editor(page).getByRole('button', { name: '发布到 AIHub…' }).click();
  await expect(review).toContainText('新版本 v2，基于 v1（发布者 Owner）');
  await expect(review.getByRole('region', { name: '完整改动' })).toContainText('完整改动（对比 v1）');
  await expect(review.getByRole('region', { name: '发布改动' }).locator('summary code')).toHaveText(['README.md']);
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await review.getByRole('button', { name: '发布为 v2' }).click();
  await expect(page.getByText('已发布 my-review v2')).toBeVisible();
  expect(bodies.filter(item => item.path.endsWith('/publish')).map(item => [item.body.base, item.body.profile])).toEqual([[0, 'public'], [1, 'public']]);
});

test('工作流市场 lists the AIHub\'s lanes and the public AIHub\'s: one is viewed in the page or installed for every project; a public one is copied after its review, the hash and the script confirmed one by one', async ({ page }, info) => {
  const { bodies, installs, publics } = await fakeHost(page, { market: 'open' });
  await page.goto(url);
  await page.getByRole('button', { name: '工作流市场' }).click();
  const dialog = market(page);
  await expect(dialog.getByRole('tab')).toHaveText(['AIHub public', '公开 AIHub']);
  // The workspace's AIHub: every lane of it, which are installed, and the action each takes.
  const hubPane = dialog.getByRole('region', { name: 'AIHub public' });
  await expect(hubPane.locator('li strong')).toHaveText(['lab-check', 'team-review']);
  await expect(hubPane.locator('li[data-market="team-review"]')).toContainText('已安装 v1有新版本 v2');
  await expect(hubPane.locator('li[data-market="team-review"]').getByRole('button', { name: '升级…' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('wfmarket-hub-1440.png') });
  // 查看: the page's detail; 安装…: the install of the newest version for every project.
  await hubPane.locator('li[data-market="lab-check"]').getByRole('button', { name: '查看' }).click();
  await expect(dialog).toBeHidden();
  await expect(title(page)).toHaveText('lab-check');
  await page.getByRole('button', { name: '工作流市场' }).click();
  await market(page).getByRole('region', { name: 'AIHub public' }).locator('li[data-market="lab-check"]').getByRole('button', { name: '安装…' }).click();
  const install = page.getByRole('dialog', { name: '安装 lab-check v1' });
  await expect(install).toContainText('这个 AIHub 上所有项目的新工单都可以选它');
  await install.getByRole('button', { name: '安装', exact: true }).click();
  await expect(install).toBeHidden();
  expect(bodies.filter(item => item.path === '/api/workflow-installs').map(item => item.body)).toEqual([
    { profile: 'public', name: 'lab-check', version: 1, repinUnclaimed: true, confirmRelaxations: false }]);
  expect(installs.get('lab-check')).toBe(1);
  await expect(names(page, '已安装')).toContainText(['lab-check']);

  // The public AIHub's market: an http address is marked unencrypted; its lane is copied after its review.
  await page.getByRole('button', { name: '工作流市场' }).click();
  await market(page).getByRole('tab', { name: '公开 AIHub' }).click();
  const pub = market(page).getByRole('region', { name: '公开 AIHub' });
  await expect(pub).toContainText('http://market.example未加密连接');
  await expect(pub.getByRole('note')).toContainText('安装前请逐项核对内容哈希和每个脚本');
  await expect(pub.locator('li strong')).toHaveText(['tidy']);
  await page.screenshot({ path: info.outputPath('wfmarket-public-1440.png') });
  await pub.locator('li[data-market="tidy"]').getByRole('button', { name: '查看并安装…' }).click();
  const copy = page.getByRole('dialog', { name: '从公开 AIHub 安装 tidy' });
  await expect(copy).toContainText('未加密连接');
  const items = copy.getByRole('region', { name: '需要逐项确认' });
  await expect(items).toContainText('需要逐项确认（2）');
  await expect(items).toContainText('内容哈希 sha256:tidy1');
  await expect(items.locator('pre.wf-script')).toHaveText('print("tidy")\n');
  const go = copy.getByRole('button', { name: '复制并安装' });
  await expect(go).toBeDisabled();
  await items.getByRole('checkbox', { name: '已审阅 scripts/tidy.py' }).check();
  await expect(go).toBeDisabled();
  await items.getByRole('checkbox', { name: '已审阅 sha256:tidy1' }).check();
  await expect(go).toBeEnabled();
  await page.screenshot({ path: info.outputPath('wfmarket-copy-1440.png') });
  await go.click();
  await expect(copy).toBeHidden();
  await expect(toastText(page)).toHaveText('已安装 tidy v1，AIHub public 的所有项目都可以选它');
  expect(bodies.filter(item => item.path === '/api/workflow-market/copy').map(item => item.body)).toEqual([{ workspace: home, profile: 'public',
    url: 'http://market.example', name: 'tidy', version: 1, as: 'tidy', contentHash: 'sha256:tidy1', reviewHash: 'review-tidy' }]);
  expect([publics.get('tidy')?.derivedFrom, installs.get('tidy')]).toEqual(['market:http://market.example/tidy@v1#sha256:tidy1', 1]);
  // Installed: it is among the installed lanes, and the market says where its copy went.
  await expect(names(page, '已安装')).toContainText(['tidy']);
  await expect(market(page).getByRole('region', { name: '公开 AIHub' }).locator('li[data-market="tidy"]')).toContainText('已安装到 AIHub public');
  // Copied again: the name is taken; another name reviews clean.
  await market(page).getByRole('region', { name: '公开 AIHub' }).locator('li[data-market="tidy"]').getByRole('button', { name: '查看并安装…' }).click();
  await expect(copy).toContainText('不能安装：tidy is already published (newest v1)');
  await copy.getByRole('textbox', { name: '名字' }).fill('tidy-2');
  await copy.getByRole('textbox', { name: '名字' }).press('Enter');
  await expect(copy.getByRole('alert')).toHaveCount(0);
  await expect(copy.getByRole('region', { name: '需要逐项确认' })).toContainText('内容哈希 sha256:tidy-2');
});

test('工作流市场: the version this host\'s release names is 官方 and copies after a summary, nothing to tick; a lane no version of which runs here says why', async ({ page }, info) => {
  const { bodies } = await fakeHost(page, { market: 'open', marketOfficial: true });
  await page.goto(url);
  await page.getByRole('button', { name: '工作流市场' }).click();
  await market(page).getByRole('tab', { name: '公开 AIHub' }).click();
  const pub = market(page).getByRole('region', { name: '公开 AIHub' });
  const tidy = pub.locator('li[data-market="tidy"]');
  await expect(tidy).toContainText('v1 · 公开');
  await expect(tidy).toContainText('官方有新版本 v2');
  const ahead = pub.locator('li[data-market="ahead"]');
  await expect(ahead).toContainText('最新 v1 需要契约 3，本主机支持 1–2，请升级主机。');
  await expect(ahead.getByRole('button', { name: '查看并安装…' })).toBeDisabled();
  await page.screenshot({ path: info.outputPath('wfmarket-official-1440.png') });
  await tidy.getByRole('button', { name: '查看并安装…' }).click();
  const copy = page.getByRole('dialog', { name: '从公开 AIHub 安装 tidy' });
  const summary = copy.getByRole('region', { name: '官方工作流' });
  await expect(summary).toContainText('官方 不必逐项确认');
  await expect(summary).toContainText('sha256:tidy1');
  await expect(copy.getByRole('region', { name: '需要逐项确认' })).toHaveCount(0);
  await expect(copy.getByRole('checkbox')).toHaveCount(0);
  await expect(copy).not.toContainText('请逐项核对内容哈希和每个脚本');
  await copy.getByRole('button', { name: '复制并安装' }).click();
  await expect(copy).toBeHidden();
  expect(bodies.filter(item => item.path === '/api/workflow-market/copy').map(item => [item.body.name, item.body.version, item.body.contentHash])).toEqual([['tidy', 1, 'sha256:tidy1']]);
  // Under another name the copy is other content: reviewed item by item.
  await market(page).getByRole('region', { name: '公开 AIHub' }).locator('li[data-market="tidy"]').getByRole('button', { name: '查看并安装…' }).click();
  await copy.getByRole('textbox', { name: '名字' }).fill('tidy-2');
  await copy.getByRole('textbox', { name: '名字' }).press('Enter');
  await expect(copy.getByRole('region', { name: '需要逐项确认' })).toContainText('内容哈希 sha256:tidy-2');
});

test('工作流市场: a public AIHub that closed its market says so; one turned off in 设置 is not listed; a key that may not install sees why', async ({ page }) => {
  await fakeHost(page, { market: 'closed', noInstall: true });
  await page.goto(url);
  await page.getByRole('button', { name: '工作流市场' }).click();
  const hubPane = market(page).getByRole('region', { name: 'AIHub public' });
  await expect(hubPane.locator('li[data-market="lab-check"]').getByRole('button', { name: '安装…' })).toBeDisabled();
  await expect(hubPane.locator('li[data-market="lab-check"]').getByRole('button', { name: '安装…' })).toHaveAttribute('title', '安装工作流要 AIHub 管理员或项目维护者。');
  await market(page).getByRole('tab', { name: '公开 AIHub' }).click();
  await expect(market(page).getByRole('region', { name: '公开 AIHub' })).toContainText('这个 AIHub 没有开放工作流市场。');
});

test('工作流市场 turned off in 设置 lists only the workspace\'s AIHubs', async ({ page }) => {
  await fakeHost(page, { market: 'off' });
  await page.goto(url);
  await page.getByRole('button', { name: '工作流市场' }).click();
  await expect(market(page).getByRole('tab')).toHaveText(['AIHub public']);
  await expect(market(page)).toContainText('公开的 AIHub 已在设置里关闭。');
});

test('工作流市场: an AIHub\'s admin opens its market after a confirmation that anyone reaching it reads its lanes, and closes it', async ({ page }, info) => {
  const { bodies } = await fakeHost(page, { admin: true });
  await page.goto(url);
  await page.getByRole('button', { name: '工作流市场' }).click();
  const state = market(page).getByRole('group', { name: 'AIHub public 的工作流市场' });
  await expect(state).toContainText('工作流市场：已关闭');
  await state.getByRole('switch', { name: '开放 AIHub public 的工作流市场' }).click();
  // Opening asks first; cancelling changes nothing.
  const ask = page.getByRole('dialog', { name: '开放 AIHub public 的工作流市场？' });
  await expect(ask).toContainText('任何能访问这个 AIHub 的人都能匿名读取它所有在用的工作流');
  await page.screenshot({ path: info.outputPath('wfmarket-switch-confirm-1440.png') });
  await ask.getByRole('button', { name: '取消' }).click();
  await expect(ask).toBeHidden();
  expect(bodies.filter(item => item.path === '/api/workflow-market')).toEqual([]);
  await expect(state.getByRole('switch')).not.toBeChecked();
  await state.getByRole('switch').click();
  await page.getByRole('dialog', { name: '开放 AIHub public 的工作流市场？' }).getByRole('button', { name: '开放' }).click();
  await expect(state).toContainText('工作流市场：已开放');
  await expect(state.getByRole('switch')).toBeChecked();
  await page.screenshot({ path: info.outputPath('wfmarket-switch-open-1440.png') });
  // Closing needs no confirmation.
  await state.getByRole('switch').click();
  await expect(state).toContainText('工作流市场：已关闭');
  expect(bodies.filter(item => item.path === '/api/workflow-market').map(item => [item.method, item.body])).toEqual([
    ['PUT', { workspace: home, profile: 'public', open: true }], ['PUT', { workspace: home, profile: 'public', open: false }]]);
});

test('工作流市场: a key that is not the AIHub\'s admin sees its market\'s state and that switching it needs an admin, with no switch', async ({ page }, info) => {
  await fakeHost(page, { hubMarket: true });
  await page.goto(url);
  await page.getByRole('button', { name: '工作流市场' }).click();
  const state = market(page).getByRole('group', { name: 'AIHub public 的工作流市场' });
  await expect(state).toContainText('工作流市场：已开放');
  await expect(state).toContainText('需 admin');
  await expect(state.getByRole('switch')).toHaveCount(0);
  await expect(state.getByRole('button')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('wfmarket-switch-member-1440.png') });
});

test('a new lane is every member\'s; its first publish installs it for every project only when asked', async ({ page }) => {
  const { bodies, installs } = await fakeHost(page);
  await page.goto(url);
  await page.getByRole('button', { name: '新建工作流' }).click();
  const create = page.getByRole('dialog', { name: '新建工作流' });
  await create.getByRole('textbox', { name: '名称' }).fill('quick');
  await create.getByRole('button', { name: '新建草稿' }).click();
  await editor(page).getByRole('button', { name: '发布到 AIHub…' }).click();
  const review = page.getByRole('dialog', { name: '发布到 AIHub：quick' });
  await expect(review.getByRole('group', { name: '范围' })).toHaveCount(0);
  const install = review.getByRole('checkbox', { name: /^发布后安装给 AIHub public 的所有项目/ });
  await expect(install).not.toBeChecked();
  await install.check();
  await expect(install).toBeChecked();
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await review.getByRole('button', { name: '发布为 v1' }).click();
  await expect(page.getByText('已发布 quick v1并安装给所有项目')).toBeVisible();
  expect(bodies.filter(item => item.path.endsWith('/publish')).map(item => item.body.install)).toEqual([true]);
  expect(installs.get('quick')).toBe(1);
  await expect(names(page, '已安装')).toContainText(['quick']);
});

test('删除 is offered to a workflow\'s publisher or an admin only, takes its name typed, and leaves a readable, clonable tombstone', async ({ page }, info) => {
  const { bodies, requests } = await fakeHost(page, { admin: true });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '删除…' }).click();
  const confirm = page.getByRole('dialog', { name: '删除公共工作流 team-review？' });
  await expect(confirm).toContainText('它的 2 个版本都保留，仍可查看和克隆；已钉住它的工单照常执行。它现在已安装，所有项目的新工单都不能再选它。');
  const remove = confirm.getByRole('button', { name: '删除', exact: true });
  await expect(remove).toBeDisabled();
  await confirm.getByRole('textbox', { name: '输入名字确认' }).fill('team');
  await expect(remove).toBeDisabled();
  await confirm.getByRole('textbox', { name: '输入名字确认' }).fill('team-review');
  await page.screenshot({ path: info.outputPath('wfreg-delete-1440.png') });
  await remove.click();
  await expect(confirm).toBeHidden();
  await expect(toastText(page)).toHaveText('已删除公共工作流 team-review');
  expect(requests).toContain(`DELETE /api/public-workflows/team-review?${new URLSearchParams({ profile: 'public', confirm: 'team-review' })}`);
  // Its install says so; it is never offered again, but its versions read and it can be cloned to keep it going.
  await expect(group(page, '已安装').getByRole('button', { name: /^team-review/ })).toContainText('作者已删除，不再更新');
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  await expect(detail(page).locator('.wf-detail-head p')).toContainText('作者已删除，不再更新');
  await expect(detail(page).getByRole('button', { name: /^(安装…|升级…|删除…)$/ })).toHaveCount(0);
  await detail(page).getByRole('button', { name: '克隆', exact: true }).click();
  await page.getByRole('dialog', { name: '新建工作流' }).getByRole('textbox', { name: '名称' }).fill('review-kept');
  await page.getByRole('dialog', { name: '新建工作流' }).getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).getByRole('heading', { name: /^review-kept/ })).toContainText('克隆自 team-review@v2');
  expect(bodies.at(-1)?.body).toEqual({ workspace: home, name: 'review-kept', from: { source: 'public', profile: 'public', name: 'team-review', version: 2 } });
});

test('安装 reviews the version on this host; an upgrade shows vN → vM and re-pins unclaimed work items unless unticked', async ({ page }, info) => {
  const install = Promise.withResolvers<void>();
  const { bodies, installs } = await fakeHost(page, { looser: true, hold: { install: install.promise } });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '升级…' }).click();
  // The newest version over the installed v1: an upgrade, for every project.
  const dialog = page.getByRole('dialog', { name: '升级 team-review：v1 → v2' });
  await expect(dialog).toContainText('这个 AIHub 上所有项目的新工单都可以选它');
  await expect(dialog.getByRole('region', { name: '改动', exact: true })).toContainText('v1 → v2 的改动');
  await expect(dialog.getByRole('region', { name: '安装改动' }).locator('summary code')).toHaveText(['steps/check.md', 'workflow.yaml']);
  // Its access looser than the default is confirmed before anything is written (OD-AM15).
  await expect(dialog.getByRole('region', { name: '放宽项' })).toContainText('步骤 check：network = open');
  const repin = dialog.getByRole('checkbox', { name: /同时改钉尚未认领的工单/ });
  await expect(repin).toBeChecked();
  await expect(dialog).toContainText('同时改钉尚未认领的工单（这个工作空间的项目里最多 3 张，已认领过的不改）');
  const upgrade = dialog.getByRole('button', { name: '升级', exact: true });
  await expect(upgrade).toBeDisabled();
  await dialog.getByText('我已确认这些放宽项').click();
  await expect(upgrade).toBeEnabled();
  await page.screenshot({ path: info.outputPath('wfreg-upgrade-1440.png') });
  await upgrade.click();
  await expect(dialog.getByRole('button', { name: '正在安装…' })).toBeDisabled();
  // A write: closing the dialog lets it finish; the toast says how many work items AIHub re-pinned.
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toBeHidden();
  install.resolve();
  await expect(toastText(page)).toHaveText('已升级 team-review v2，所有项目都可以选它，改钉了 2 张工单');
  expect(bodies.filter(item => item.path === '/api/workflow-installs').map(item => item.body)).toEqual([
    { profile: 'public', name: 'team-review', version: 2, repinUnclaimed: true, confirmRelaxations: true }]);
  expect(installs.get('team-review')).toBe(2);
});

// owner 12-06: the two cases read differently — a current AIHub whose database awaits the upgrade is "not enabled yet",
// an AIHub whose program predates the registry is "too old"; publishing and installing are greyed out in both.
for (const [what, issue, shot] of [
  ['its database awaits the upgrade', absentText, 'wfreg-unmigrated-hub-1440.png'],
  ['its program predates the registry', oldProgramText, 'wfreg-old-hub-1440.png'],
] as const) {
  test(`an AIHub without public workflows (${what}): the page says which and publishing and installing are greyed out`, async ({ page }, info) => {
    await fakeHost(page, { oldHub: true, hubIssue: issue, existingDraft: true });
    await page.goto(url);
    await expect(region(page, '工作流')).toContainText(issue);
    await expect(names(page, '已安装')).toHaveText(['broken', 'notes', 'release']);
    await page.screenshot({ path: info.outputPath(shot) });
    await group(page, '草稿').getByRole('button', { name: /^docs-flow/ }).click();
    await expect(editor(page).getByRole('note')).toHaveText(issue);
    await expect(editor(page).getByRole('button', { name: '发布到 AIHub…' })).toBeDisabled();
  });
}

test('the one-time migration offers a local lane the old editor published: reviewed, published to AIHub and installed, then no longer offered', async ({ page }, info) => {
  const { bodies } = await fakeHost(page, { migration: true });
  await page.goto(url);
  const notice = page.locator('.wf-migration');
  await expect(notice).toContainText('这些本地工作流由旧版编辑器发布过，可以一次性发布到 AIHub 并安装给所有项目（不会自动搬，本地的不动）');
  await notice.getByRole('button', { name: '发布到 AIHub 并安装…' }).click();
  const dialog = page.getByRole('dialog', { name: '发布 notes 到 AIHub 并安装' });
  // As a publish, installed for every project with v1: nothing to choose.
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await expect(dialog).toContainText('并安装给所有项目');
  const go = dialog.getByRole('button', { name: '发布并安装' });
  await expect(go).toBeDisabled();
  await dialog.getByText('我已审阅以上全部内容').click();
  await page.screenshot({ path: info.outputPath('wfreg-migrate-1440.png') });
  await go.click();
  await expect(dialog).toBeHidden();
  await expect(toastText(page)).toHaveText('已发布 notes v1，所有项目都可以选它');
  expect(bodies.filter(item => item.path === '/api/workflow-migrations').map(item => item.body)).toEqual([{ workspace: home, lane: 'notes', profile: 'public',
    contentHash: 'sha256:notes', reviewHash: 'review-notes', confirmRelaxations: false }]);
  await expect(notice).toHaveCount(0);
  // Installed, and the local lane stays as it was.
  await expect(names(page, '已安装')).toHaveText(['team-review', 'notes', 'broken', 'notes', 'release']);
});

test('a clone whose access is looser than the default is made only once that is confirmed', async ({ page }) => {
  const { bodies } = await fakeHost(page, { looser: true });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '克隆', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(dialog.getByRole('region', { name: '放宽项' })).toContainText('步骤 check：network = open');
  await expect(dialog.getByRole('button', { name: '新建草稿' })).toBeDisabled();
  await dialog.getByText('我已确认这些放宽项').click();
  await dialog.getByRole('button', { name: '新建草稿' }).click();
  await expect(editor(page).getByRole('heading', { name: /^team-review-copy/ })).toBeVisible();
  expect(bodies.filter(item => item.path === '/api/workflow-drafts').map(item => item.body.confirmRelaxations)).toEqual([undefined, true]);
});

test('without a signed-in host or a workspace the page says what is needed', async ({ page }) => {
  await fakeHost(page);
  await page.goto(`${url}?blocked=${encodeURIComponent('请先登录主机。')}`);
  await expect(page.getByText('请先登录主机。')).toBeVisible();
  await page.goto(`${url}?empty=1`);
  await expect(page.getByText('尚未添加工作空间', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '添加工作空间' })).toBeVisible();
});


// A lane analysis record as the station answers it (pf-station lane_analysis.ts), counted by hand: five tickets, three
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

test('分析 an installed lane someone else published: its statistics, versions, findings and the suggestions that stand on them; 改进 copies it for the project with the chosen ones', async ({ page }, info) => {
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
  // One of the two chosen; 改进 makes a copy (林 publishes team-review) for the project.
  await dialog.locator('[data-suggestion="F1"]').getByRole('checkbox').uncheck();
  await dialog.getByRole('button', { name: '改进（1 条）' }).click();
  const create = page.getByRole('dialog', { name: '改进工作流' });
  await expect(create.getByRole('textbox', { name: '名称' })).toHaveValue('team-review-polyforge');
  await expect(create.getByRole('combobox', { name: '起点' })).toHaveValue('public:public:team-review');
  await expect(create.getByRole('note')).toContainText('只有原发布者能加版本：改进做成副本，原作者以后的更新不会自动带过来');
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

test('改进 a built-in lane copies it under <lane>-<project> and says its upgrades will not reach the copy; a station that cannot read run summaries says why', async ({ page }) => {
  await fakeHost(page, { analyses: { starts: [analysisOf({ lane: 'develop' })] } });
  await page.goto(url);
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'develop');
  await dialog.getByRole('button', { name: '开始分析' }).click();
  await dialog.getByRole('button', { name: '改进（2 条）' }).click();
  const create = page.getByRole('dialog', { name: '改进工作流' });
  await expect(create.getByRole('textbox', { name: '名称' })).toHaveValue('develop-polyforge');
  await expect(create.getByRole('combobox', { name: '起点' })).toHaveValue('builtin:develop');
  await expect(create.getByRole('note')).toContainText('以后内置工作流 develop 升级不会自动带到这个副本；发布后，新工单要选新名字才会用它。');
  await create.getByRole('button', { name: '取消' }).click();
  // The next start finds an AIHub that keeps no run summaries.
  await detail(page).getByRole('button', { name: '分析' }).click();
  await dialog.getByRole('button', { name: '重新分析' }).click();
  await expect(dialog.getByRole('alert')).toContainText('没有开始分析：没有完成车道分析：DAEMON-503');
});

test('改进 an installed lane of the owner\'s continues it; its published version is offered for install at once, and 回到上一版 goes back to the one before', async ({ page }) => {
  const { bodies, installs } = await fakeHost(page, { installed: { 'lab-check': 1 }, analyses: { starts: [analysisOf({ lane: 'lab-check' })] } });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^lab-check/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  await analysisDialog(page, 'lab-check').getByRole('button', { name: '开始分析' }).click();
  await analysisDialog(page, 'lab-check').getByRole('button', { name: '改进（2 条）' }).click();
  const create = page.getByRole('dialog', { name: '改进工作流' });
  await expect(create.getByRole('textbox', { name: '名称' })).toHaveValue('lab-check');
  await expect(create.getByRole('note')).toHaveCount(0);
  await create.getByRole('button', { name: '新建草稿' }).click();
  await editor(page).getByRole('button', { name: '发布到 AIHub…' }).click();
  const review = page.getByRole('dialog', { name: '发布到 AIHub：lab-check' });
  await review.getByText('我已审阅以上全部改动', { exact: false }).click();
  await review.getByRole('button', { name: '发布为 v2' }).click();
  // Published, it is used only once installed: the install of v2 opens, re-pinning unclaimed work items.
  const upgrade = page.getByRole('dialog', { name: '升级 lab-check：v1 → v2' });
  await expect(upgrade.getByRole('checkbox', { name: /同时改钉尚未认领的工单/ })).toBeChecked();
  await upgrade.getByRole('button', { name: '升级', exact: true }).click();
  await expect(upgrade).toBeHidden();
  expect(installs.get('lab-check')).toBe(2);
  // 回到上一版: the same install, of v1.
  await detail(page).getByRole('button', { name: '回到上一版 v1…' }).click();
  const back = page.getByRole('dialog', { name: '回到 lab-check v1（当前 v2）' });
  await expect(back.getByRole('checkbox', { name: /同时改钉尚未认领的工单/ })).toBeChecked();
  await back.getByRole('button', { name: '回到这一版' }).click();
  await expect(page.locator('.desktop-toast')).toContainText('已换回 lab-check v1');
  expect(installs.get('lab-check')).toBe(1);
  expect(bodies.filter(item => item.path === '/api/workflow-installs').map(item => [item.body.name, item.body.version, item.body.repinUnclaimed])).toEqual([
    ['lab-check', 2, true], ['lab-check', 1, true]]);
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
    await group(page, '草稿').getByRole('button', { name: /^develop-polyforge/ }).click();
    await expect(message).toHaveValue('');
  });
});
