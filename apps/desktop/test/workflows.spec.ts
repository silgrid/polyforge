// carries: packages/ui/src/kit/library/*, packages/ui/src/workflow/page/WorkflowPage.tsx, packages/ui/src/workflow/page/workflow-*.tsx, packages/ui/src/workflow/page/workflow-analysis.tsx, packages/ui/src/workflow/page/lane-analysis-client.ts, packages/ui/src/workflow/**, packages/ui/src/workitem/work-items-view.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { ink } from './finger-target.ts';
import { signIn } from './page-fixture.ts';
import { outage } from './page-requests.ts';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { diffCells, diffOverflowSelectors, expectStackedDiff, expectTwoColumnDiff } from './text-diff-assertions.ts';
import { viteHarness } from './vite-harness.ts';
const home = '/workspace/polyforge';
type Json = Record<string, unknown>;
const phoneAgent = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';

type FakeLane = { id?: string; name: string; builtin: boolean; customized?: boolean; news?: boolean; ticketOnly?: boolean; versionLabel: string; hash: string; header: any; files: Record<string, string>; trial?: string; pending?: boolean; error?: string };
type FakeCopy = { id: string; kind: 'new' | 'edit' | 'clone'; baseHash: string; lastSavedName?: string; began?: string; builtin?: boolean; dropsOnDiscard?: boolean; canOverwrite?: boolean; nextVersion?: string; moved?: boolean; createdAt: string;
  files: Record<string, string>; hash: string; headerHint?: any; name?: string; summary?: string; errors?: string[]; editing?: 'running' | 'awaiting' };
type FakeOptions = { noLanes?: boolean; noCustom?: boolean; workspaces?: Json[] | 'unreadable'; defaultModels?: string[]; buildModels?: string[]; bareLane?: boolean; noneAcceptanceLane?: boolean; weeklyLane?: boolean; weeklyPromotedLane?: boolean; brokenLanes?: boolean; dagLanes?: boolean;
  customizedDevelop?: { news?: boolean; pending?: boolean }; teamPublished?: boolean; teamTrial?: string;
  removeConflictOnce?: boolean;
  writeConflictTimes?: number; writeBusyTimes?: number; discardPendingOnce?: boolean; saveConflictOnce?: boolean;
  copies?: Json[]; versions?: Record<string, Json[]>; versionContent?: Record<string, Json>; pendingLane?: boolean;
  discardConflictOnce?: boolean; startConflictOnce?: boolean; versionsErrorOnce?: boolean; versionsErrorFor?: string;
  versionContentErrorOnce?: boolean; saveCopyError?: string;
  analyses?: { starts: Json[]; existing?: Json[]; then?: Json } };
const bound = (name: string, projects: string[]) => ({ path: `/workspace/${name}`, name, bindings: [{ profile: 'public', projects }] });
async function fakeHost(page: Page, options: FakeOptions = {}) {
  const bodies: { path: string; method: string; body: Json }[] = [];
  const requests: { path: string; method: string; search: string }[] = [];
  const analyses = [...options.analyses?.existing ?? []];
  const md = (body: string) => `---\nformat: 1\n---\n${body}`;
  const filesFor = (steps: any[]) => {
    const files: Record<string, string> = { 'LANE.md': md('正文内容'), '_shared/guide.md': '共享说明' };
    for (const step of steps) if (step.brief && !(step.brief in files)) files[step.brief] = `说明 ${step.brief}`;
    return files;
  };
  const devSteps = [{ id: 'build', run: 'session', brief: 'steps/build.md', budget: '30m' },
    { id: 'review', run: 'session', brief: 'steps/review.md', back: ['build'], owes: ['file:report.md'] }, { id: 'merge', run: 'tool:merge' }];
  const teamSteps = [{ id: 'build', run: 'session', brief: 'steps/build.md' },
    { id: 'review', run: 'session', brief: 'steps/review.md', back: ['build'] }];
  const lanes = new Map<string, FakeLane>();
  const seedLane = (name: string, builtin: boolean, summary: string, steps: any[], versionLabel: string, hashChar: string): FakeLane =>
    ({ name, builtin, versionLabel, hash: `sha256:${hashChar.repeat(64)}`, header: { format: 1, lane: name, summary,
      max_rework: 2, acceptance: 'required', exclusive: true, branch: 'work/wf', fits: { conf_paths: 'docs_path' },
      params: { slug: 'workflow', note: '说明' }, steps }, files: filesFor(steps) });
  const versionsMap = new Map<string, any[]>(Object.entries(options.versions ?? {}).map(([k, v]) => [k, structuredClone(v)]));
  const versionContentMap = new Map<string, any>(Object.entries(options.versionContent ?? {}).map(([k, v]) => [k, structuredClone(v)]));
  let officialDevelop: FakeLane | undefined;
  if (!options.noLanes) {
    officialDevelop = seedLane('develop', true, '开发流程', devSteps, 'sha256:aaaaaaaaaaaa', 'a');
    if (options.customizedDevelop) {
      const customDev = seedLane('develop', false, '自定义开发流程', devSteps, '20261231.1', 'b');
      customDev.id = 'wf_2222222222222222';
      customDev.customized = true;
      if (options.customizedDevelop.news) customDev.news = true;
      if (options.customizedDevelop.pending) customDev.pending = true;
      lanes.set('develop', customDev);
      if (!versionsMap.has('develop')) {
        versionsMap.set('develop', [{ label: '20261231.1', hash: customDev.hash, savedAt: '2026-12-31T01:00:00Z', current: true }]);
      }
      versionContentMap.set('develop@20261231.1', { label: '20261231.1', hash: customDev.hash, savedAt: '2026-12-31T01:00:00Z', files: customDev.files, header: customDev.header });
      versionContentMap.set('develop@official', { label: 'official', hash: officialDevelop.hash, savedAt: '', files: officialDevelop.files, header: officialDevelop.header });
      if (options.customizedDevelop.news) {
        const seenFiles = { ...officialDevelop.files, 'LANE.md': md('旧官方正文') };
        versionContentMap.set('develop@seen', { label: 'seen', hash: `sha256:${'9'.repeat(64)}`, savedAt: '', files: seenFiles, header: { ...officialDevelop.header, summary: '旧官方流程' } });
      }
    } else {
      lanes.set('develop', officialDevelop);
      versionContentMap.set('develop@official', { label: 'official', hash: officialDevelop.hash, savedAt: '', files: officialDevelop.files, header: officialDevelop.header });
    }
    if (!options.noCustom) {
      const local = seedLane('team-review', false, '检查', teamSteps, '3', 'c');
      local.id = 'wf_1111111111111111';
      if (options.teamTrial !== undefined) {
        local.trial = options.teamTrial;
        local.files['LANE.md'] = `---\nformat: 1\nlane: "team-review"\nsummary: "检查"\nsteps: ${JSON.stringify(teamSteps)}\n---\n正文内容`;
      }
      if (options.pendingLane) local.pending = true;
      lanes.set('team-review', local);
    }
    if (options.bareLane) lanes.set('bare', { name: 'bare', builtin: false, versionLabel: '1', hash: `sha256:${'d'.repeat(64)}`,
      header: { format: 1, lane: 'bare', summary: '最少规则', steps: teamSteps }, files: filesFor(teamSteps) });
    if (options.noneAcceptanceLane) lanes.set('no-acceptance', { name: 'no-acceptance', builtin: false, versionLabel: '1', hash: `sha256:${'e'.repeat(64)}`,
      header: { format: 1, lane: 'no-acceptance', summary: '无需验收', acceptance: 'none', steps: devSteps }, files: filesFor(devSteps) });
    if (options.weeklyLane) {
      const weeklySteps = [
        { id: 'collect', run: 'scripts/collect.ts', budget: '10m', owes: [{ handoff: 'count' }] },
        { id: 'write', run: 'session', brief: 'steps/write.md', back: ['collect'], owes: [{ file: 'artifacts/report.md' }] },
      ];
      const weeklyHeader = {
        format: 1, lane: 'weekly', summary: '每周把提交整理成一份周报。', acceptance: 'none',
        params: { since: 'last monday', repo: '.repo/web-app' }, done: [{ file: 'artifacts/report.md' }], steps: weeklySteps,
      };
      const weeklyFiles = {
        'LANE.md': `---\nformat: 1\nlane: weekly\nsummary: 每周把提交整理成一份周报。\nacceptance: none\nparams: {since: last monday, repo: .repo/web-app}\ndone: [{file: artifacts/report.md}]\nsteps:\n  - {id: collect, run: scripts/collect.ts, budget: 10m, owes: [{handoff: count}]}\n  - {id: write, run: session, brief: steps/write.md, back: [collect], owes: [{file: artifacts/report.md}]}\n---\n正文内容`,
        'scripts/collect.ts': 'export default async () => ({ status: "done", text: "ok" });',
        'steps/write.md': '整理周报',
      };
      const prevHeader = { ...weeklyHeader, steps: [weeklySteps[0]!, { id: 'write', run: 'session', brief: 'steps/write.md', owes: [{ file: 'artifacts/report.md' }] }] };
      lanes.set('weekly', {
        id: 'wf_3333333333333333', name: 'weekly', builtin: false, versionLabel: '2', hash: `sha256:${'2'.repeat(64)}`,
        header: weeklyHeader, files: weeklyFiles,
      });
      versionsMap.set('weekly', [
        { label: '1', hash: `sha256:${'1'.repeat(64)}`, savedAt: '2026-12-30T01:00:00Z' },
        { label: '2', hash: `sha256:${'2'.repeat(64)}`, savedAt: '2026-12-31T01:00:00Z', current: true },
      ]);
      versionContentMap.set('weekly@1', { label: '1', hash: `sha256:${'1'.repeat(64)}`, savedAt: '2026-12-30T01:00:00Z', header: prevHeader, files: weeklyFiles });
      versionContentMap.set('weekly@2', { label: '2', hash: `sha256:${'2'.repeat(64)}`, savedAt: '2026-12-31T01:00:00Z', header: weeklyHeader, files: weeklyFiles });
    }
    if (options.weeklyPromotedLane) {
      const oldSteps = [
        { id: 'collect', run: 'scripts/collect.ts', budget: '10m', owes: [{ handoff: 'count' }] },
        { id: 'write', run: 'session', brief: 'steps/write.md', back: ['collect'], owes: [{ file: 'artifacts/report.md' }] },
      ];
      const newSteps = [...oldSteps, { id: 'merge', run: 'tool:merge' }];
      const oldHeader = { format: 1, lane: 'weekly-merge', summary: '周报', done: [{ file: 'artifacts/report.md' }], steps: oldSteps };
      const newHeader = { format: 1, lane: 'weekly-merge', summary: '周报（带合入）', done: [{ file: 'artifacts/report.md' }], steps: newSteps };
      const files = { 'LANE.md': md('正文内容'), 'steps/write.md': '整理周报' };
      lanes.set('weekly-merge', {
        id: 'wf_4444444444444444', name: 'weekly-merge', builtin: false, ticketOnly: true, versionLabel: '2', hash: `sha256:${'4'.repeat(64)}`,
        header: newHeader, files,
      });
      versionsMap.set('weekly-merge', [
        { label: '1', hash: `sha256:${'3'.repeat(64)}`, savedAt: '2026-12-30T01:00:00Z' },
        { label: '2', hash: `sha256:${'4'.repeat(64)}`, savedAt: '2026-12-31T01:00:00Z', current: true },
      ]);
      versionContentMap.set('weekly-merge@1', { label: '1', hash: `sha256:${'3'.repeat(64)}`, savedAt: '2026-12-30T01:00:00Z', header: oldHeader, files });
      versionContentMap.set('weekly-merge@2', { label: '2', hash: `sha256:${'4'.repeat(64)}`, savedAt: '2026-12-31T01:00:00Z', header: newHeader, files });
    }
    if (options.dagLanes) {
      const sevenSteps = [
        { id: 'build', run: 'session', brief: 'steps/build.md', budget: '180m' },
        { id: 'review', run: 'session', brief: 'steps/review.md', metric: 'review', back: ['build'], next: [{ to: 'sync', when: '全部审过' }] },
        { id: 'sync', run: 'tool:sync', brief: 'steps/sync.md' },
        { id: 'verify', run: 'scripts/verify.ts', metric: 'verification', back: ['build'], budget: '150m',
          next: [{ to: 'publish', when: '全部通过' }, { to: 'diagnose', when: '没过' }] },
        { id: 'diagnose', run: 'session', brief: 'steps/diagnose.md', back: ['build'], next: [{ to: 'publish', when: '补跑通过' }] },
        { id: 'publish', run: 'tool:publish', back: ['build'] },
        { id: 'merge', run: 'tool:merge', back: ['sync'], next: [] },
      ];
      lanes.set('pipeline-dag', {
        id: 'wf_5555555555555555', name: 'pipeline-dag', builtin: false, versionLabel: '1', hash: `sha256:${'5'.repeat(64)}`,
        header: {
          format: 1, lane: 'pipeline-dag', summary: '七步流水线与条件分支',
          pipelines: [{ steps: ['build', 'review'], concurrent: ['build'], progress: 'artifacts/build/units.json' }],
          steps: sevenSteps,
        },
        files: filesFor(sevenSteps),
      });
      const diamondSteps = [
        { id: 'define', run: 'session', brief: 'steps/a.md', next: ['code', 'rival', 'data'] },
        { id: 'code', run: 'session', brief: 'steps/a.md', next: ['summary'] },
        { id: 'rival', run: 'session', brief: 'steps/a.md', next: ['summary'] },
        { id: 'data', run: 'scripts/data.ts', budget: '10m', next: ['summary'] },
        { id: 'summary', run: 'session', brief: 'steps/a.md', next: ['review'] },
        { id: 'review', run: 'session', brief: 'steps/a.md', back: ['define'], next: [{ to: 'publish', when: '通过' }, { to: 'archive', when: '不通过' }] },
        { id: 'publish', run: 'tool:publish', next: [] },
        { id: 'archive', run: 'tool:merge', next: [] },
      ];
      lanes.set('diamond-dag', {
        id: 'wf_6666666666666666', name: 'diamond-dag', builtin: false, versionLabel: '1', hash: `sha256:${'6'.repeat(64)}`,
        header: { format: 1, lane: 'diamond-dag', summary: '三路分叉汇合与双条件终点', steps: diamondSteps },
        files: filesFor(diamondSteps),
      });
    }
  }
  if (options.brokenLanes) for (const [name, builtin] of [['handmade', false], ['shipped', true]] as const) {
    lanes.set(name, { ...seedLane(name, builtin, '', teamSteps, '', 'f'), error: 'LANE.md 格式错误：需要 format: 1',
      files: { ...filesFor(teamSteps), 'LANE.md': `---\nlane: ${name}\nsummary: 手工放的流程\n---\n正文\n` } });
  }
  const entryOf = (lane: FakeLane) => lane.error ? { name: lane.name, source: lane.builtin ? 'factory' : 'workspace', version: lane.builtin ? 1 : 0,
    builtin: lane.builtin, error: lane.error } : ({ name: lane.name, source: lane.builtin ? 'factory' : 'workspace', version: lane.builtin ? 1 : 0,
    hash: lane.hash, builtin: lane.builtin, ...(lane.customized ? { customized: true } : {}), ...(lane.news ? { news: true } : {}),
    versionLabel: lane.pending ? '待完成保存' : lane.versionLabel, header: lane.header,
    ...(lane.ticketOnly ? { ticketOnly: true } : {}),
    ...(lane.id ? { id: lane.id } : {}), ...(lane.pending ? { pending: true } : {}) });
  const readOf = (lane: FakeLane) => ({ files: lane.files, header: lane.header,
    pin: { source: lane.builtin ? 'factory' : 'workspace', name: lane.name, version: lane.builtin ? 1 : 0, hash: lane.hash },
    hash: lane.hash, builtin: lane.builtin, ...(lane.customized ? { customized: true } : {}), ...(lane.news ? { news: true } : {}),
    ...(lane.trial !== undefined ? { trial: lane.trial } : {}),
    versionLabel: lane.pending ? lane.hash.replace(/^sha256:/, '').slice(0, 12) : lane.versionLabel });
  const control = { versionsError: false, versionContentError: false };
  let conflictDone = false, discardConflictDone = false, startConflictDone = false;
  let versionsErrorDone = false, versionContentErrorDone = false;
  const copies = new Map<string, FakeCopy>();
  let copySerial = 0;
  for (const row of options.copies ?? []) {
    const r = row as Record<string, any>;
    if (typeof r.id !== 'string') continue;
    copies.set(r.id, { id: r.id, kind: r.kind ?? 'edit', baseHash: r.baseHash ?? '', ...(r.lastSavedName !== undefined ? { lastSavedName: r.lastSavedName } : {}),
      ...(r.builtin ? { builtin: true } : {}), ...(r.dropsOnDiscard ? { dropsOnDiscard: true } : {}),
      createdAt: r.createdAt ?? '2026-12-20T00:00:00Z', files: r.files ?? {}, hash: r.hash ?? '', headerHint: r.header ?? undefined,
      ...(r.name !== undefined ? { name: r.name } : {}), ...(r.summary !== undefined ? { summary: r.summary } : {}),
      ...(r.editing ? { editing: r.editing } : {}), errors: r.errors ?? [] });
  }
  const hashFiles = (files: Record<string, string>) => 'sha256:' + createHash('sha256')
    .update(JSON.stringify(Object.keys(files).sort().map(key => [key, files[key]]))).digest('hex');
  const yamlField = (yaml: string, key: string) => {
    const line = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(yaml)?.[1]?.trim() ?? '';
    if (line.startsWith('"')) { try { const value: unknown = JSON.parse(line); if (typeof value === 'string') return value; } catch {} }
    return line;
  };
  const laneMd = (laneNameValue: string, summary: string, original: string | undefined) => {
    const raw = original ?? '';
    const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(raw);
    const body = match ? raw.slice(match[0].length) : raw;
    return `---\nformat: 1\nlane: ${JSON.stringify(laneNameValue)}\nsummary: ${JSON.stringify(summary)}\n---\n${body}`;
  };
  const parseCopy = (copy: FakeCopy) => {
    const md = copy.files['LANE.md'] ?? '';
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(md);
    if (!match) return { header: null as any, errors: ['LANE.md 需要 --- 包围的 YAML 头'], name: undefined as string | undefined, summary: undefined as string | undefined };
    const yaml = match[1]!, errors: string[] = [];
    if (!/^format:\s*1\s*$/m.test(yaml)) errors.push('LANE.md 格式错误：需要 format: 1');
    const lane = yamlField(yaml, 'lane'), summary = yamlField(yaml, 'summary');
    if (!lane) errors.push('LANE.md 格式错误：lane');
    if (!/^summary:/m.test(yaml)) errors.push('LANE.md 格式错误：summary');
    const noSteps = /^steps:\s*\[\]\s*$/m.test(yaml);
    const prev = copy.headerHint;
    const header = errors.length ? null : { format: 1, lane, summary,
      ...(prev ? { max_rework: prev.max_rework, acceptance: prev.acceptance, exclusive: prev.exclusive, branch: prev.branch, fits: prev.fits, params: prev.params } : {}),
      steps: noSteps ? [] : prev?.steps?.length ? prev.steps : [{ id: 'work', run: 'session' }] };
    return { header, errors, name: lane || undefined, summary: summary || undefined };
  };
  const isCopyMoved = (copy: FakeCopy) => {
    if (copy.moved) return true;
    if (copy.kind !== 'edit' || !copy.lastSavedName) return false;
    const lane = lanes.get(copy.lastSavedName);
    if (!lane || lane.error) return false;
    return copy.began !== undefined ? lane.builtin || lane.versionLabel !== copy.began : !lane.builtin;
  };
  const copyView = (copy: FakeCopy) => {
    const parsed = parseCopy(copy);
    const errors = copy.errors ?? parsed.errors;
    const name = copy.name ?? parsed.name;
    const summary = copy.summary ?? parsed.summary;
    const moved = isCopyMoved(copy);
    return { id: copy.id, kind: copy.kind, baseHash: copy.baseHash,
      ...(copy.lastSavedName !== undefined ? { lastSavedName: copy.lastSavedName } : {}),
      ...(copy.began !== undefined ? { began: copy.began } : {}),
      ...(copy.builtin ? { builtin: true } : {}),
      ...(copy.dropsOnDiscard ? { dropsOnDiscard: true } : {}),
      ...(copy.canOverwrite !== undefined ? { canOverwrite: moved ? false : copy.canOverwrite } : {}),
      ...(copy.nextVersion !== undefined ? { nextVersion: copy.nextVersion } : {}),
      ...(moved ? { moved: true } : {}),
      createdAt: copy.createdAt,
      files: copy.files, header: parsed.header, errors,
      ...(name !== undefined ? { name } : {}), ...(summary !== undefined ? { summary } : {}),
      ...(copy.editing ? { editing: copy.editing } : {}), hash: copy.hash };
  };
  const identityOf = (copy: FakeCopy) => copy.name ?? parseCopy(copy).name;
  const nameUsed = (name: string, exceptId?: string) => lanes.has(name)
    || [...copies.values()].some(copy => copy.id !== exceptId && identityOf(copy) === name);
  let writeConflicts = options.writeConflictTimes ?? 0, writeBusy = options.writeBusyTimes ?? 0, discardPendingDone = false, saveConflictDone = false;
  const clientState: Json = {};
  await page.route('**/api/**', async route => {
    const request = route.request();
    const { pathname, searchParams, search } = new URL(request.url());
    const method = request.method();
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    const body = method === 'GET' ? {} : request.postDataJSON() as Json;
    requests.push({ path: pathname, method, search });
    if (method !== 'GET') bodies.push({ path: pathname, method, body });
    if (pathname === '/api/runs') return send({ runs: [] });
    if (pathname === '/api/workspaces') {
      if (options.workspaces === 'unreadable') return send({ error: '无法读取工作空间。' }, 503);
      return send({ root: '/workspace', hostRoot: null, cells: [], unregistered: [],
        workspaces: options.workspaces ?? [bound('polyforge', ['polyforge']), bound('web', ['web'])] });
    }
    if (pathname === '/api/client-state') {
      if (method === 'PATCH') Object.assign(clientState, body);
      return send({ state: clientState });
    }
    if (pathname === '/api/projects/public/polyforge/settings') return send({ settings: { models: ['claude:project/model'],
      workflows: { develop: { step: { build: { models: options.buildModels ?? ['pi:step/model'] } } } } }, settings_rev: '1' });
    if (pathname === '/api/settings') return send({ config: { host: { value: { default_models: options.defaultModels ?? ['pi:host/model'] } }, hub: {}, workspace: {
      [home]: { value: { name: 'polyforge', project: { polyforge: { hub: 'public', models: ['claude:project/model'] } } } } } } });
    if (pathname === '/api/lanes') return send({ lanes: [...lanes.values()].map(entryOf) });
    if (pathname === '/api/lanes/read') {
      const lane = lanes.get(searchParams.get('name') ?? '');
      if (lane?.error) return send({ error: lane.error, code: 'lane-invalid' }, 422);
      return lane ? send(readOf(lane)) : send({ error: 'lane not found' }, 404);
    }
    if (pathname === '/api/lanes/copies' && method === 'GET') {
      return send({ copies: [...copies.values()].map(copy => { const { files: _files, header: _header, ...summary } = copyView(copy); return summary; }) });
    }
    if (pathname === '/api/lanes/copies' && method === 'POST') {
      const kind = body.kind, name = String(body.name ?? ''), source = body.source === undefined ? undefined : String(body.source);
      if (kind === 'edit') {
        const sourceName = source ?? name, lane = lanes.get(sourceName);
        if (!lane) return send({ error: `lane ${sourceName} is not installed`, code: 'lane-not-found' }, 404);
        const existing = [...copies.values()].find(copy => copy.kind === 'edit' && (copy.lastSavedName === sourceName || (lane.id !== undefined && copy.id === lane.id)));
        if (existing) return send(copyView(existing));
        const id = lane.id && !copies.has(lane.id) ? lane.id : `wf_${(++copySerial).toString(16).padStart(16, '0')}`;
        const keepMd = lane.error || /^steps:/m.test(lane.files['LANE.md'] ?? '');
        const files = keepMd
          ? { ...lane.files, ...(lane.trial !== undefined ? { 'trial.yaml': lane.trial } : {}) }
          : { ...lane.files, 'LANE.md': laneMd(sourceName, lane.header.summary, lane.files['LANE.md']), ...(lane.trial !== undefined ? { 'trial.yaml': lane.trial } : {}) };
        const hash = hashFiles(files);
        const isBuilt = Boolean(lane.builtin || lane.customized);
        const began = !lane.builtin && !lane.error ? lane.versionLabel : undefined;
        const canOverwrite = !lane.builtin && !lane.error && !(options.teamPublished && sourceName === 'team-review');
        const nextVersion = lane.builtin ? '20261231.1' : /^\d+$/.test(lane.versionLabel) ? String(Number(lane.versionLabel) + 1) : '20261231.2';
        const copy: FakeCopy = { id, kind: 'edit', baseHash: hash,
          lastSavedName: sourceName, ...(began ? { began } : {}),
          ...(isBuilt ? { builtin: true } : {}), ...(lane.builtin && !lane.customized ? { dropsOnDiscard: true } : {}),
          canOverwrite, nextVersion,
          createdAt: new Date().toISOString(), files, hash, headerHint: lane.header };
        copies.set(copy.id, copy); return send(copyView(copy));
      }
      if (kind === 'clone') {
        if (!name) return send({ error: 'lane name must be a string', code: 'lane-invalid' }, 422);
        if (!source || !lanes.has(source)) return send({ error: `lane ${String(source)} is not installed`, code: 'lane-not-found' }, 404);
        if (nameUsed(name)) return send({ error: `lane ${name} already exists`, code: 'lane-name-conflict' }, 409);
        const src = lanes.get(source)!; const copied = { ...src.files };
        const summary = typeof body.summary === 'string' ? body.summary : undefined;
        copied['LANE.md'] = laneMd(name, summary ?? src.header.summary, src.files['LANE.md']);
        const hash = hashFiles(copied);
        const copy: FakeCopy = { id: `wf_${(++copySerial).toString(16).padStart(16, '0')}`, kind: 'clone', baseHash: src.hash,
          createdAt: new Date().toISOString(), files: copied, hash, headerHint: { ...src.header, lane: name, ...(summary !== undefined ? { summary } : {}) } };
        copies.set(copy.id, copy); return send(copyView(copy));
      }
      if (kind === 'new') {
        if (!name) return send({ error: 'lane name must be a string', code: 'lane-invalid' }, 422);
        if (nameUsed(name)) return send({ error: `lane ${name} already exists`, code: 'lane-name-conflict' }, 409);
        const summary = typeof body.summary === 'string' ? body.summary : '';
        const files = { 'LANE.md': `---\nformat: 1\nlane: ${JSON.stringify(name)}\nsummary: ${JSON.stringify(summary)}\nsteps: []\n---\n` };
        const hash = hashFiles(files);
        const copy: FakeCopy = { id: `wf_${(++copySerial).toString(16).padStart(16, '0')}`, kind: 'new', baseHash: hash,
          createdAt: new Date().toISOString(), files, hash };
        copies.set(copy.id, copy); return send(copyView(copy));
      }
      return send({ error: 'Expected copy kind', code: 'lane-invalid' }, 422);
    }
    const copyMatch = pathname.match(/^\/api\/lanes\/copies\/(wf_[0-9a-f]{16})$/);
    if (copyMatch) {
      const copy = copies.get(copyMatch[1]!);
      if (!copy) return send({ error: 'copy not found', code: 'lane-not-found' }, 404);
      if (method === 'GET') return send(copyView(copy));
      if (method === 'PUT') {
        if (writeBusy > 0) {
          writeBusy--;
          return send({ error: `lane ${copy.id} has a running session; stop it before writing`, code: 'lane-running' }, 409);
        }
        if (writeConflicts > 0) {
          writeConflicts--;
          return send({ error: `workflow copy ${copy.id} changed since it was read`, code: 'lane-conflict' }, 409);
        }
        if (typeof body.path !== 'string' || typeof body.content !== 'string') return send({ error: 'copy write requires path and content', code: 'lane-invalid' }, 422);
        if (body.ifHash !== undefined && body.ifHash !== copy.hash) {
          return send({ error: `workflow copy ${copy.id} changed since it was read`, code: 'lane-conflict' }, 409);
        }
        copy.files[body.path] = body.content;
        const parsed = parseCopy(copy);
        if (parsed.header) copy.headerHint = parsed.header;
        copy.hash = hashFiles(copy.files);
        copy.errors = parsed.errors;
        return send(copyView(copy));
      }
      if (method === 'DELETE') {
        if (options.discardPendingOnce && !discardPendingDone) {
          discardPendingDone = true;
          return send({ error: `工作流副本 ${copy.id} 待完成保存，请先重跑保存或删除`, code: 'lane-conflict' }, 409);
        }
        if (options.discardConflictOnce && !discardConflictDone) {
          discardConflictDone = true;
          return send({ error: `工作流副本 ${copy.id} 待完成保存，请先重跑保存或删除`, code: 'lane-conflict' }, 409);
        }
        copies.delete(copy.id); return send({ ok: true });
      }
    }
    const saveMatch = pathname.match(/^\/api\/lanes\/copies\/(wf_[0-9a-f]{16})\/save$/);
    if (saveMatch && method === 'POST') {
      let copy = copies.get(saveMatch[1]!);
      if (!copy) {
        const pending = [...lanes.values()].find(lane => lane.id === saveMatch[1]);
        if (pending) {
          copy = { id: pending.id!, kind: 'edit', baseHash: pending.hash, lastSavedName: pending.name,
            createdAt: '2026-12-20T00:00:00Z', files: pending.files, hash: pending.hash, headerHint: pending.header };
          copies.set(copy.id, copy);
        }
      }
      if (!copy) return send({ error: 'copy not found', code: 'lane-not-found' }, 404);
      if (options.saveConflictOnce && !saveConflictDone) {
        saveConflictDone = true;
        return send({ error: `工作流副本 ${copy.id} 待完成保存，请先重跑保存或删除`, code: 'lane-conflict' }, 409);
      }
      if (options.saveCopyError) return send({ error: options.saveCopyError, code: 'lane-conflict' }, 409);
      if (body.ifHash !== undefined && body.ifHash !== copy.hash) {
        return send({ error: `workflow copy ${copy.id} changed since it was read`, code: 'lane-conflict' }, 409);
      }
      if (body.overwrite && (!copy.canOverwrite || isCopyMoved(copy))) {
        return send({ error: '当前不能覆盖，请存成新版本或重新编辑', code: 'lane-conflict' }, 409);
      }
      const parsed = parseCopy(copy);
      const pendingLane = (copy.lastSavedName ? lanes.get(copy.lastSavedName) : undefined) ?? [...lanes.values()].find(item => item.id === copy.id);
      if (!parsed.header && pendingLane) {
        pendingLane.pending = false; pendingLane.versionLabel = '20261220.2';
        copy.baseHash = copy.hash; copy.errors = [];
        return send(readOf(pendingLane));
      }
      if (!parsed.header) return send({ error: parsed.errors.join('；'), code: 'lane-invalid' }, 422);
      if (!parsed.header.summary || !parsed.header.steps.length) return send({ error: 'LANE.md 格式错误', code: 'lane-invalid' }, 422);
      const name = parsed.header.lane;
      if (nameUsed(name, copy.id) && name !== copy.lastSavedName && name !== copy.name) {
        return send({ error: `lane ${name} already exists`, code: 'lane-name-conflict' }, 409);
      }
      const oldName = copy.lastSavedName;
      const previous = (oldName ? lanes.get(oldName) : undefined) ?? lanes.get(name);
      if (oldName && oldName !== name) lanes.delete(oldName);
      const customized = Boolean(previous?.builtin || previous?.customized);
      const label = body.overwrite && copy.began ? copy.began
        : options.pendingLane ? '20261220.2'
        : copy.nextVersion ?? (previous && /^\d+$/.test(previous.versionLabel) ? String(Number(previous.versionLabel) + 1) : '1');
      const lane: FakeLane = { name, builtin: false, ...(customized ? { customized: true } : {}), ...(previous?.news ? { news: true } : {}),
        versionLabel: label, hash: copy.hash, header: parsed.header, files: { ...copy.files },
        ...(previous?.id ? { id: previous.id } : { id: copy.id }), pending: false };
      lanes.set(name, lane);
      const listVer = versionsMap.get(name) ?? [];
      if (body.overwrite && copy.began) {
        for (const row of listVer) {
          if (row.label === copy.began) row.hash = copy.hash;
          row.current = row.label === copy.began;
        }
      } else {
        for (const row of listVer) row.current = false;
        listVer.push({ label, hash: copy.hash, savedAt: '2026-12-31T02:00:00Z', current: true });
      }
      versionsMap.set(name, listVer);
      versionContentMap.set(`${name}@${label}`, { label, hash: copy.hash, savedAt: '2026-12-31T02:00:00Z', files: { ...copy.files }, header: parsed.header });
      copy.lastSavedName = name; copy.baseHash = copy.hash; copy.began = label; copy.canOverwrite = true; copy.nextVersion = '20261231.2';
      copy.headerHint = parsed.header; copy.errors = [];
      return send(readOf(lane));
    }
    if (pathname === '/api/lanes/versions') {
      const laneName = searchParams.get('name') ?? '';
      if (control.versionsError || (options.versionsErrorOnce && !versionsErrorDone && (!options.versionsErrorFor || options.versionsErrorFor === laneName))) {
        versionsErrorDone = true; return send({ error: 'version history unavailable' }, 503);
      }
      return send({ versions: versionsMap.get(laneName) ?? [] });
    }
    if (pathname === '/api/lanes/versions/content') {
      if (control.versionContentError || (options.versionContentErrorOnce && !versionContentErrorDone)) {
        versionContentErrorDone = true; return send({ error: 'version content is damaged', code: 'lane-invalid' }, 422);
      }
      const key = `${searchParams.get('name') ?? ''}@${searchParams.get('version') ?? ''}`;
      const version = versionContentMap.get(key);
      return version ? send({ version }) : send({ error: 'lane has no such version', code: 'lane-not-found' }, 404);
    }
    if (pathname === '/api/lanes/versions/use' && method === 'POST') {
      const name = String(body.name);
      const versionKey = body.version === undefined ? undefined : String(body.version);
      if (versionKey === undefined && officialDevelop && name === 'develop') {
        const off = { ...officialDevelop };
        lanes.set(name, off);
        for (const row of versionsMap.get(name) ?? []) row.current = false;
        return send(readOf(off));
      }
      const content = versionContentMap.get(`${name}@${versionKey}`);
      if (!content) return send({ error: 'lane has no such version', code: 'lane-not-found' }, 404);
      const prev = lanes.get(name);
      const customized = Boolean(prev?.builtin || prev?.customized);
      const next: FakeLane = { name, builtin: false, ...(customized ? { customized: true } : {}), versionLabel: versionKey!,
        hash: content.hash, header: content.header, files: content.files, ...(prev?.id ? { id: prev.id } : {}) };
      lanes.set(name, next);
      for (const row of versionsMap.get(name) ?? []) row.current = row.label === versionKey;
      return send(readOf(next));
    }
    if (pathname === '/api/lanes/versions/keep' && method === 'POST') {
      const lane = lanes.get(String(body.name));
      if (lane) delete lane.news;
      return send({ ok: true });
    }
    if (pathname === '/api/lanes/versions/start' && method === 'POST') {
      if (options.startConflictOnce && !startConflictDone) {
        startConflictDone = true; return send({ error: '工作流会话正在回复中，无法从旧版本开始编辑', code: 'lane-running' }, 409);
      }
      const name = String(body.name), versionKey = String(body.version), lane = lanes.get(name);
      if (!lane) return send({ error: 'lane not found' }, 404);
      const content = options.versionContent?.[`${name}@${versionKey}`] as Json | undefined;
      if (!content) return send({ error: 'lane has no such version', code: 'lane-not-found' }, 404);
      const id = lane.id ?? 'wf_1111111111111111';
      const copy: FakeCopy = { id, kind: 'edit', baseHash: String(content.hash ?? ''), lastSavedName: name, createdAt: '2026-12-20T00:00:00Z',
        files: content.files as Record<string, string>, headerHint: content.header as any, hash: String(content.hash ?? ''), errors: [] };
      copies.set(id, copy);
      return send(copyView(copy));
    }
    if (pathname === '/api/lanes/remove') {
      const name = String(body.name), lane = lanes.get(name);
      if (typeof body.ifHash !== 'string' || !body.ifHash) return send({ error: `lane ${name} removal requires ifHash; refresh and retry` }, 409);
      if (options.removeConflictOnce && !conflictDone) { conflictDone = true; return send({ error: `lane ${name} changed since it was read` }, 409); }
      if (!lane) return send({ error: `lane ${name} is not installed` }, 404);
      if (body.ifHash !== lane.hash) return send({ error: `lane ${name} changed since it was read` }, 409);
      lanes.delete(name); return send({ ok: true });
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
    return send({error:pathname},404);
  });
  const useElsewhere = (name: string, versionKey?: string) => {
    if (versionKey === undefined && officialDevelop && name === 'develop') {
      lanes.set(name, { ...officialDevelop });
      for (const row of versionsMap.get(name) ?? []) row.current = false;
      return;
    }
    const content = versionContentMap.get(`${name}@${versionKey}`);
    if (!content) throw new Error(`missing version ${name}@${versionKey}`);
    const prev = lanes.get(name);
    const customized = Boolean(prev?.builtin || prev?.customized);
    lanes.set(name, {
      name, builtin: false, ...(customized ? { customized: true } : {}), versionLabel: versionKey!,
      hash: content.hash, header: content.header, files: content.files, ...(prev?.id ? { id: prev.id } : {}),
    });
    for (const row of versionsMap.get(name) ?? []) row.current = row.label === versionKey;
  };
  const editElsewhere = (copyId: string, path: string, content: string) => {
    const copy = copies.get(copyId);
    if (!copy) throw new Error(`missing copy ${copyId}`);
    copy.files[path] = content;
    const parsed = parseCopy(copy);
    if (parsed.header) copy.headerHint = parsed.header;
    copy.hash = hashFiles(copy.files);
    copy.errors = parsed.errors;
  };
  return { bodies, requests, lanes, copies, versionsMap, versionContentMap, control, useElsewhere, editElsewhere };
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
const group = (page: Page, name: '已安装' | '自定义' = '已安装') => list(page).getByRole('region', { name, exact: true });
const detail = (page: Page) => page.getByRole('region', { name: '工作流详情' });
test('the page lists the host\'s one set: no workspace picker, no built-in install, no scope in any request', async ({ page }, info) => {
  const { requests } = await fakeHost(page); await page.goto(url);
  await expect(group(page, '已安装').locator('.wf-item')).toHaveText([/^develop内置/]);
  await expect(group(page, '自定义').locator('.wf-item')).toHaveText([/^team-review/]);
  await expect(group(page, '自定义').locator('.wf-item .pf-tag')).toHaveCount(0);
  await expect(page.getByRole('group', { name: '工作空间' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /安装内置工作流|内置工作流|更新/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '新建工作流', exact: true })).toBeVisible();
  await page.screenshot({ path: `${process.env.WF_SCREENSHOT_DIR ?? info.outputDir}/workflows-desktop-1440.png` });
  await group(page, '自定义').getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  const lanes = requests.filter(item => item.path.startsWith('/api/lanes'));
  expect(lanes.length).toBeGreaterThan(0);
  expect(lanes.filter(item => /[?&](workspace|project|profile)=/.test(item.search))).toEqual([]);
});

test('installed group folds persistently, stays searchable while folded, and keeps detail when custom is empty', async ({ page }) => {
  await fakeHost(page, { noCustom: true });
  await page.goto(url);
  await expect(group(page, '自定义')).toContainText('暂无自定义工作流，点右上角「新建工作流」创建。');
  await expect(detail(page).getByRole('heading', { name: 'develop' })).toBeVisible();
  const fold = group(page, '已安装').getByRole('button', { name: /^已安装/ });
  const folded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/client-state'
    && response.request().method() === 'PATCH');
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(fold).toContainText('1');
  await expect(group(page, '已安装').locator('.wf-item')).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { name: 'develop' })).toBeVisible();

  const search = page.getByRole('searchbox', { name: '搜索工作流' });
  await search.fill('develop');
  await expect(list(page).locator('.wf-item')).toHaveCount(1);
  await search.fill('');
  await expect(fold).toHaveAttribute('aria-expanded', 'false');

  await folded;
  await page.reload();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(detail(page).getByRole('heading', { name: 'develop' })).toBeVisible();
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(group(page, '已安装').locator('.wf-item')).toHaveCount(1);
});

test('a host without a workflow says so and nothing else', async ({ page }) => {
  await fakeHost(page, { noLanes: true });
  await page.goto(url);
  await expect(group(page, '自定义')).toContainText('暂无自定义工作流，点右上角「新建工作流」创建。');
  await expect(detail(page)).toHaveCount(0);
});

test('工作流的列表和详情断网时打开，恢复后自己接着读', async ({ page }) => {
  await fakeHost(page);
  const lists = await outage(page, ({ pathname }) => pathname === '/api/lanes' || pathname === '/api/lanes/copies');
  await lists.during(async () => { await page.goto(url); });
  const main = page.getByRole('main', { name: '工作流' });
  await expect(main.getByRole('alert')).toHaveCount(0);
  lists.restore();
  await expect(detail(page).getByRole('heading', { name: 'develop' })).toBeVisible({ timeout: 20_000 });

  const reads = await outage(page, ({ pathname }) => pathname === '/api/lanes/read');
  await reads.during(() => list(page).getByRole('button', { name: /^team-review/ }).click());
  await expect(main.getByRole('alert')).toHaveCount(0);
  await expect(main.getByRole('button', { name: '重试读取' })).toHaveCount(0);
  reads.restore();
  await expect(detail(page).getByRole('region', { name: '工作流说明' })).toBeVisible({ timeout: 20_000 });
});

test('删除和保存没等到回执时写结果未知，不写失败', async ({ page }) => {
  const { bodies } = await fakeHost(page);
  await page.goto(url);
  const cut = (path: string) => page.route(target => target.pathname === path, route => route.abort('internetdisconnected'));
  const unknown = '没有收到主机的回执，结果未知，请刷新核对后再操作。';
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await cut('/api/lanes/remove');
  await detail(page).getByRole('button', { name: '删除', exact: true }).click();
  const remove = page.getByRole('dialog', { name: '删除「team-review」？' });
  await remove.getByRole('button', { name: '删除', exact: true }).click();
  await expect(remove.getByRole('alert')).toHaveText(unknown);
  await remove.getByRole('button', { name: '取消', exact: true }).click();

  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  const edit = page.getByRole('region', { name: '工作流编辑页' });
  await edit.getByRole('textbox', { name: '工作流说明' }).fill('新检查');
  await expect.poll(() => bodies.filter(item => item.method === 'PUT').length).toBe(1);
  await page.route(target => /^\/api\/lanes\/copies\/[^/]+\/save$/.test(target.pathname), route => route.abort('internetdisconnected'));
  await edit.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('menu', { name: '保存方式', exact: true }).getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(edit.getByRole('alert')).toHaveText(unknown);
});

test('search, in-place detail without a model chain, built-in without delete, ifHash delete confirmation', async ({ page }) => {
  const { bodies, requests } = await fakeHost(page, { removeConflictOnce: true, workspaces: [bound('polyforge', ['polyforge'])] });
  await page.goto(url);
  const search = page.getByRole('searchbox', { name: '搜索工作流' });
  await search.fill('team');
  await expect(list(page).getByRole('button', { name: /^develop/ })).toHaveCount(0);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await expect(detail(page).getByRole('heading', { name: 'team-review' })).toBeVisible();
  await expect(detail(page).locator('.agents-detail-head .pf-tag')).toHaveText(['v3']);
  const notes = detail(page).getByRole('region', { name: '工作流说明' });
  const body = notes.locator('details.wf-brief');
  await expect(body).not.toHaveAttribute('open', '');
  await expect(body.locator('summary')).toHaveText('正文');
  await expect(notes.getByText('正文内容')).toBeHidden();
  await body.locator('summary').click();
  await expect(notes.getByText('正文内容')).toBeVisible();
  await body.locator('summary').click();
  await expect(notes.getByText('正文内容')).toBeHidden();
  await search.fill('');
  await list(page).getByRole('button', { name: /^develop/ }).click();
  await expect(detail(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置']);
  const graph = detail(page).getByRole('img', { name: '主路径与返工' });
  await expect(graph).toBeVisible();
  await expect(graph).not.toContainText('Pi · model');
  await expect(graph).not.toContainText('Claude Code · project/model');
  const sessionBox = graph.locator('.wf-graph-node[data-step="build"] .wf-graph-box');
  const toolBox = graph.locator('.wf-graph-node[data-step="merge"] .wf-graph-box');
  await expect(graph.getByText('build', { exact: true })).toBeVisible();
  await expect.poll(() => sessionBox.evaluate(el => getComputedStyle(el).fill)).toBe('rgb(230, 246, 238)');
  await expect.poll(() => toolBox.evaluate(el => getComputedStyle(el).fill)).toBe('rgb(255, 255, 255)');
  for (const theme of ['light', 'dark', 'mist']) {
    const least = await graph.evaluate((svg, theme) => {
      document.documentElement.dataset.theme = theme;
      const canvas = document.createElement('canvas').getContext('2d')!;
      const light = (colour: string) => {
        canvas.fillStyle = colour; canvas.fillRect(0, 0, 1, 1);
        const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map(part => (part /= 255) <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4) as [number, number, number];
        return .2126 * r + .7152 * g + .0722 * b;
      };
      const ratio = (one: string, other: string) => {
        const [high, low] = [light(one), light(other)].sort((a, b) => b - a) as [number, number];
        return (high + .05) / (low + .05);
      };
      const frame = svg.parentElement!, style = (selector: string) => getComputedStyle(frame.querySelector(selector)!);
      const behind = getComputedStyle(frame).backgroundColor;
      return { edge: ratio(style('.wf-graph-edge').stroke, behind), back: ratio(style('.wf-graph-back').stroke, behind),
        note: ratio(style('small').color, behind), step: ratio(style('.wf-graph-node text').fill, style('.wf-graph-box').fill) };
    }, theme);
    expect(Math.min(least.edge, least.back), theme).toBeGreaterThanOrEqual(3);
    expect(Math.min(least.note, least.step), theme).toBeGreaterThanOrEqual(4.5);
  }
  const steps = detail(page).getByRole('region', { name: '步骤表' });
  await expect(steps).toContainText('工具 · 合入');
  await expect(steps).not.toContainText('本机模型链');
  await expect(steps).not.toContainText('主机默认：');
  await expect(steps).not.toContainText('项目覆盖：');
  await expect(steps).toContainText('file:report.md');
  for (const cell of await steps.locator('tbody tr').first().locator('td.wf-step-short').all()) {
    expect(await cell.evaluate(element => getComputedStyle(element).whiteSpace)).toBe('nowrap');
  }
  expect(await steps.locator('tbody tr').first().locator('td.wf-step-short code').evaluate(element => getComputedStyle(element).wordBreak)).toBe('keep-all');
  expect(requests.filter(item => item.path === '/api/settings' || item.path.startsWith('/api/projects/'))).toEqual([]);
  await expect(detail(page).getByText('_shared/guide.md')).toBeVisible();
  await expect(detail(page).getByRole('button', { name: /分享|发布/ })).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: /^删除$|更新/ })).toHaveCount(0);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await expect(detail(page).getByRole('button', { name: '删除' })).toBeVisible();
  await expect(page.locator('button[data-kind="danger"]')).toHaveCount(0);
  await detail(page).getByRole('button', { name: '删除' }).click();
  let confirm = page.getByRole('dialog');
  await expect(confirm).toContainText('删除后，新工单不能再选它。');
  await expect(confirm.getByRole('button', { name: '删除' })).toHaveAttribute('data-kind', 'danger');
  await confirm.getByRole('button', { name: '删除' }).click();
  await expect(confirm.getByRole('alert')).toContainText('changed since it was read');
  await confirm.getByRole('button', { name: '重新加载' }).click();
  await detail(page).getByRole('button', { name: '删除' }).click();
  confirm = page.getByRole('dialog');
  await confirm.getByRole('button', { name: '删除' }).click();
  await expect(list(page).getByRole('button', { name: /^team-review/ })).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { name: 'develop' })).toBeVisible();
  const removals = bodies.filter(item => item.path === '/api/lanes/remove');
  expect(removals).toHaveLength(2);
  expect(removals[0]!.body.ifHash).toBeTruthy();
  expect(removals[1]!.body.ifHash).toBe(removals[0]!.body.ifHash);
});
test('without a signed-in host the page says what is needed', async ({ page }) => {
  await fakeHost(page);
  await page.goto(`${url}?blocked=${encodeURIComponent('请先登录主机。')}`);
  await expect(page.getByText('请先登录主机。')).toBeVisible();
});
for (const [name, workspaces, why] of [
  ['the host has no workspace', [], '暂无工作空间'],
  ['no workspace binds a project', [bound('polyforge', [])], '工作空间均未配置 AIHub · 项目'],
  ['the workspaces cannot be read', 'unreadable', '无法读取工作空间。'],
] as const) test(`when ${name}, workflows are still read and edited; only 分析 and the project settings link wait`, async ({ page }) => {
  await fakeHost(page, { workspaces: workspaces as FakeOptions['workspaces'] });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await expect(detail(page).getByRole('button', { name: '分析' })).toBeDisabled();
  await expect(detail(page).getByRole('button', { name: '分析' })).toHaveAttribute('title', why);
  await expect(detail(page).getByRole('button', { name: '在项目设置里选模型 ›' })).toHaveCount(0);
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' }).getByRole('textbox', { name: '工作流名称' })).toHaveValue('team-review');
});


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

test('分析 a lane: its statistics, versions, findings and the suggestions that stand on them', async ({ page }, info) => {
  const { bodies } = await fakeHost(page, { analyses: { starts: [analysisOf({ state: 'running', suggestions: [], dropped: 0 })], then: { state: 'done', suggestions: suggestionsOf, dropped: 1 } } });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'team-review');
  await expect(dialog.getByText('这条工作流还没有分析过。')).toBeVisible();
  const every = dialog.locator('label', { hasText: '包括这个 AIHub 上我能读的所有项目' });
  const box = (await every.getByRole('checkbox').boundingBox())!, words = await ink(every);
  expect(words.left - box.x - box.width).toBeCloseTo(8, 0);
  expect(Math.abs((words.top + words.bottom) / 2 - box.y - box.height / 2)).toBeLessThanOrEqual(1);
  await dialog.getByRole('button', { name: '开始分析' }).click();
  expect(bodies.filter(item => item.path === '/api/workflow-analyses').map(item => ({ ...item.body, since: typeof item.body.since }))).toEqual([
    { profile: 'public', project: 'polyforge', lane: 'team-review', since: 'string' }]);
  await expect(dialog.getByText('改进意见（2）')).toBeVisible();
  await expect(dialog.getByRole('region', { name: '运行统计' })).toContainText('首轮审查通过率40%');
  await expect(dialog.getByRole('row', { name: /耗时最长的步骤/ })).toContainText('build 25 分钟 / 45 分钟、review 4 分钟 / 6 分钟');
  await expect(dialog.getByRole('region', { name: '版本对比' }).locator('tbody tr')).toHaveText([/v1.*3.*0%/, /v2.*2.*100%/]);
  await expect(dialog.locator('[data-finding="F2"]')).toContainText('review 退回 build 5 次，涉及 3 张票工单：polyforge#2、polyforge#3、polyforge#4');
  await expect(dialog.locator('[data-suggestion="F2"]')).toContainText('证据：polyforge#2、polyforge#3、polyforge#4，共 5 次（F2）');
  await expect(dialog.getByText('另有 1 条意见没有对应的发现，已略去。')).toBeVisible();
  await page.screenshot({ path: info.outputPath('analysis-1440.png') });
  await expect(dialog.getByRole('button', { name: '改进（2 条）' })).toBeVisible();
});

test('the built-in AIHub goes by one name where 分析 picks a project', async ({ page }) => {
  await fakeHost(page);
  await page.route('**/api/workspaces', route => route.fulfill({ json: { root: '/workspace', hostRoot: null, unregistered: [],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1', builtin: 'unknown' }, { profile: 'lab', state: 'serving', configHash: 'sha-1' }],
    workspaces: [{ path: '/workspace/both', name: 'both', bindings: [{ profile: 'default', projects: ['notes'] }, { profile: 'lab', projects: ['web'] }] }] } }));
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  await expect(analysisDialog(page, 'team-review').getByRole('combobox', { name: '项目' }).locator('option')).toHaveText(['内置·notes', 'lab.web']);
});

test('分析 opens with the latest analysis\'s own choices — all projects, its window, its version — and another project with its own or the defaults', async ({ page }, info) => {
  await fakeHost(page, { workspaces: [bound('polyforge', ['polyforge', 'sandbox']), bound('web', ['polyforge', 'web'])], analyses: { starts: [], existing: [
    analysisOf({ all_projects: true, version: 'v2', since: '2026-11-07T00:00:00Z' }),
    analysisOf({ id: 'la_00000000000000b2', project: 'sandbox', since: '2026-06-10T00:00:00Z' })] } });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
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
  await expect(dialog.getByRole('combobox', { name: '项目' }).locator('option')).toHaveText(['polyforge', 'sandbox', 'web']);
  await expect(dialog.locator('[data-analysis]')).toContainText('版本 v2 · 2026-11-07 至 2026-12-07 · 所有可读项目');
  await choices(true, '30', 'v2');
  await page.screenshot({ path: info.outputPath('analysis-choices-1440.png') });
  await all.uncheck();
  await days.selectOption('90');
  await dialog.getByRole('combobox', { name: '项目' }).selectOption({ label: 'sandbox' });
  await expect(dialog.locator('[data-analysis]')).toContainText('2026-06-10 至 2026-12-07 · 项目 sandbox');
  await choices(false, '180', '');
  await dialog.getByRole('combobox', { name: '项目' }).selectOption({ label: 'web' });
  await expect(dialog.getByText('这条工作流还没有分析过。')).toBeVisible();
  await choices(false, '90', '');
  await dialog.getByRole('combobox', { name: '项目' }).selectOption({ label: 'polyforge' });
  await choices(true, '30', 'v2');
});

test('分析 says when there is nothing to improve, and too few tickets', async ({ page }) => {
  await fakeHost(page, { analyses: { starts: [analysisOf({ lane: 'develop', verdict: 'none', findings: [], suggestions: [], task_id: null, dropped: 0 }),
    analysisOf({ id: 'la_00000000000000a2', verdict: 'insufficient', findings: [], suggestions: [], task_id: null, dropped: 0,
      stats: { tickets: 2, versions: ['builtin'], overall: block(2, null), by_version: { builtin: block(2, null) } } })] } });
  await page.goto(url);
  await group(page).getByRole('button', { name: /^develop/ }).click();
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
    await fakeHost(page, { analyses: { starts: [], existing: [analysisOf({ all_projects: true })] } });
    await page.goto(url);
    await list(page).getByRole('button', { name: /^team-review/ }).click();
    await detail(page).getByRole('button', { name: '分析' }).click();
    const dialog = analysisDialog(page, 'team-review');
    await expect(dialog.locator('[data-analysis]')).toContainText('所有可读项目');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await expect(dialog.getByText('改进意见（2）')).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^(开始分析|重新分析)$/ })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: /^改进/ })).toHaveCount(0);
    await expect(dialog.getByRole('checkbox', { name: /返工/ })).toHaveCount(0);
  });
});

test('workflow rules render as one line of effective values without unset cards', async ({ page }) => {
  await fakeHost(page); await page.goto(url);
  await list(page).getByRole('button', { name: /^develop/ }).click();
  const rules = detail(page).locator('.wf-rules');
  await expect(rules).toHaveText('最多返工 2 次 · 需要验收 · 同项目同时仅执行一张工单 · 子工单分支 work/wf · 只用于 docs_path 声明的路径 · 可调参数：slug、note');
  await expect(detail(page)).not.toContainText('未设置');
  const lines = await rules.evaluate(el => new Set([...(() => {
    const range = document.createRange(); range.selectNodeContents(el); return [...range.getClientRects()];
  })()].map(rect => Math.round(rect.top))).size);
  expect(lines).toBe(1);
});

test('a lane without ticket fields shows standalone rules without acceptance or rework wording', async ({ page }) => {
  await fakeHost(page, { bareLane: true }); await page.goto(url);
  await list(page).getByRole('button', { name: /^bare/ }).click();
  const rules = detail(page).locator('.wf-rules');
  await expect(rules).toHaveText('最多退回 2 次 · 同一工作空间可同时执行多个');
  await expect(detail(page)).not.toContainText('未设置');
  await expect(detail(page)).not.toContainText('需要验收');
  await expect(detail(page)).not.toContainText('返工');
  await expect(detail(page).getByRole('img', { name: '主路径与退回' })).toBeVisible();
});

test('a lane with acceptance none says it needs no acceptance', async ({ page }) => {
  await fakeHost(page, { noneAcceptanceLane: true }); await page.goto(url);
  await list(page).getByRole('button', { name: /^no-acceptance/ }).click();
  await expect(detail(page).locator('.wf-rules')).toHaveText('最多返工 2 次 · 不需要验收 · 同项目可同时执行多张工单');
});

test('standalone weekly lane with acceptance none uses standalone wording across detail, history, diff and editor', async ({ page }) => {
  await fakeHost(page, { weeklyLane: true }); await page.goto(url);
  await list(page).getByRole('button', { name: /^weekly/ }).click();
  await expect(detail(page).locator('.wf-rules')).toHaveText('最多退回 2 次 · 同一工作空间可同时执行多个 · 可调参数：since、repo');
  await expect(detail(page).getByRole('img', { name: '主路径与退回' })).toBeVisible();
  await expect(detail(page)).not.toContainText('需要验收');
  await expect(detail(page)).not.toContainText('不需要验收');
  await expect(detail(page)).not.toContainText('返工');

  const history = detail(page).getByRole('region', { name: '历史版本' });
  await history.locator('[data-version="2"]').getByRole('button', { name: '查看内容' }).click();
  const versionView = history.getByRole('region', { name: '版本内容' });
  await expect(versionView).toContainText('退回到 collect');
  await expect(versionView).toContainText('什么时候退回');
  await expect(versionView).not.toContainText('返工');

  await history.locator('[data-version="1"]').getByRole('button', { name: '与当前对比' }).click();
  await expect(history.getByRole('region', { name: '与当前对比' })).toHaveCount(0);
  const diffDialog = page.getByRole('dialog');
  await expect(diffDialog).toContainText('步骤 write');
  await expect(diffCells(diffDialog, 'add')).toHaveText(['＋退回：collect']);
  await expect(diffDialog).not.toContainText('返工');
  await diffDialog.getByRole('button', { name: '关闭' }).last().click();
  await expect(diffDialog).toHaveCount(0);

  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor(page).getByRole('img', { name: '主路径与退回' })).toBeVisible();
  await expect(editor(page)).toContainText('什么时候退回');
  await expect(editor(page)).not.toContainText('返工');
});

test('viewing a standalone historical version of a ticket-only lane uses standalone wording', async ({ page }) => {
  await fakeHost(page, { weeklyPromotedLane: true }); await page.goto(url);
  await list(page).getByRole('button', { name: /^weekly-merge/ }).click();
  await expect(detail(page).getByRole('img', { name: '主路径与返工' })).toBeVisible();

  const history = detail(page).getByRole('region', { name: '历史版本' });
  await history.locator('[data-version="1"]').getByRole('button', { name: '查看内容' }).click();
  const versionView = history.getByRole('region', { name: '版本内容' });
  await expect(versionView).toContainText('退回到 collect');
  await expect(versionView).toContainText('什么时候退回');
  await expect(versionView).not.toContainText('返工');
});

test('a workflow of two steps draws its graph at its own size, not stretched to the page', async ({ page }) => {
  await fakeHost(page); await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  const graph = detail(page).getByRole('img', { name: /^主路径与/ });
  await expect(graph).toBeVisible();
  const scale = await graph.evaluate((svg: SVGSVGElement) => svg.getBoundingClientRect().width / svg.viewBox.baseVal.width);
  expect(scale).toBeLessThanOrEqual(1.01);
});

test('a step card shows its run type and budget without a model chain, and keeps its geometry', async ({ page }, info) => {
  const chain = ['pi:polyforge-b6857920-0589-438d-bb45-f097e4bd6513/gpt-6.3-astra', 'antigravity:gemini-4-neon-high', 'claude:default:high'];
  await fakeHost(page, { buildModels: chain }); await page.goto(url);
  await list(page).getByRole('button', { name: /^develop/ }).click();
  const graph = detail(page).getByRole('img', { name: '主路径与返工' });
  const card = graph.locator('.wf-graph-node').filter({ has: page.getByText('build', { exact: true }) });
  const lines = card.locator('.wf-graph-sub');
  await expect(lines).toHaveCount(1);
  expect(await lines.evaluateAll(all => all.map(line => [...line.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join(''))))
    .toEqual(['会话 · 30 分钟']);
  const row = detail(page).getByRole('region', { name: '步骤表' }).locator('tbody tr').first();
  await expect(row).not.toContainText('本机模型链');
  await expect(row).not.toContainText('项目覆盖');
  await expect(row).not.toContainText('gpt-6.3-astra');
  const box = (await card.locator('.wf-graph-box').boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(260);
  let above = 0;
  for (const line of await lines.all()) {
    const at = (await line.boundingBox())!;
    expect(at.x).toBeGreaterThanOrEqual(box.x); expect(at.x + at.width).toBeLessThanOrEqual(box.x + box.width);
    expect(at.y).toBeGreaterThan(above); expect(at.y + at.height).toBeLessThanOrEqual(box.y + box.height);
    above = at.y;
  }
  expect(new Set(await graph.locator('.wf-graph-box').evaluateAll(all => all.map(rect => rect.getAttribute('height')))).size).toBe(1);
  const backCheck = await graph.evaluate(svg => {
    const boxes = [...svg.querySelectorAll<SVGGElement>('.wf-graph-node')].map(n => ({
      id: n.dataset.step ?? '',
      box: n.querySelector<SVGRectElement>('.wf-graph-box')!.getBBox(),
    }));
    const paths = [...svg.querySelectorAll<SVGPathElement>('.wf-graph-back')];
    const trunk = paths.find(p => p.hasAttribute('marker-end'));
    if (!trunk) return { count: paths.length, issues: ['missing back trunk marker-end'] };
    const issues: string[] = [];
    for (const p of paths) {
      const len = p.getTotalLength();
      for (let d = 2; d < len - 2; d += 2) {
        const pt = p.getPointAtLength(d);
        for (const { id, box } of boxes) {
          if (pt.x > box.x + 1 && pt.x < box.x + box.width - 1 && pt.y > box.y + 1 && pt.y < box.y + box.height - 1) {
            issues.push(`back crosses ${id}`);
            break;
          }
        }
      }
    }
    const buildBox = boxes.find(b => b.id === 'build')!.box;
    const tip = trunk.getPointAtLength(trunk.getTotalLength());
    const touchesBuild = tip.x >= buildBox.x - 2 && tip.x <= buildBox.x + buildBox.width + 2
      && tip.y >= buildBox.y - 2 && tip.y <= buildBox.y + buildBox.height + 2;
    if (!touchesBuild) issues.push(`back tip (${tip.x},${tip.y}) missed build`);
    return { count: paths.length, issues };
  });
  expect(backCheck.count).toBeGreaterThan(0);
  expect(backCheck.issues).toEqual([]);
  await detail(page).screenshot({ path: `${process.env.WF_SCREENSHOT_DIR ?? info.outputDir}/step-card.png` });
});

test('the editor page opens the workflow session of its copy and renders it through the app slot', async ({ page }) => {
  await fakeHost(page); await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('region', { name: '工作流编辑页' });
  await expect(editor).toBeVisible();
  await expect(editor.locator('[data-session-slot="wf-session-1"]')).toContainText('会话插槽 wf-session-1');
  await expect(page.locator('button[data-kind="danger"]')).toHaveCount(0);
  const calls = await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls);
  expect(calls).toEqual([{ id: 'wf_1111111111111111' }]);
});

test.describe('on a phone, workflows are read-only single column with back', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });
  test('list, detail graph, analysis only, back; no write actions', async ({ page }, info) => {
    const { bodies } = await fakeHost(page); await page.goto(url);
    await expect(page.getByRole('button', { name: '新建工作流', exact: true })).toHaveCount(0); await list(page).getByRole('button', { name: /^develop/ }).click();
    await expect(detail(page).getByRole('img', { name: '主路径与返工' })).toBeVisible(); await expect(detail(page).getByRole('button', { name: /编辑|复制一份|删除|更新/ })).toHaveCount(0);
    await expect(detail(page).getByRole('button', { name: '分析' })).toBeVisible(); await page.screenshot({ path: `${process.env.WF_SCREENSHOT_DIR ?? info.outputDir}/workflows-narrow-390.png`, fullPage: true });
    await detail(page).getByRole('button', { name: '返回列表' }).click(); await expect(list(page).getByRole('button', { name: /^develop/ })).toBeVisible();
    await expect(page.getByRole('region', { name: '工作流编辑页' })).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls)).toEqual([]);
    expect(bodies.filter(item => item.path.startsWith('/api/lanes/copies'))).toEqual([]);
  });
  test('a broken workflow does not offer the repair a phone cannot make', async ({ page }) => {
    await fakeHost(page, { brokenLanes: true }); await page.goto(url);
    await list(page).getByRole('button', { name: /^handmade/ }).click();
    await expect(detail(page).getByRole('alert').first()).toContainText('LANE.md 格式错误', { timeout: 20_000 });
    await expect(detail(page).getByText('就能恢复')).toHaveCount(0);
  });
  test('empty custom workflows on a phone tell the user to create on desktop', async ({ page }) => {
    await fakeHost(page, { noCustom: true });
    await page.goto(url);
    await expect(group(page, '自定义')).toContainText('暂无自定义工作流，请在电脑上新建。');
  });
  test('the workflow rules wrap inside the page without overflowing', async ({ page }) => {
    await fakeHost(page); await page.goto(url);
    await list(page).getByRole('button', { name: /^develop/ }).click();
    const rules = detail(page).locator('.wf-rules');
    await expect(rules).toContainText('只用于 docs_path 声明的路径');
    const metrics = await rules.evaluate(el => {
      const range = document.createRange(); range.selectNodeContents(el);
      const lines = new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size;
      const box = el.getBoundingClientRect();
      return { lines, right: box.right, viewport: window.innerWidth, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
    });
    expect(metrics.lines).toBeGreaterThan(1);
    expect(metrics.right).toBeLessThanOrEqual(metrics.viewport);
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
  });
});

const wait = { timeout: 20_000 };
const noStepsHint = '暂无步骤，在左侧告诉 AI 你想要什么流程';
const editor = (page: Page) => page.getByRole('region', { name: '工作流编辑页' });
const detailPane = (page: Page) => page.getByRole('region', { name: '工作流详情' });
const setStatus = (page: Page, next: object, kind: 'activity' | 'settled' = 'activity') => page.evaluate(([value, event]) => {
  const w = window as unknown as { __wfSetSessionStatus?: (next: object) => void; __wfSessionEvent?: (kind: string) => void };
  w.__wfSetSessionStatus?.(value); w.__wfSessionEvent?.(event);
}, [next, kind] as const);

test('workflow copy entries: built-in can edit and copy; new without steps; edit autosaves; save writes directly and refreshes list', async ({ page }) => {
  const { bodies } = await fakeHost(page);
  await page.goto(url);
  await list(page).getByRole('button', { name: /^develop/ }).click();
  await expect(detailPane(page).getByRole('button', { name: '编辑', exact: true })).toBeVisible();
  await expect(detailPane(page).getByRole('button', { name: '复制一份' })).toBeVisible();
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await expect(detailPane(page).getByRole('button', { name: '编辑', exact: true })).toBeVisible();
  await expect(detailPane(page).getByRole('button', { name: '复制一份' })).toBeVisible();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor(page)).toBeVisible();
  const name = editor(page).getByRole('textbox', { name: '工作流名称' });
  await expect(name).toHaveValue('team-review');
  const summary = editor(page).getByRole('textbox', { name: '工作流说明' });
  await expect(summary).toHaveValue('检查');
  for (const heading of await editor(page).getByRole('heading', { level: 2 }).all()) await expect(heading).toHaveCSS('font-size', '13px');
  for (const label of await editor(page).locator('.wf-copy-pane .desktop-field-label').all()) await expect(label).toHaveCSS('clip-path', 'inset(50%)');
  await expect(editor(page).getByRole('textbox', { name: '工作流正文 Markdown' })).toBeVisible();
  await expect(editor(page).getByRole('img', { name: '主路径与返工' })).toBeVisible();
  const beforeInvalid = bodies.filter(item => item.method === 'PUT').length;
  await name.fill('');
  await expect.poll(() => bodies.filter(item => item.method === 'PUT').length).toBeGreaterThan(beforeInvalid);
  await expect(editor(page).getByRole('textbox', { name: 'LANE.md 原文' })).toHaveCount(0); await expect(name).toHaveValue('');
  await name.fill('team-review');
  await expect.poll(() => String(bodies.filter(item => item.method === 'PUT').at(-1)?.body.content)).toContain('team-review');
  await summary.fill('新检查');
  await expect.poll(() => String(bodies.filter(item => item.method === 'PUT').at(-1)?.body.content)).toContain('新检查');
  const put = bodies.filter(item => item.method === 'PUT').at(-1)!;
  expect(put.body.path).toBe('LANE.md');
  expect(String(put.body.content)).toContain('新检查');
  expect(put.body.ifHash).toBeTruthy();
  await expect(editor(page).locator('header').getByRole('status')).toHaveText('未保存');
  expect(await page.evaluate(async () => (window as unknown as { __wfPrepareRefresh: () => Promise<unknown> }).__wfPrepareRefresh())).toMatchObject({ ok: false, reason: expect.stringContaining('工作流副本有未保存改动') });
  expect(await page.evaluate(() => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; })).toBe(true);
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('menu', { name: '保存方式', exact: true }).getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0);
  await expect(detailPane(page)).toContainText('v4');

  await page.getByRole('button', { name: '新建' }).click();
  const newDialog = page.getByRole('dialog', { name: '新建工作流' });
  await newDialog.getByRole('textbox', { name: '名称' }).fill('fresh-lane');
  await newDialog.getByRole('button', { name: '创建副本' }).click();
  await expect(editor(page)).toBeVisible();
  await expect(editor(page).getByRole('textbox', { name: '工作流名称' })).toHaveValue('fresh-lane');
  await expect(editor(page).getByText(noStepsHint)).toBeVisible();
  const back = editor(page).getByRole('button', { name: '返回列表' });
  expect((await back.locator('svg').boundingBox())!.x, 'the way back starts where the content does').toBeCloseTo((await editor(page).locator('.split-editor').boundingBox())!.x, 0);
  await back.click();
  await expect(editor(page)).toHaveCount(0);

  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '复制一份' }).click();
  const cloneDialog = page.getByRole('dialog');
  const cloneName = cloneDialog.getByRole('textbox', { name: '名称' });
  await cloneName.fill('develop');
  await cloneDialog.getByRole('button', { name: '创建副本' }).click();
  await expect(cloneDialog.getByRole('alert')).toContainText('already exists');
  await cloneName.fill('team-review-copy');
  await cloneDialog.getByRole('button', { name: '创建副本' }).click();
  await expect(editor(page)).toBeVisible();
  await expect(editor(page).getByRole('textbox', { name: '工作流名称' })).toHaveValue('team-review-copy');
});

test('a new workflow without steps says what to do instead of an error, and saves once the conversation wrote a step', async ({ page }) => {
  const { bodies, copies } = await fakeHost(page); await page.goto(url);
  await page.getByRole('button', { name: '新建' }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作流' });
  await dialog.getByRole('textbox', { name: '名称', exact: true }).fill('fresh-lane');
  await dialog.getByRole('button', { name: '创建副本' }).click();
  await expect(editor(page).getByText(noStepsHint)).toBeVisible(wait);
  await expect(editor(page).getByRole('alert')).toHaveCount(0);
  await expect(editor(page).getByText('头部解析失败')).toHaveCount(0);
  await expect(editor(page).getByRole('textbox', { name: 'LANE.md 原文' })).toHaveCount(0);
  await expect(editor(page).getByRole('img', { name: '主路径与返工' })).toHaveCount(0);
  const save = editor(page).getByRole('button', { name: '保存', exact: true });
  await expect(save).toBeDisabled();
  await expect(save).toHaveAccessibleDescription('至少要有一个步骤');
  await expect(editor(page).getByText('至少要有一个步骤')).toBeVisible();
  const name = editor(page).getByRole('textbox', { name: '工作流名称' });
  await name.fill('first-lane');
  await expect.poll(() => String(bodies.filter(item => item.method === 'PUT').at(-1)?.body.content), wait).toContain('lane: first-lane');
  await expect(editor(page).getByText(noStepsHint)).toBeVisible();
  await expect(editor(page).getByRole('alert')).toHaveCount(0);
  await setStatus(page, { running: true });
  await expect(name).toBeDisabled(wait);
  const copy = [...copies.values()][0]!;
  copy.files['LANE.md'] = '---\nformat: 1\nlane: first-lane\nsummary: 新流程\nsteps:\n  - id: work\n    run: tool:sync\n---\n正文\n';
  copy.hash = versionHash('9');
  await setStatus(page, {}, 'settled');
  await expect(editor(page).getByRole('img', { name: '主路径与返工' })).toBeVisible(wait);
  await expect(editor(page).getByText(noStepsHint)).toHaveCount(0);
  await expect(editor(page).getByText('至少要有一个步骤')).toHaveCount(0);
  await expect(save).toBeEnabled(wait);
  await save.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0, wait);
  await expect(list(page).getByRole('button', { name: /^first-lane/ })).toBeVisible(wait);
});

test('a broken header still shows its error and the raw LANE.md', async ({ page }) => {
  const id = 'wf_4444444444444444';
  await fakeHost(page, { copies: [{ id, kind: 'new', baseHash: versionHash('0'), hash: versionHash('0'), createdAt: '2026-12-20T00:00:00Z', name: 'broken',
    errors: ['LANE.md 格式错误：lane'], files: { 'LANE.md': '---\nformat: 1\nsummary: 坏\nsteps: []\n---\n正文\n' } }] });
  await page.goto(url);
  await list(page).locator(`[data-copy="${id}"]`).getByRole('button', { name: '继续编辑' }).click();
  await expect(editor(page).getByText('LANE.md 头部解析失败')).toBeVisible(wait);
  await expect(editor(page).getByRole('alert').first()).toContainText('LANE.md 格式错误：lane');
  await expect(editor(page).getByRole('textbox', { name: 'LANE.md 原文' })).toHaveValue(/summary: 坏/);
  await expect(editor(page).getByText(noStepsHint)).toHaveCount(0);
});

const repairHint = '点击「编辑」，修复后点击「保存」即可恢复。';
test('a broken workflow says how to repair it', async ({ page }, info) => {
  await fakeHost(page, { brokenLanes: true }); await page.goto(url);
  await list(page).getByRole('button', { name: /^shipped/ }).click();
  await expect(detailPane(page).getByRole('alert').first()).toContainText('LANE.md 格式错误', wait);
  await expect(detailPane(page).getByText(repairHint)).toHaveCount(0);
  await list(page).getByRole('button', { name: /^handmade/ }).click();
  await expect(detailPane(page).getByRole('alert').first()).toContainText('LANE.md 格式错误', wait);
  await expect(detailPane(page).getByText(repairHint)).toBeVisible(wait);
  await page.screenshot({ path: `${process.env.WF_SCREENSHOT_DIR ?? info.outputDir}/workflow-broken-1440.png` });
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const raw = editor(page).getByRole('textbox', { name: 'LANE.md 原文' });
  await expect(raw).toHaveValue(/summary: 手工放的流程/, wait);
  await raw.fill('---\nformat: 1\nlane: handmade\nsummary: 手工放的流程\nsteps:\n  - id: work\n    run: tool:sync\n---\n正文\n');
  await editor(page).getByRole('button', { name: '保存', exact: true }).click(wait);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0, wait);
  await expect(detailPane(page).getByRole('img', { name: '主路径与返工' })).toBeVisible(wait);
  await expect(detailPane(page).getByText(repairHint)).toHaveCount(0);
});

test('clearing the summary is refused at 保存 with its reason', async ({ page }) => {
  const { bodies } = await fakeHost(page); await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const summary = editor(page).getByRole('textbox', { name: '工作流说明' });
  await expect(summary).toHaveValue('检查', wait);
  await summary.fill('');
  await expect(editor(page).getByRole('img', { name: '主路径与返工' })).toBeVisible();
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor(page).getByRole('alert')).toContainText('无法保存：LANE.md 格式错误：summary', wait);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(bodies.filter(item => item.path.endsWith('/save'))).toEqual([]);
});

const columns = (page: Page) => editor(page).evaluate(el => {
  const box = (selector: string) => { const { left, right, top, bottom, width, height } = el.querySelector(selector)!.getBoundingClientRect(); return { left, right, top, bottom, width, height }; };
  const surface = el.closest('.wf-page')!, { left, right } = surface.getBoundingClientRect();
  return { session: box('.split-editor > aside'), main: box('.split-editor > article'), page: { left, right },
    pageOverflowX: surface.scrollWidth - surface.clientWidth, pageOverflowY: surface.scrollHeight - surface.clientHeight };
});

test('the workflow list and details widen to 1800', async ({ page }) => {
  await page.setViewportSize({ width: 2200, height: 1000 });
  await fakeHost(page); await page.goto(url);
  await expect(detail(page).getByRole('img', { name: '主路径与返工' })).toBeVisible(wait);
  expect(await page.locator('.wf-content').evaluate(el => el.getBoundingClientRect().width)).toBe(1800);
});

test('a window too narrow for two columns stacks the conversation above the editor, without a divider or sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 901, height: 800 });
  await fakeHost(page);
  await page.goto(url);
  await detailPane(page).getByRole('button', { name: '返回列表' }).click();
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor(page).getByRole('textbox', { name: '工作流名称' })).toBeVisible(wait);
  await expect(editor(page).getByRole('separator')).toHaveCount(0);
  const at = await columns(page);
  expect(at.session.bottom).toBeLessThanOrEqual(at.main.top);
  expect(at.session.height).toBe(400);
  expect(Math.abs(at.session.width - at.main.width)).toBeLessThanOrEqual(1);
  expect(at.pageOverflowX).toBe(0);
  expect(at.pageOverflowY).toBeGreaterThan(0);
  expect(await editor(page).locator('.split-editor > article').evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
  await page.setViewportSize({ width: 901, height: 500 });
  await expect.poll(async () => (await columns(page)).session.height, wait).toBe(300);
});

test('copy editor locks while session busy, rereads after, handles conflicts latest/overwrite, save failure and discard pending save', async ({ page }) => {
  const { bodies } = await fakeHost(page, { writeConflictTimes: 2, discardPendingOnce: true, saveConflictOnce: true });
  let copyReads = 0;
  page.on('request', request => {
    if (request.method() === 'GET' && /\/api\/lanes\/copies\/wf_/.test(request.url())) copyReads++;
  });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor(page)).toBeVisible();
  const summary = editor(page).getByRole('textbox', { name: '工作流说明' });
  await expect(summary).toHaveValue('检查');
  const reads = () => page.evaluate(() => (window as unknown as { __wfStatusReads?: () => number }).__wfStatusReads?.() ?? 0);
  await expect.poll(reads).toBe(1); await page.waitForTimeout(900); expect(await reads()).toBe(1);
  await setStatus(page, { running: true });
  await expect(editor(page).locator('header').getByRole('status')).toHaveText('AI 正在回复 · 回复后可编辑');
  expect(await page.evaluate(async () => (window as unknown as { __wfPrepareRefresh: () => Promise<unknown> }).__wfPrepareRefresh())).toMatchObject({ ok: false, reason: expect.stringContaining('工作流会话回复中') });
  expect(await page.evaluate(() => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; })).toBe(true);
  await expect(summary).toBeDisabled();
  await expect(editor(page).getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await expect(editor(page).getByRole('button', { name: '试跑', exact: true })).toBeDisabled();
  const beforeReads = copyReads;
  await setStatus(page, { running: false }, 'settled');
  await expect(editor(page).locator('header').getByRole('status')).toHaveText('还没改动');
  await expect.poll(() => copyReads).toBeGreaterThan(beforeReads);
  for (const busy of [{ awaiting: true }, { background: 1 }]) {
    const reads = copyReads; await setStatus(page, busy);
    await expect(editor(page).locator('header').getByRole('status')).toHaveText('AI 正在回复 · 回复后可编辑');
    await setStatus(page, {}, 'settled');
    await expect(editor(page).locator('header').getByRole('status')).toHaveText('还没改动');
    await expect.poll(() => copyReads).toBeGreaterThan(reads);
  }

  await summary.fill('冲突一');
  await expect(editor(page).getByText(/冲突：/)).toBeVisible();
  await editor(page).getByRole('button', { name: '载入最新' }).click();
  await expect(summary).toHaveValue('检查');
  await summary.fill('冲突二');
  await expect(editor(page).getByText(/冲突：/)).toBeVisible();
  await editor(page).getByRole('button', { name: '覆盖' }).click();
  await expect(editor(page).getByText(/冲突：/)).toHaveCount(0);
  await expect(summary).toHaveValue('冲突二');
  const overwrite = bodies.filter(item => item.method === 'PUT' && !('ifHash' in item.body)).at(-1);
  expect(overwrite?.body.path).toBe('LANE.md');

  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('menu', { name: '保存方式', exact: true }).getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(editor(page).getByRole('alert')).toContainText('待完成保存');

  await editor(page).getByRole('button', { name: '放弃修改' }).click();
  const dialog = page.getByRole('dialog', { name: '放弃修改？' });
  await dialog.getByRole('button', { name: '放弃修改' }).click();
  await expect(dialog.getByRole('alert')).toContainText('待完成保存');
  await expect(dialog.getByRole('alert')).toContainText('请先重新保存或删除工作流');
  await dialog.getByRole('button', { name: '放弃修改' }).click();
  await expect(editor(page)).toHaveCount(0);
  await expect(list(page).getByRole('button', { name: /^team-review/ })).toBeVisible();
});

test('saving while a copy write is still pending shows the warning and does not save', async ({ page }) => {
  const { bodies } = await fakeHost(page, { writeBusyTimes: 99 });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const summary = editor(page).getByRole('textbox', { name: '工作流说明' });
  await expect(summary).toHaveValue('检查');
  await summary.fill('待写入');
  await expect.poll(() => bodies.filter(item => item.method === 'PUT').length).toBeGreaterThan(0);
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor(page).getByText('还有改动尚未写入副本，请等待写入完成或会话回复结束后再保存。')).toBeVisible();
  expect(bodies.filter(item => item.path.endsWith('/save'))).toEqual([]);
});

test('pending edits survive busy and rewrite with ifHash after the reply ends', async ({ page }) => {
  const { bodies } = await fakeHost(page, { writeBusyTimes: 1 });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const summary = editor(page).getByRole('textbox', { name: '工作流说明' });
  await expect(summary).toHaveValue('检查');
  await summary.fill('忙时修改');
  await expect.poll(() => bodies.filter(item => item.method === 'PUT').length).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __wfStatusReads?: () => number }).__wfStatusReads?.() ?? 0)).toBe(2);
  await expect(editor(page).getByText(/冲突：/)).toHaveCount(0);
  await expect(editor(page).locator('header').getByRole('status')).toHaveText('未保存');
  await summary.fill('忙中修改');
  await setStatus(page, { running: true });
  await expect(summary).toBeDisabled();
  const writes = bodies.filter(item => item.method === 'PUT').length;
  await page.waitForTimeout(600);
  expect(bodies.filter(item => item.method === 'PUT').length).toBe(writes);
  await setStatus(page, { running: false }, 'settled');
  await expect.poll(() => bodies.filter(item => item.method === 'PUT').length).toBe(writes + 1);
  const put = bodies.filter(item => item.method === 'PUT').at(-1)!;
  expect(put.body).toMatchObject({ path: 'LANE.md', ifHash: expect.any(String) });
  expect(String(put.body.content)).toContain('忙中修改');
  await expect(summary).toHaveValue('忙中修改');
});

test('unmount flushes a pending copy edit', async ({ page }) => {
  const { bodies } = await fakeHost(page); await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click(); await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const summary = editor(page).getByRole('textbox', { name: '工作流说明' }); await expect(summary).toHaveValue('检查');
  await summary.fill('离开前写'); await editor(page).getByRole('button', { name: '返回列表' }).click();
  await expect.poll(() => bodies.some(item => item.method === 'PUT' && String(item.body.content).includes('离开前写'))).toBe(true);
});

test('leaving the editor writes every file still waiting, each on the version the one before left', async ({ page }) => {
  const { bodies } = await fakeHost(page);
  const written: string[] = [];
  page.on('response', async response => {
    if (response.request().method() === 'PUT') written.push((await response.json() as { hash: string }).hash);
  });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const summary = editor(page).getByRole('textbox', { name: '工作流说明' });
  await expect(summary).toHaveValue('检查');
  await summary.fill('新检查');
  await editor(page).getByRole('navigation', { name: '副本文件' }).getByRole('button', { name: 'steps/build.md' }).click();
  await editor(page).getByRole('textbox', { name: 'steps/build.md 内容' }).fill('改过的说明');
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await expect(editor(page)).toHaveCount(0);
  const puts = () => bodies.filter(item => item.method === 'PUT').map(item => item.body);
  await expect.poll(() => puts().map(body => body.path), { timeout: 20_000 }).toEqual(['LANE.md', 'steps/build.md']);
  expect(puts()[0]!.content).toContain('新检查');
  expect(puts()[1]).toEqual({ path: 'steps/build.md', content: '改过的说明', ifHash: written[0] });
});

test('narrow desktop width is read-only: no edit entries, no openCopy or ensureSession', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 900 });
  const { bodies } = await fakeHost(page);
  await page.goto(url);
  await expect(list(page).getByRole('button', { name: /^develop/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^(新建|编辑|复制一份)$/ })).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls)).toEqual([]);
  expect(bodies.filter(item => item.path.startsWith('/api/lanes/copies'))).toEqual([]);
});


test('the workflow search is as high as the one over the work items and on the same ground', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] } } });
  await page.route('**/api/polyforge/work-items?**', route => route.fulfill({ json: { pairs: [{ profile: 'default', project: 'polyforge' }], items: [] } }));
  await signIn(page);
  const look = async (entry: string, name: string) => {
    await page.getByRole('button', { name: entry, exact: true }).click();
    const field = page.locator('.list-search').filter({ has: page.getByRole('searchbox', { name }) });
    await expect(field).toBeVisible();
    return field.evaluate(node => { const { backgroundColor, borderRadius } = getComputedStyle(node); return { height: node.getBoundingClientRect().height, backgroundColor, borderRadius }; });
  };
  const work = await look('工单入口', '搜索');
  expect(await look('工作流', '搜索工作流')).toEqual(work);
});

test('App composition: the workflow editor renders the real SessionPanel through renderSession and sends a prompt', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { workspaces: { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['lib'] }] }] } } })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '工作流' }).click();
  const laneList = page.getByRole('navigation', { name: '工作流列表' });
  await expect(laneList.getByRole('button', { name: /^demo/ })).toBeVisible();
  await laneList.getByRole('button', { name: /^demo/ }).click();
  await page.getByRole('region', { name: '工作流详情' }).getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('region', { name: '工作流编辑页' });
  await expect(editor).toBeVisible();
  const composer = editor.getByRole('textbox', { name: '消息', exact: true });
  await expect(composer).toBeVisible();
  await expect(editor.getByText('工作流编辑会话', { exact: true }).first()).toBeVisible();
  await composer.fill('请补充 review 步骤');
  await composer.press('Enter');
  await expect(editor.getByText('请补充 review 步骤')).toBeVisible();
});

async function openDemoEditor(page: Page) {
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '工作流' }).click();
  await page.getByRole('navigation', { name: '工作流列表' }).getByRole('button', { name: /^demo/ }).click(wait);
  await page.getByRole('region', { name: '工作流详情' }).getByRole('button', { name: '编辑', exact: true }).click(wait);
  await expect(editor(page).getByRole('textbox', { name: '消息', exact: true })).toBeVisible(wait);
  await expect(editor(page).getByRole('textbox', { name: '工作流名称' })).toBeVisible(wait);
}
async function connectDemo(page: Page) {
  expect((await page.request.post('/__fixture/reset', { data: { workspaces: { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['lib'] }] }] } } })).ok()).toBe(true);
  await signIn(page);
  await openDemoEditor(page);
}

for (const width of [1440, 3440]) test(`the editor in a ${width} window: conversation left, editor right at 4 to 6, 1800 wide at most, each scrolling on its own`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await connectDemo(page);
  await editor(page).getByRole('textbox', { name: '工作流正文 Markdown' }).fill(Array.from({ length: 80 }, (_, row) => `- 第 ${row + 1} 行`).join('\n'));
  await expect(editor(page).getByRole('listitem').filter({ hasText: '第 80 行' })).toBeAttached(wait);
  const at = await columns(page);
  expect(at.session.right).toBeLessThanOrEqual(at.main.left);
  expect(at.session.width / (at.session.width + at.main.width)).toBeCloseTo(.4, 2);
  const margins = [at.session.left - at.page.left, at.page.right - at.main.right] as const;
  const surface = await page.locator('.wf-content-editor').evaluate(el => el.getBoundingClientRect().width);
  if (width === 1440) for (const margin of margins) expect(margin).toBeLessThanOrEqual(24);
  else {
    expect(surface).toBe(1800);
    expect(Math.abs(margins[0] - margins[1])).toBeLessThanOrEqual(2);
  }
  expect(at.pageOverflowX).toBe(0); expect(at.pageOverflowY).toBe(0);
  const main = editor(page).getByRole('article', { name: '工作流内容' });
  await expect.poll(() => main.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; }), wait).toBeGreaterThan(0);
  await expect(editor(page).getByRole('textbox', { name: '消息', exact: true })).toBeInViewport({ ratio: 1 });
  expect(await editor(page).evaluate(el => Boolean(el.querySelector('.split-editor > aside')!
    .compareDocumentPosition(el.querySelector('.split-editor > article')!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
});

test('dragging the divider resizes both columns down to 360 each, and a reload keeps the share', async ({ page }) => {
  await connectDemo(page);
  const divider = editor(page).getByRole('separator', { name: '调整会话宽度', exact: true });
  const drag = async (by: number) => {
    const box = (await divider.boundingBox())!, x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + by, y, { steps: 4 }); await page.mouse.up();
  };
  const before = await columns(page);
  await drag(150);
  await expect.poll(async () => Math.round((await columns(page)).session.width - before.session.width), wait).toBe(150);
  expect(Math.round((await columns(page)).main.width - before.main.width)).toBe(-150);
  await drag(-2000);
  await expect.poll(async () => (await columns(page)).session.width, wait).toBe(360);
  await drag(2000);
  await expect.poll(async () => (await columns(page)).main.width, wait).toBe(360);
  await divider.press('Home');
  await expect.poll(async () => (await columns(page)).session.width, wait).toBe(360);
  await divider.press('ArrowRight');
  await expect.poll(async () => (await columns(page)).session.width, wait).toBe(376);
  const kept = await columns(page);
  const room = kept.session.width + kept.main.width;
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.workflowSessionShare, wait).toBeCloseTo(376 / room, 5);
  await page.reload();
  await openDemoEditor(page);
  await expect.poll(async () => (await columns(page)).session.width, wait).toBe(376);
  await page.setViewportSize({ width: 2000, height: 900 });
  await expect.poll(async () => { const at = await columns(page); return at.session.width / (at.session.width + at.main.width); }, wait).toBeCloseTo(376 / room, 2);
});

test('wide workflow page: the content surface grows with long summary content', async ({ page }) => {
  const summary = `${'很长的摘要说明，用来验证宽窗口下内容区高度随内容增长。'.repeat(60)}摘要末尾`;
  const lane = { name: 'long-summary', source: 'workspace', version: 0, builtin: false, versionLabel: '1',
    hash: `sha256:${'2'.repeat(64)}`, header: { format: 1, lane: 'long-summary', summary, steps: [{ id: 'build', run: 'session', brief: 'steps/build.md' }] } };
  await page.route(url => url.pathname.startsWith('/api/lanes'), route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/lanes') return route.fulfill({ json: { lanes: [lane] } });
    if (path === '/api/lanes/copies') return route.fulfill({ json: { copies: [] } });
    if (path === '/api/lanes/versions') return route.fulfill({ json: { versions: [] } });
    if (path !== '/api/lanes/read') return route.fallback();
    return route.fulfill({ json: { files: { 'LANE.md': '---\nformat: 1\n---\n短正文' }, header: lane.header,
      pin: { source: 'workspace', name: lane.name, version: 0, hash: lane.hash },
      hash: lane.hash, builtin: false, versionLabel: '1' } });
  });
  expect((await page.request.post('/__fixture/reset', { data: { workspaces: { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['lib'] }] }] } } })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '工作流' }).click();
  const main = page.locator('main.work-workspace.wf-page');
  await expect(page.getByRole('region', { name: '工作流详情' }).locator('.wf-summary')).toContainText('摘要末尾');
  const wide = await main.evaluate(el => {
    const box = el.querySelector('.wf-content') as HTMLElement;
    return { mainClientHeight: el.clientHeight, mainScrollHeight: el.scrollHeight, boxClientHeight: box.clientHeight, boxScrollHeight: box.scrollHeight, surface: getComputedStyle(box).backgroundColor, canvas: getComputedStyle(el).backgroundColor };
  });
  expect(wide.mainScrollHeight).toBeGreaterThan(wide.mainClientHeight);
  expect(wide.boxScrollHeight).toBeLessThanOrEqual(wide.boxClientHeight + 1);
  expect(wide.boxClientHeight).toBeGreaterThanOrEqual(wide.mainScrollHeight - 1);
  expect(wide.surface).not.toBe(wide.canvas);
});

const versionHash = (char: string) => `sha256:${char.repeat(64)}`;
const versionDate = (label: string) => `2026-12-${label.endsWith('.1') ? '19' : '20'}T01:00:00Z`;
const oldVersionContent = (label: string, hash: string) => ({
  label, hash, savedAt: versionDate(label),
  header: { format: 1, lane: 'team-review', summary: '旧检查', steps: [{ id: 'build', run: 'session', brief: 'steps/build.md' }] },
  files: { 'LANE.md': '---\nformat: 1\n---\n旧正文', 'steps/build.md': '旧说明 build' },
});

test('未保存 list: continue editing, pending resave, discard conflict and discard', async ({ page }) => {
  const copy = { id: 'wf_1111111111111111', kind: 'edit', baseHash: versionHash('0'), lastSavedName: 'team-review',
    createdAt: '2026-12-20T00:00:00Z', name: 'team-review', summary: '检查', hash: versionHash('1') };
  const fresh = { id: 'wf_2222222222222222', kind: 'new', baseHash: versionHash('2'), createdAt: '2026-12-20T01:00:00Z',
    name: 'notes', summary: '新笔记', hash: versionHash('3'),
    files: { 'LANE.md': '---\nformat: 1\nlane: notes\nsummary: 新笔记\nsteps:\n  - id: work\n    run: session\n---\n正文\n' } };
  const broken = { id: 'wf_3333333333333333', kind: 'edit', baseHash: versionHash('4'), lastSavedName: 'broken',
    createdAt: '2026-12-20T02:00:00Z', errors: ['LANE.md: missing header'] };
  const same = { id: 'wf_4444444444444444', kind: 'edit', baseHash: versionHash('5'), lastSavedName: 'develop',
    createdAt: '2026-12-20T03:00:00Z', name: 'develop', summary: '开发', hash: versionHash('5') };
  const { bodies } = await fakeHost(page, { pendingLane: true, copies: [copy, fresh, broken, same], discardConflictOnce: true });
  await page.goto(url);
  const drafts = list(page).getByRole('region', { name: '未保存', exact: true });
  await expect(drafts.locator(`[data-copy="${copy.id}"]`)).toContainText('待完成保存');
  await expect(drafts.locator(`[data-copy="${fresh.id}"]`)).toContainText('新建');
  await expect(drafts.locator(`[data-copy="${broken.id}"]`)).toContainText('不可读');
  await expect(drafts.locator(`[data-copy="${same.id}"]`)).toHaveCount(0);
  await expect(drafts.locator(`[data-copy="${broken.id}"]`)).toContainText('LANE.md: missing header');
  await expect(list(page).getByRole('button', { name: /^team-review/ })).toContainText('待完成保存');
  await drafts.locator(`[data-copy="${fresh.id}"]`).getByRole('button', { name: '继续编辑' }).click();
  const editor = page.getByRole('region', { name: '工作流编辑页' });
  await expect(editor).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls)).toEqual([
    { id: fresh.id }]);
  await editor.getByRole('button', { name: '返回列表' }).click();
  await expect(drafts.locator(`[data-copy="${copy.id}"]`).getByRole('button', { name: '重新保存' })).toBeVisible();
  await drafts.locator(`[data-copy="${copy.id}"]`).getByRole('button', { name: '重新保存' }).click();
  await expect.poll(() => bodies.filter(item => item.path === `/api/lanes/copies/${copy.id}/save`).length).toBe(1);
  await expect(drafts.locator(`[data-copy="${copy.id}"]`)).toHaveCount(0);
  await drafts.locator(`[data-copy="${fresh.id}"]`).getByRole('button', { name: '删除草稿' }).click();
  let dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('草稿副本会删除，编辑会话会归档。');
  await dialog.getByRole('button', { name: '删除草稿' }).click();
  await expect(dialog.getByRole('alert')).toContainText('待完成保存');
  await dialog.getByRole('button', { name: '重新保存' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => bodies.filter(item => item.path === `/api/lanes/copies/${fresh.id}/save`).length).toBe(1);
  await expect(drafts.locator(`[data-copy="${fresh.id}"]`)).toHaveCount(0);
  await drafts.locator(`[data-copy="${broken.id}"]`).getByRole('button', { name: '放弃修改' }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('放弃后将恢复为已保存的内容');
  await dialog.getByRole('button', { name: '放弃修改' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(drafts).toHaveCount(0);
  await expect.poll(() => bodies.filter(item => item.method === 'DELETE').map(item => item.path))
    .toEqual([`/api/lanes/copies/${fresh.id}`, `/api/lanes/copies/${broken.id}`]);
});

test('discard dialog shares busy state and error between discard and resave', async ({ page }) => {
  const fresh = { id: 'wf_2222222222222222', kind: 'new', baseHash: versionHash('2'), createdAt: '2026-12-20T01:00:00Z',
    name: 'notes', summary: '新笔记', hash: versionHash('3'),
    files: { 'LANE.md': '---\nformat: 1\nlane: notes\nsummary: 新笔记\nsteps:\n  - id: work\n    run: session\n---\n正文\n' } };
  await fakeHost(page, { copies: [fresh], discardConflictOnce: true });
  const gate = Promise.withResolvers<void>();
  let saveCalls = 0;
  await page.route(`**/api/lanes/copies/${fresh.id}/save`, async route => {
    saveCalls += 1;
    await gate.promise;
    await route.fulfill({ status: 500, json: { error: '磁盘空间不足' } });
  });
  await page.goto(url);
  const drafts = list(page).getByRole('region', { name: '未保存', exact: true });
  await drafts.locator(`[data-copy="${fresh.id}"]`).getByRole('button', { name: '删除草稿' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '删除草稿', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveCount(1);
  await expect(dialog.getByRole('alert')).toContainText('待完成保存');

  await dialog.getByRole('button', { name: '重新保存', exact: true }).click();
  await expect.poll(() => saveCalls).toBe(1);
  await expect(dialog.getByRole('button', { name: '删除草稿', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '重新保存', exact: true })).toBeDisabled();

  gate.resolve();
  await expect(dialog.getByRole('alert')).toHaveCount(1);
  await expect(dialog.getByRole('alert')).toContainText('重新保存失败');
  await expect(dialog.getByRole('alert')).toContainText('磁盘空间不足');
  await expect(dialog.getByRole('button', { name: '删除草稿', exact: true })).toBeEnabled();
});

test('discarding a first-time official builtin edit warns about copy removal and session archival', async ({ page }) => {
  const firstBuiltin = { id: 'wf_4444444444444444', kind: 'edit', baseHash: versionHash('7'), lastSavedName: 'develop', builtin: true,
    dropsOnDiscard: true, createdAt: '2026-12-20T04:00:00Z', name: 'develop', summary: '开发修改中', hash: versionHash('8'),
    files: { 'LANE.md': '---\nformat: 1\nlane: develop\nsummary: 开发修改中\nsteps:\n  - id: build\n    run: session\n---\n正文\n' } };
  await fakeHost(page, { copies: [firstBuiltin] });
  await page.goto(url);
  const drafts = list(page).getByRole('region', { name: '未保存', exact: true });
  await drafts.locator(`[data-copy="${firstBuiltin.id}"]`).getByRole('button', { name: '放弃修改' }).click();
  let dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('编辑副本会删除，编辑会话会归档，官方版本不受影响。');
  await dialog.getByRole('button', { name: '取消' }).click();
  await drafts.locator(`[data-copy="${firstBuiltin.id}"]`).getByRole('button', { name: '继续编辑' }).click();
  await editor(page).getByRole('button', { name: '放弃修改' }).click();
  dialog = page.getByRole('dialog', { name: '放弃修改？' });
  await expect(dialog).toContainText('编辑副本会删除，编辑会话会归档，官方版本不受影响。');
  await dialog.getByRole('button', { name: '放弃修改' }).click();
  await expect(editor(page)).toHaveCount(0);
});

test('a saved lane waiting to finish saving shows 待完成保存 and resaves from its list row', async ({ page }) => {
  const { bodies } = await fakeHost(page, { pendingLane: true });
  await page.goto(url);
  const row = list(page).locator('.wf-item-row').filter({ hasText: 'team-review' });
  await expect(row).toContainText('待完成保存');
  await expect(row.locator('.pf-tag')).toHaveText(['待完成保存']);
  await expect(row.locator('.wf-item-meta')).not.toContainText('待完成保存');
  await row.getByRole('button', { name: /^team-review/ }).click();
  await expect(detail(page).locator('.agents-detail-head .pf-tag')).toHaveText(['待完成保存']);
  await row.getByRole('button', { name: '重新保存' }).click();
  await expect.poll(() => bodies.filter(item => item.path === '/api/lanes/copies/wf_1111111111111111/save').length).toBe(1);
  await expect(row).not.toContainText('待完成保存');
  await expect(row.getByRole('button', { name: /^team-review/ })).toContainText('20261220.2');
});

test('a customized built-in waiting to finish saving stays in 已安装 and does not show 已修改', async ({ page }) => {
  await fakeHost(page, { customizedDevelop: { pending: true } });
  await page.goto(url);
  const devRow = group(page, '已安装').getByRole('button', { name: /^develop/ });
  await expect(devRow.locator('.pf-tag')).toHaveText(['内置', '待完成保存']);
  await expect(devRow.locator('.wf-item-meta')).not.toContainText('待完成保存');
  await expect(detail(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置', '待完成保存']);
});

test('history refreshes when resave changes the lane entry', async ({ page }) => {
  const host = await fakeHost(page, { pendingLane: true, versions: { 'team-review': [] } }); await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  const reads = () => host.requests.filter(item => item.path === '/api/lanes/versions').length; await expect.poll(reads).toBeGreaterThan(0); const before = reads();
  await list(page).locator('.wf-item-row').filter({ hasText: 'team-review' }).getByRole('button', { name: '重新保存' }).click();
  await expect.poll(reads).toBeGreaterThan(before);
});

test('历史版本: lists every version even for a repeated hash, view content, compare with current and start editing', async ({ page }) => {
  const hashA = versionHash('a'), hashB = versionHash('b');
  const versions = [
    { label: '20261219.1', hash: hashA, savedAt: versionDate('20261219.1') },
    { label: '20261219.2', hash: hashB, savedAt: versionDate('20261219.2') },
    { label: '20261220.1', hash: hashA, savedAt: versionDate('20261220.1') },
  ];
  const { bodies } = await fakeHost(page, { versions: { 'team-review': versions },
    versionContent: { 'team-review@20261220.1': oldVersionContent('20261220.1', hashA) } });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  const history = detail(page).getByRole('region', { name: '历史版本' });
  await expect(history.locator('[data-version="20261219.1"]')).toContainText('20261219.1');
  await expect(history.locator('[data-version="20261220.1"]')).toContainText('20261220.1');
  await expect(history.locator('[data-version="20261219.2"]')).toContainText('20261219.2');
  await history.locator('[data-version="20261220.1"]').getByRole('button', { name: '查看内容' }).click();
  const content = history.getByRole('region', { name: '版本内容' });
  await expect(content).toContainText('旧检查');
  await expect(content).toContainText('旧正文');
  await expect(content).toContainText('旧说明 build');
  await history.locator('[data-version="20261220.1"]').getByRole('button', { name: '与当前对比' }).click();
  await expect(history.getByRole('region', { name: '与当前对比' })).toHaveCount(0);
  const diffDialog = page.getByRole('dialog');
  await expect(diffDialog).toContainText('20261220.1 与当前对比');
  await expect(diffCells(diffDialog, 'remove')).toContainText(['−旧检查', '−旧正文', '−旧说明 build']);
  await expect(diffCells(diffDialog, 'add')).toContainText(['＋检查', '＋正文内容', '＋说明 steps/build.md']);
  await expectTwoColumnDiff(page, diffDialog);
  await diffDialog.getByRole('button', { name: '关闭' }).last().click();
  await expect(diffDialog).toHaveCount(0);
  await history.locator('[data-version="20261220.1"]').getByRole('button', { name: '以此版本开始编辑' }).click();
  const editor = page.getByRole('region', { name: '工作流编辑页' });
  await expect(editor).toBeVisible();
  expect(bodies.filter(item => item.path === '/api/lanes/versions/start').map(item => item.body)).toEqual([
    { name: 'team-review', version: '20261220.1' }]);
  const startEnsureCalls = await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls);
  expect(startEnsureCalls.length).toBeGreaterThan(0);
  expect(startEnsureCalls.every(call => JSON.stringify(call) === JSON.stringify(
    { id: 'wf_1111111111111111' }))).toBe(true);
});

test('starting from an older version asks first when the copy has unsaved changes, and reports a refused start', async ({ page }) => {
  const hashA = versionHash('a');
  const versions = [{ label: '20261219.1', hash: hashA, savedAt: versionDate('20261219.1') }];
  const unsaved = { id: 'wf_1111111111111111', kind: 'edit', baseHash: versionHash('0'), lastSavedName: 'team-review',
    createdAt: '2026-12-20T00:00:00Z', name: 'team-review', summary: '检查', hash: versionHash('1') };
  const { bodies } = await fakeHost(page, { copies: [unsaved], versions: { 'team-review': versions },
    versionContent: { 'team-review@20261219.1': oldVersionContent('20261219.1', hashA) }, startConflictOnce: true });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  const history = detail(page).getByRole('region', { name: '历史版本' });
  const start = history.locator('[data-version="20261219.1"]').getByRole('button', { name: '以此版本开始编辑' });
  await start.click();
  let dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('会覆盖副本里尚未保存的改动');
  expect(bodies.filter(item => item.path === '/api/lanes/versions/start')).toEqual([]);
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  expect(bodies.filter(item => item.path === '/api/lanes/versions/start')).toEqual([]);
  await start.click();
  dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '覆盖并开始编辑' }).click();
  await expect(history.getByRole('alert')).toContainText('无法以此版本开始编辑');
  await expect(history.getByRole('alert')).toContainText('正在回复中');
  await start.click();
  dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '覆盖并开始编辑' }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  expect(bodies.filter(item => item.path === '/api/lanes/versions/start')).toHaveLength(2);
});

test('历史版本: empty list, list failure with retry, and damaged version content with retry', async ({ page }) => {
  const hashA = versionHash('a');
  const versions = [{ label: '20261219.1', hash: hashA, savedAt: versionDate('20261219.1') }];
  const host = await fakeHost(page, { bareLane: true, versions: { 'team-review': versions },
    versionContent: { 'team-review@20261219.1': oldVersionContent('20261219.1', hashA) } });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^develop/ }).click();
  await expect(detail(page).getByRole('region', { name: '步骤表' })).toBeVisible();
  await expect(detail(page).getByRole('region', { name: '历史版本' }).locator('[data-version="official"]')).toContainText('当前版本');
  await list(page).getByRole('button', { name: /^bare/ }).click();
  await expect(detail(page).getByRole('region', { name: '历史版本' })).toContainText('暂无历史版本');
  expect(host.requests.filter(item => item.path === '/api/lanes/versions')).toHaveLength(2);
  host.control.versionsError = true;
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  const history = detail(page).getByRole('region', { name: '历史版本' });
  await expect(history.getByRole('alert')).toContainText('历史版本读取失败');
  host.control.versionsError = false;
  await history.getByRole('button', { name: '重试' }).click();
  await expect(history.locator('[data-version="20261219.1"]')).toBeVisible();
  host.control.versionContentError = true;
  await history.locator('[data-version="20261219.1"]').getByRole('button', { name: '查看内容' }).click();
  await expect(history.getByRole('alert')).toContainText('读取失败');
  await expect(history.getByRole('alert')).toContainText('version content is damaged');
  host.control.versionContentError = false;
  await history.getByRole('button', { name: '重试' }).click();
  await expect(history.getByRole('region', { name: '版本内容' })).toContainText('旧正文');
});

test('分析 version keys show version numbers from the history, and an unknown hash keeps its short hash', async ({ page }) => {
  const hashA = versionHash('a'), hashB = versionHash('b');
  const keyA = `workspace:${'a'.repeat(12)}`, keyB = `workspace:${'b'.repeat(12)}`, unknown = `workspace:${'f'.repeat(12)}`;
  const versions = [
    { label: '20261219.1', hash: hashA, savedAt: versionDate('20261219.1') },
    { label: '20261220.1', hash: hashB, savedAt: versionDate('20261220.1') },
  ];
  const data = analysisOf({ version: keyB, stats: { tickets: 6, versions: [keyA, keyB, unknown], overall: block(6, 0.5),
    by_version: { [keyA]: block(2, 0), [keyB]: block(3, 0.5), [unknown]: block(1, null) } } });
  await fakeHost(page, { versions: { 'team-review': versions }, analyses: { starts: [], existing: [data] } });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'team-review');
  await expect(dialog.locator('[data-analysis]')).toContainText('版本 20261220.1');
  await expect(dialog.getByRole('combobox', { name: '版本' }).locator('option')).toHaveText(
    ['全部版本', '20261219.1', '20261220.1', 'sha256:ffffffffffff']);
  const table = dialog.getByRole('region', { name: '版本对比' });
  await expect(table.locator('tr').filter({ hasText: '20261219.1' })).toContainText('2');
  await expect(table.locator('tr').filter({ hasText: '20261220.1' })).toContainText('3');
  await expect(table.locator('tr').filter({ hasText: 'sha256:ffffffffffff' })).toContainText('1');
});

test('按建议改进 prefills the workflow session input, opens its editor and sends nothing', async ({ page }) => {
  const { bodies } = await fakeHost(page, { analyses: { starts: [], existing: [analysisOf()] } });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  await analysisDialog(page, 'team-review').getByRole('button', { name: '改进（2 条）' }).click();
  const editor = page.getByRole('region', { name: '工作流编辑页' });
  await expect(editor).toBeVisible();
  expect(bodies.filter(item => item.path === '/api/lanes/copies').map(item => item.body)).toEqual([
    { kind: 'edit', name: 'team-review', source: 'team-review' }]);
  const improveEnsureCalls = await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls);
  expect(improveEnsureCalls.length).toBeGreaterThan(0);
  expect(improveEnsureCalls.every(call => JSON.stringify(call) === JSON.stringify(
    { id: 'wf_1111111111111111' }))).toBe(true);
  const input = editor.getByLabel('消息');
  await expect(input).toHaveValue(/请基于当前编辑副本处理下面 2 条改进意见/);
  await expect(input).toHaveValue(/review 反复退回 build/);
  expect(await input.inputValue()).not.toContain('草稿');
  const updates = await page.evaluate(() => (window as unknown as { __wfComposerUpdates: { sessionId: string; draft: string }[] }).__wfComposerUpdates);
  expect(updates).toHaveLength(1);
  expect(updates[0]!.sessionId).toBe('wf-session-1');
  expect(bodies.filter(item => item.path.startsWith('/api/sessions') || item.path.startsWith('/api/agent'))).toEqual([]);
});

test('按建议改进 on a built-in workflow edits it directly without creating a -copy', async ({ page }) => {
  const { bodies } = await fakeHost(page, { analyses: { starts: [], existing: [analysisOf({ lane: 'develop', version: null,
    stats: { tickets: 5, versions: ['develop'], overall: block(5, 0.4), by_version: { develop: block(5, 0.4) } } })] } });
  await page.goto(url);
  await group(page).getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  await analysisDialog(page, 'develop').getByRole('button', { name: '改进（2 条）' }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  expect(bodies.filter(item => item.path === '/api/lanes/copies').map(item => item.body)).toEqual([
    { kind: 'edit', name: 'develop', source: 'develop' }]);
});

test('built-in workflow edit uses the save dropdown without diff dialog, supports overwrite, version switch, and official update', async ({ page }) => {
  const { bodies } = await fakeHost(page);
  await page.goto(url);
  await group(page).getByRole('button', { name: /^develop/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor(page).getByRole('textbox', { name: '工作流名称' })).toBeDisabled();
  await expect(editor(page)).toContainText('内置工作流不能改名；如需更名请点击「复制一份」。');
  await editor(page).getByRole('textbox', { name: '工作流说明' }).fill('改过的开发流程');
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  const menu = page.getByRole('menu', { name: '保存方式', exact: true });
  await expect(menu.getByRole('menuitem')).toHaveText(['新版本自定义 20261231.1']);
  await expect(menu).toContainText('保留官方原版，不能覆盖');
  await menu.getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0);
  await expect(group(page, '已安装').getByRole('button', { name: /^develop/ }).locator('.pf-tag')).toHaveText(['内置', '已修改']);
  await expect(detailPane(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置', '已修改', '自定义 20261231.1']);
  await expect(detailPane(page).getByRole('button', { name: '删除' })).toHaveCount(0);

  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  await editor(page).getByRole('textbox', { name: '工作流说明' }).fill('再次覆盖开发流程');
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(menu.getByRole('menuitem')).toHaveText(['覆盖自定义 20261231.1', '新版本自定义 20261231.2']);
  await menu.getByRole('menuitem', { name: /^覆盖/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0);
  expect(bodies.filter(item => item.path.endsWith('/save')).at(-1)?.body).toEqual({ overwrite: true, ifHash: expect.any(String) });
  await expect(detailPane(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置', '已修改', '自定义 20261231.1']);

  const history = detailPane(page).getByRole('region', { name: '历史版本' });
  await history.locator('[data-version="official"]').getByRole('button', { name: '用这个版本' }).click();
  await expect(detailPane(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置']);
  await history.locator('[data-version="20261231.1"]').getByRole('button', { name: '用这个版本' }).click();
  await expect(detailPane(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置', '已修改', '自定义 20261231.1']);
});

test('built-in workflow official update shows diff, keeps mine, or switches to official', async ({ page }) => {
  await fakeHost(page, { customizedDevelop: { news: true } });
  await page.goto(url);
  await expect(group(page, '已安装').getByRole('button', { name: /^develop/ }).locator('.pf-tag')).toHaveText(['内置', '已修改', '有更新']);
  await group(page, '已安装').getByRole('button', { name: /^develop/ }).click();
  await expect(detailPane(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置', '已修改', '有更新', '自定义 20261231.1']);
  const notice = detailPane(page).getByRole('region', { name: '官方有更新' });
  await expect(notice).toContainText('官方有更新，你改的没有动。');
  await notice.getByRole('button', { name: '查看改动' }).click();
  const dialog = page.getByRole('dialog', { name: '「develop」官方有更新' });
  await expect(diffCells(dialog, 'remove')).toContainText(['−旧官方流程']);
  await expect(diffCells(dialog, 'add')).toContainText(['＋开发流程']);
  await expectTwoColumnDiff(page, dialog);
  await dialog.getByRole('button', { name: '和我的对照' }).click();
  await expect(diffCells(dialog, 'remove')).toContainText(['−开发流程']);
  await expect(diffCells(dialog, 'add')).toContainText(['＋自定义开发流程']);
  await expectTwoColumnDiff(page, dialog);
  await dialog.getByRole('button', { name: '继续用我的' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  await expect(group(page, '已安装').getByRole('button', { name: /^develop/ }).locator('.pf-tag')).toHaveText(['内置', '已修改']);
});

test('a version switched elsewhere while editing is detected on save, and 重新编辑 confirms before resetting', async ({ page }) => {
  const hashA = versionHash('a');
  const host = await fakeHost(page, {
    versions: { 'team-review': [{ label: '20261219.1', hash: hashA, savedAt: versionDate('20261219.1') }] },
    versionContent: { 'team-review@20261219.1': oldVersionContent('20261219.1', hashA) },
  });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const written = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().includes('/api/lanes/copies/'));
  await editor(page).getByRole('textbox', { name: '工作流说明' }).fill('改过的检查');
  await written;
  host.useElsewhere('team-review', '20261219.1');
  const movedNotice = editor(page).getByRole('region', { name: '当前使用的版本已更新' });
  await expect(movedNotice).toHaveCount(0);
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(movedNotice).toContainText('开始编辑后，当前使用的版本已更新。');
  await expect(editor(page).getByRole('button', { name: '保存', exact: true })).toBeDisabled();

  await movedNotice.getByRole('button', { name: '重新编辑' }).click();
  const ask = page.getByRole('dialog');
  await expect(ask).toContainText('未保存的修改会删除，从当前使用的版本开始');
  await ask.getByRole('button', { name: '取消' }).click();
  await expect(ask).toHaveCount(0);
  await expect(editor(page).getByRole('textbox', { name: '工作流说明' })).toHaveValue('改过的检查');

  await movedNotice.getByRole('button', { name: '重新编辑' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '重新编辑' }).click();
  await expect(movedNotice).toHaveCount(0);
  await expect(editor(page).getByRole('textbox', { name: '工作流说明' })).toHaveValue('旧检查');
});

test('a version switched elsewhere supports 保存为新版本 and lane-conflict during save refreshes copy', async ({ page }) => {
  const hashA = versionHash('a');
  const host = await fakeHost(page, {
    versions: { 'team-review': [{ label: '20261219.1', hash: hashA, savedAt: versionDate('20261219.1') }] },
    versionContent: { 'team-review@20261219.1': oldVersionContent('20261219.1', hashA) },
  });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const written = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().includes('/api/lanes/copies/'));
  await editor(page).getByRole('textbox', { name: '工作流说明' }).fill('改过的检查');
  await written;

  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  const menu = page.getByRole('menu', { name: '保存方式', exact: true });
  const overwriteItem = menu.getByRole('menuitem', { name: /^覆盖/ });
  await expect(overwriteItem).toBeVisible();
  host.useElsewhere('team-review', '20261219.1');
  await overwriteItem.click();
  const movedNotice = editor(page).getByRole('region', { name: '当前使用的版本已更新' });
  await expect(movedNotice).toContainText('开始编辑后，当前使用的版本已更新。');
  expect(host.bodies.filter(item => item.path.endsWith('/save')).map(item => item.body)).toEqual([
    { overwrite: true, ifHash: expect.any(String) },
  ]);

  await movedNotice.getByRole('button', { name: '保存为新版本' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0);
  await expect(detailPane(page)).toContainText('改过的检查');
  expect(host.bodies.filter(item => item.path.endsWith('/save')).at(-1)?.body).toEqual({ ifHash: expect.any(String) });
});

test('concurrent save rejects when another window edited the same copy after the save menu opened', async ({ page }) => {
  const host = await fakeHost(page);
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const summary = editor(page).getByRole('textbox', { name: '工作流说明' });
  const written = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().includes('/api/lanes/copies/'));
  await summary.fill('甲窗口的修改');
  await written;

  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  const menu = page.getByRole('menu', { name: '保存方式', exact: true });
  const overwriteItem = menu.getByRole('menuitem', { name: /^覆盖/ });
  await expect(overwriteItem).toBeVisible();

  const copyId = [...host.copies.keys()][0]!;
  host.editElsewhere(copyId, 'LANE.md', '---\nformat: 1\nlane: "team-review"\nsummary: "乙窗口的修改"\n---\n正文内容');
  await overwriteItem.click();

  await expect(editor(page).getByText(/冲突：/)).toBeVisible();
  await expect(editor(page).getByRole('button', { name: '载入最新' })).toBeVisible();
  await expect(editor(page).getByRole('button', { name: '覆盖', exact: true })).toHaveCount(0);
  expect(host.lanes.get('team-review')?.header.summary).toBe('检查');
  expect(host.bodies.filter(item => item.path.endsWith('/save')).at(-1)?.body).toEqual({ overwrite: true, ifHash: expect.any(String) });

  await editor(page).getByRole('button', { name: '载入最新' }).click();
  await expect(editor(page).getByText(/冲突：/)).toHaveCount(0);
  await expect(summary).toHaveValue('乙窗口的修改');
});

test('when another window both edits the copy and switches the version, copy hash conflict takes precedence over moved', async ({ page }) => {
  const hashA = versionHash('a');
  const host = await fakeHost(page, {
    versions: { 'team-review': [{ label: '20261219.1', hash: hashA, savedAt: versionDate('20261219.1') }] },
    versionContent: { 'team-review@20261219.1': oldVersionContent('20261219.1', hashA) },
  });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const summary = editor(page).getByRole('textbox', { name: '工作流说明' });
  const written = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().includes('/api/lanes/copies/'));
  await summary.fill('甲窗口的修改');
  await written;

  const copyId = [...host.copies.keys()][0]!;
  host.editElsewhere(copyId, 'LANE.md', '---\nformat: 1\nlane: "team-review"\nsummary: "乙窗口的修改"\n---\n正文内容');
  host.useElsewhere('team-review', '20261219.1');
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();

  await expect(editor(page).locator('.wf-copy-conflict')).toBeVisible();
  await expect(editor(page).getByRole('region', { name: '当前使用的版本已更新' })).toHaveCount(0);
  await expect(summary).toHaveValue('甲窗口的修改');

  await editor(page).getByRole('button', { name: '载入最新' }).click();
  await expect(editor(page).locator('.wf-copy-conflict')).toHaveCount(0);
  await expect(summary).toHaveValue('乙窗口的修改');
  await expect(editor(page).getByRole('region', { name: '当前使用的版本已更新' })).toBeVisible();
});

test('conflict resolution locks both conflict buttons while reloadLatest is in flight', async ({ page }) => {
  await fakeHost(page, { writeConflictTimes: 1 });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const summary = editor(page).getByRole('textbox', { name: '工作流说明' });
  await summary.fill('等待载入');
  await expect(editor(page).locator('.wf-copy-conflict')).toBeVisible();

  let releaseRead!: () => void;
  let readCalls = 0;
  await page.route(/\/api\/lanes\/copies\/wf_/, async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    readCalls++;
    await new Promise<void>(resolve => { releaseRead = resolve; });
    await route.fallback();
  });
  const reloadBtn = editor(page).getByRole('button', { name: '载入最新' });
  const overwriteBtn = editor(page).getByRole('button', { name: '覆盖', exact: true });
  await reloadBtn.click();
  await expect(reloadBtn).toBeDisabled();
  await expect(overwriteBtn).toBeDisabled();
  expect(readCalls).toBe(1);
  releaseRead();
  await expect(editor(page).locator('.wf-copy-conflict')).toHaveCount(0);
  await expect(summary).toHaveValue('检查');
});

test('conflict reload and overwrite keep local state and errors visible when offline, then succeed on retry', async ({ page }) => {
  await fakeHost(page, { writeConflictTimes: 2 });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const summary = editor(page).getByRole('textbox', { name: '工作流说明' });
  await expect(summary).toHaveValue('检查');

  await summary.fill('断网载入最新');
  await expect(editor(page).getByText(/冲突：/)).toBeVisible();
  const failRead = await outage(page, ({ pathname }) => /^\/api\/lanes\/copies\/wf_/.test(pathname));
  await failRead.during(() => editor(page).getByRole('button', { name: '载入最新' }).click());
  await expect(editor(page).locator('.wf-copy-conflict')).toBeVisible();
  await expect(editor(page).locator('p.wf-error[role="alert"]')).toBeVisible();
  await expect(summary).toHaveValue('断网载入最新');
  failRead.restore();
  await editor(page).getByRole('button', { name: '载入最新' }).click();
  await expect(editor(page).locator('.wf-copy-conflict')).toHaveCount(0);
  await expect(summary).toHaveValue('检查');

  await summary.fill('断网覆盖');
  await expect(editor(page).getByText(/冲突：/)).toBeVisible();
  const failWrite = await outage(page, ({ pathname }) => /^\/api\/lanes\/copies\/wf_/.test(pathname));
  await failWrite.during(() => editor(page).getByRole('button', { name: '覆盖', exact: true }).click());
  await expect(editor(page).locator('.wf-copy-conflict')).toBeVisible();
  await expect(editor(page).locator('p.wf-error[role="alert"]')).toBeVisible();
  await expect(summary).toHaveValue('断网覆盖');
  failWrite.restore();
  await editor(page).getByRole('button', { name: '覆盖', exact: true }).click();
  await expect(editor(page).locator('.wf-copy-conflict')).toHaveCount(0);
  await expect(summary).toHaveValue('断网覆盖');
});

test('saving with no changes leaves the editor directly without menu or diff dialog', async ({ page }) => {
  const { bodies } = await fakeHost(page);
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor(page)).toHaveCount(0);
  await expect(page.getByRole('menu', { name: '保存方式', exact: true })).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(bodies.filter(item => item.path.endsWith('/save'))).toEqual([]);
});

test('editing only trial.yaml on a local workflow skips the save dropdown', async ({ page }) => {
  await fakeHost(page, { teamTrial: 'normal: [build]\n' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  await editor(page).getByRole('button', { name: 'trial.yaml', exact: true }).click();
  await editor(page).getByRole('textbox', { name: 'trial.yaml 内容' }).fill('normal: [build, review]\n');
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('menu', { name: '保存方式', exact: true })).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0);
});

test('editing only trial.yaml on a published local workflow skips the save dropdown', async ({ page }) => {
  await fakeHost(page, { teamPublished: true, teamTrial: 'normal: [build]\n' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  await editor(page).getByRole('button', { name: 'trial.yaml', exact: true }).click();
  await editor(page).getByRole('textbox', { name: 'trial.yaml 内容' }).fill('normal: [build, review]\n');
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('menu', { name: '保存方式', exact: true })).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0);
});

test('a custom workflow that cannot overwrite still opens the save dropdown with 新版本 only', async ({ page }) => {
  await fakeHost(page, { teamPublished: true });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  await editor(page).getByRole('textbox', { name: '工作流说明' }).fill('公开发布后修改');
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  const menu = page.getByRole('menu', { name: '保存方式', exact: true });
  await expect(menu.getByRole('menuitem')).toHaveText(['新版本v4']);
  await expect(menu).not.toContainText('保留官方原版');
  await menu.getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0);
});

for (const from of ['notice', 'dialog'] as const) {
  test(`built-in workflow official update 改用官方 works from ${from}`, async ({ page }) => {
    await fakeHost(page, { customizedDevelop: { news: true } });
    await page.goto(url);
    await group(page, '已安装').getByRole('button', { name: /^develop/ }).click();
    const notice = detailPane(page).getByRole('region', { name: '官方有更新' });
    if (from === 'notice') {
      await notice.getByRole('button', { name: '改用官方' }).click();
    } else {
      await notice.getByRole('button', { name: '查看改动' }).click();
      await page.getByRole('dialog', { name: '「develop」官方有更新' }).getByRole('button', { name: '改用官方' }).click();
    }
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(notice).toHaveCount(0);
    await expect(detailPane(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置']);
    await expect(page.locator('.desktop-toast')).toContainText('现在用的是官方。你改的都在「历史版本」里。');
  });
}

test('built-in workflow history compares with official in a two-column dialog', async ({ page }) => {
  await fakeHost(page, { customizedDevelop: {} });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^develop/ }).click();
  const history = detailPane(page).getByRole('region', { name: '历史版本' });
  await history.locator('[data-version="20261231.1"]').getByRole('button', { name: '和官方对照' }).click();
  await expect(history.getByRole('region', { name: '和官方对照' })).toHaveCount(0);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('自定义 20261231.1 和官方对照');
  await expect(diffCells(dialog, 'remove')).toContainText(['−开发流程']);
  await expect(diffCells(dialog, 'add')).toContainText(['＋自定义开发流程']);
  await expectTwoColumnDiff(page, dialog);
  if (process.env.WF_SCREENSHOT_DIR) {
    await page.screenshot({ path: join(process.env.WF_SCREENSHOT_DIR, 'workflow-diff-desktop-1440.png') });
  }
  await dialog.getByRole('button', { name: '关闭' }).last().click();
  await expect(dialog).toHaveCount(0);
});

test('workflow list refreshes silently on library/workflow events, shows editing tags, and preserves search, selection and scroll', async ({ page }) => {
  const host = await fakeHost(page, { bareLane: true, weeklyLane: true });
  host.lanes.set('team-alpha', {
    name: 'team-alpha',
    builtin: false,
    versionLabel: '1',
    hash: versionHash('d'),
    header: { format: 1, lane: 'team-alpha', summary: '排在前面的检查', steps: [{ id: 'work', run: 'session' }] },
    files: { 'LANE.md': '---\nformat: 1\nlane: team-alpha\nsummary: 排在前面的检查\n---\n正文\n' },
  });
  for (let i = 1; i <= 14; i++) {
    const name = `extra-flow-${String(i).padStart(2, '0')}`;
    host.lanes.set(name, {
      name,
      builtin: false,
      versionLabel: '1',
      hash: versionHash(i.toString(16)),
      header: { format: 1, lane: name, summary: `扩展流程 ${i}`, steps: [{ id: 'work', run: 'session' }] },
      files: { 'LANE.md': `---\nformat: 1\nlane: ${name}\nsummary: 扩展流程 ${i}\n---\n正文 ${i}\n` },
    });
  }
  await page.goto(url);
  await expect(list(page).getByRole('region', { name: '未保存', exact: true })).toHaveCount(0);
  const teamRow = list(page).locator('.wf-item-row').filter({ hasText: 'team-review' });
  await teamRow.getByRole('button', { name: /^team-review/ }).click();
  await expect(detail(page).getByRole('heading', { name: 'team-review' })).toBeVisible();

  const search = page.getByRole('searchbox', { name: '搜索工作流' });
  await search.fill('team');
  await expect(list(page).locator('.wf-item')).toHaveCount(2);
  await expect(list(page).locator('.wf-item').first()).toContainText('team-alpha');
  await page.locator('.wf-page').evaluate(el => {
    el.style.maxHeight = '420px';
    el.scrollTop = 180;
  });
  const scrollBefore = await page.locator('.wf-page').evaluate(el => el.scrollTop);
  expect(scrollBefore).toBeGreaterThan(0);

  const teamLane = host.lanes.get('team-review')!;
  const copyId = 'wf_1111111111111111';
  host.copies.set(copyId, {
    id: copyId,
    kind: 'edit',
    baseHash: teamLane.hash,
    lastSavedName: 'team-review',
    createdAt: '2026-12-31T01:00:00Z',
    files: { ...teamLane.files },
    hash: teamLane.hash,
    headerHint: teamLane.header,
    name: 'team-review',
    summary: '检查',
    errors: [],
    editing: 'running',
  });
  const listDone = page.waitForResponse(res => new URL(res.url()).pathname === '/api/lanes');
  const copiesDone = page.waitForResponse(res => new URL(res.url()).pathname === '/api/lanes/copies');
  await page.evaluate(() => (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));
  await Promise.all([listDone, copiesDone]);

  await expect(list(page).getByRole('region', { name: '未保存', exact: true })).toHaveCount(0);
  const runningTag = teamRow.getByRole('button', { name: 'AI 正在编辑', exact: true });
  await expect(runningTag).toBeVisible();
  await expect(runningTag).toHaveAttribute('data-tone', 'blue');
  await expect(teamRow.getByRole('button', { name: /^team-review/ }).locator('.library-editing-tag')).toHaveCount(0);
  await expect(search).toHaveValue('team');
  await expect(list(page).locator('.wf-item')).toHaveCount(2);
  await expect(teamRow.getByRole('button', { name: /^team-review/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { name: 'team-review' })).toBeVisible();
  expect(await page.locator('.wf-page').evaluate(el => el.scrollTop)).toBe(scrollBefore);

  host.copies.get(copyId)!.editing = 'awaiting';
  await page.evaluate(() => (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));
  const awaitingTag = teamRow.getByRole('button', { name: '等你回答', exact: true });
  await expect(awaitingTag).toBeVisible();
  await expect(awaitingTag).toHaveAttribute('data-tone', 'amber');
  await expect(teamRow.getByRole('button', { name: 'AI 正在编辑', exact: true })).toHaveCount(0);

  await awaitingTag.click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await expect(list(page)).toBeVisible();

  const copy = host.copies.get(copyId)!;
  copy.hash = versionHash('9');
  copy.editing = 'running';
  await page.evaluate(() => (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));
  const unsavedSection = list(page).getByRole('region', { name: '未保存', exact: true });
  await expect(unsavedSection).toBeVisible();
  await expect(unsavedSection.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();
  await expect(teamRow.getByRole('button', { name: 'AI 正在编辑', exact: true })).toHaveCount(0);
  await expect(teamRow.getByRole('button', { name: '等你回答', exact: true })).toHaveCount(0);
  if (process.env.WF_SCREENSHOT_DIR) {
    await page.screenshot({ path: join(process.env.WF_SCREENSHOT_DIR, 'workflow-editing-tags-1440.png') });
  }

  await unsavedSection.getByRole('button', { name: 'AI 正在编辑', exact: true }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await expect(list(page)).toBeVisible();

  copy.hash = copy.baseHash;
  delete copy.editing;
  await page.evaluate(() => (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));
  await expect(list(page).getByRole('region', { name: '未保存', exact: true })).toHaveCount(0);
  await expect(teamRow.locator('.library-editing-tag')).toHaveCount(0);
});

test('delete confirmation deletes the snapshotted workflow and hash even after auto-refresh changes selection or hash', async ({ page }) => {
  const host = await fakeHost(page, { bareLane: true });
  const alphaHash = versionHash('c');
  await page.goto(url);
  await group(page, '自定义').getByRole('button', { name: /^team-review/ }).click();
  await expect(detail(page).getByRole('heading', { name: 'team-review' })).toBeVisible();

  await detail(page).getByRole('button', { name: '删除', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除「team-review」？' });
  await expect(confirm).toBeVisible();

  host.lanes.get('team-review')!.hash = versionHash('e');
  const hashRefresh = page.waitForResponse(res => new URL(res.url()).pathname === '/api/lanes');
  await page.evaluate(() => (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));
  await hashRefresh;
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm.getByRole('button', { name: '重新加载' })).toBeVisible();
  expect(host.bodies.filter(item => item.path === '/api/lanes/remove').at(-1)?.body).toEqual({
    name: 'team-review',
    ifHash: alphaHash,
  });
  expect(host.lanes.has('team-review')).toBe(true);
  await confirm.getByRole('button', { name: '重新加载' }).click();
  await expect(confirm).toHaveCount(0);

  await detail(page).getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm).toBeVisible();
  host.lanes.delete('team-review');
  const goneRefresh = page.waitForResponse(res => new URL(res.url()).pathname === '/api/lanes');
  await page.evaluate(() => (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));
  await goneRefresh;
  await expect(detail(page).getByRole('heading', { name: 'develop' })).toBeVisible();
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  expect(host.bodies.filter(item => item.path === '/api/lanes/remove').at(-1)?.body).toEqual({
    name: 'team-review',
    ifHash: versionHash('e'),
  });
  expect(host.lanes.has('bare')).toBe(true);
  expect(host.lanes.has('develop')).toBe(true);
});

test('quiet refresh registers recovery after disconnect and a quiet failure does not clobber an in-flight initial load', async ({ page }) => {
  const host = await fakeHost(page);
  const teamLane = host.lanes.get('team-review')!;
  const copyId = 'wf_1111111111111111';
  host.copies.set(copyId, {
    id: copyId,
    kind: 'edit',
    baseHash: teamLane.hash,
    lastSavedName: 'team-review',
    createdAt: '2026-12-31T01:00:00Z',
    files: { ...teamLane.files },
    hash: teamLane.hash,
    headerHint: teamLane.header,
    name: 'team-review',
    summary: '检查',
    errors: [],
    editing: 'running',
  });
  await page.goto(url);
  const teamRow = list(page).locator('.wf-item-row').filter({ hasText: 'team-review' });
  await expect(teamRow.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();

  const cut = await outage(page, ({ pathname }) => pathname === '/api/lanes' || pathname === '/api/lanes/copies');
  delete host.copies.get(copyId)!.editing;
  await cut.during(async () => {
    await page.evaluate(() => (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));
  });
  await expect(teamRow.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();
  cut.restore();
  await expect(teamRow.getByRole('button', { name: 'AI 正在编辑', exact: true })).toHaveCount(0, { timeout: 20_000 });

  let listAttempt = 0;
  let releaseFirst!: () => void;
  let firstHeld!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const firstArrived = new Promise<void>(resolve => { firstHeld = resolve; });
  await page.route('**/api/lanes', async route => {
    listAttempt++;
    if (listAttempt === 1) {
      firstHeld();
      await firstGate;
      await route.fallback();
      return;
    }
    if (listAttempt === 2) {
      await route.fulfill({ status: 500, json: { error: 'quiet boom' } });
      return;
    }
    await route.fallback();
  });
  await page.goto(url);
  await firstArrived;
  const quietFail = page.waitForResponse(res => new URL(res.url()).pathname === '/api/lanes' && res.status() === 500);
  await page.evaluate(() => (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));
  await quietFail;
  releaseFirst();
  await expect(list(page).getByRole('button', { name: /^team-review/ })).toBeVisible();
  await page.unroute('**/api/lanes');
});

test('open history compare updates when a version hash is overwritten or official changes', async ({ page }) => {
  const hashA = versionHash('a');
  const hashB = versionHash('b');
  const host = await fakeHost(page, {
    versions: { 'team-review': [{ label: '20261220.1', hash: hashA, savedAt: versionDate('20261220.1') }] },
    versionContent: { 'team-review@20261220.1': oldVersionContent('20261220.1', hashA) },
  });
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  const history = detail(page).getByRole('region', { name: '历史版本' });
  await history.locator('[data-version="20261220.1"]').getByRole('button', { name: '与当前对比' }).click();
  const diffDialog = page.getByRole('dialog');
  await expect(diffCells(diffDialog, 'remove')).toContainText(['−旧正文']);

  host.versionsMap.set('team-review', [{ label: '20261220.1', hash: hashB, savedAt: versionDate('20261220.1') }]);
  host.versionContentMap.set('team-review@20261220.1', {
    ...oldVersionContent('20261220.1', hashB),
    files: { 'LANE.md': '---\nformat: 1\n---\n覆写后旧正文', 'steps/build.md': '旧说明 build' },
  });
  host.lanes.get('team-review')!.hash = versionHash('d');
  await page.evaluate(() => (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));
  await expect(diffCells(diffDialog, 'remove')).toContainText(['−覆写后旧正文']);
  await diffDialog.getByRole('button', { name: '关闭' }).last().click();
});

test('detail updates version label when hash is unchanged and clears official news after keepMine elsewhere', async ({ page }) => {
  const host = await fakeHost(page, { customizedDevelop: { news: true } });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^develop/ }).click();
  await expect(detail(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置', '已修改', '有更新', '自定义 20261231.1']);
  await expect(detail(page).getByRole('region', { name: '官方有更新' })).toBeVisible();

  const dev = host.lanes.get('develop')!;
  delete dev.news;
  dev.versionLabel = '20261231.2';
  const readDone = page.waitForResponse(res => new URL(res.url()).pathname === '/api/lanes/read');
  await page.evaluate(() => (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));
  await readDone;
  await expect(detail(page).getByRole('region', { name: '官方有更新' })).toHaveCount(0);
  await expect(detail(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置', '已修改', '自定义 20261231.2']);
});

test('quiet refresh keeps the implicitly shown first workflow while filling StartRun, while user search still follows matches', async ({ page }) => {
  const host = await fakeHost(page, { noLanes: true });
  host.lanes.set('beta', {
    name: 'beta',
    builtin: false,
    versionLabel: '1',
    hash: versionHash('b'),
    header: { format: 1, lane: 'beta', summary: '第二个', steps: [{ id: 'work', run: 'session' }] },
    files: { 'LANE.md': '---\nformat: 1\nlane: beta\nsummary: 第二个\n---\n正文\n' },
  });
  host.lanes.set('gamma', {
    name: 'gamma',
    builtin: false,
    versionLabel: '1',
    hash: versionHash('c'),
    header: { format: 1, lane: 'gamma', summary: '第三个', steps: [{ id: 'work', run: 'session' }] },
    files: { 'LANE.md': '---\nformat: 1\nlane: gamma\nsummary: 第三个\n---\n正文\n' },
  });
  await page.goto(`${url}?runs=1`);
  await expect(detail(page).getByRole('heading', { name: 'beta' })).toBeVisible();

  await detail(page).getByRole('button', { name: '开一次', exact: true }).click();
  const startDialog = page.getByRole('dialog', { name: '开一次「beta」' });
  const input = startDialog.getByRole('textbox', { name: '这次要做什么' });
  await input.fill('不要丢掉这段输入');

  host.lanes.set('aaa', {
    name: 'aaa',
    builtin: false,
    versionLabel: '1',
    hash: versionHash('a'),
    header: { format: 1, lane: 'aaa', summary: '新排最前', steps: [{ id: 'work', run: 'session' }] },
    files: { 'LANE.md': '---\nformat: 1\nlane: aaa\nsummary: 新排最前\n---\n正文\n' },
  });
  const listDone = page.waitForResponse(res => new URL(res.url()).pathname === '/api/lanes');
  await page.evaluate(() => (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));
  await listDone;

  await expect(list(page).locator('.wf-item').first()).toContainText('aaa');
  await expect(detail(page).getByRole('heading', { name: 'beta', exact: true })).toBeVisible();
  await expect(startDialog).toBeVisible();
  await expect(input).toHaveValue('不要丢掉这段输入');

  await startDialog.getByRole('button', { name: '取消' }).click();
  await page.getByRole('searchbox', { name: '搜索工作流' }).fill('gamma');
  await expect(detail(page).getByRole('heading', { name: 'gamma', exact: true })).toBeVisible();
});

const publishWorkflowTopic = (page: Page) => page.evaluate(() =>
  (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));

function plainLane(name: string, mark: string) {
  return {
    name,
    builtin: false,
    versionLabel: '1',
    hash: versionHash(mark),
    header: { format: 1, lane: name, summary: name, steps: [{ id: 'work', run: 'session' }] },
    files: { 'LANE.md': `---\nformat: 1\nlane: ${name}\nsummary: ${name}\n---\n正文\n` },
  };
}

test('reading again after an outage keeps the workflow shown by default and what is typed for it', async ({ page }) => {
  const host = await fakeHost(page, { noLanes: true });
  host.lanes.set('beta', plainLane('beta', 'b'));
  await page.goto(`${url}?runs=1`);
  await detail(page).getByRole('button', { name: '开一次', exact: true }).click();
  const input = page.getByRole('dialog', { name: '开一次「beta」' }).getByRole('textbox', { name: '这次要做什么' });
  await input.fill('断线也不要丢');

  const cut = await outage(page, ({ pathname }) => pathname === '/api/lanes' || pathname === '/api/lanes/copies');
  host.lanes.set('aaa', plainLane('aaa', 'a'));
  await cut.during(() => publishWorkflowTopic(page));
  cut.restore();
  await expect(list(page).locator('.wf-item').first()).toContainText('aaa', { timeout: 20_000 });
  await expect(detail(page).getByRole('heading', { name: 'beta', exact: true })).toBeVisible();
  await expect(input).toHaveValue('断线也不要丢');
});

test('a list read from before a save does not move the page off the workflow just saved', async ({ page }) => {
  await fakeHost(page);
  await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  const name = editor(page).getByRole('textbox', { name: '工作流名称' });
  await expect(name).toHaveValue('team-review');
  await name.fill('zeta-review');
  await expect(editor(page).locator('header').getByRole('status')).toHaveText('未保存');

  const before = await page.evaluate(() => fetch('/api/lanes').then(response => response.json() as Promise<unknown>));
  const release: (() => void)[] = [];
  await page.route('**/api/lanes', async route => {
    const first = release.length === 0;
    await new Promise<void>(resolve => { release.push(resolve); });
    if (first) await route.fulfill({ json: before });
    else await route.fallback();
  });
  await publishWorkflowTopic(page);
  await expect.poll(() => release.length).toBe(1);
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('menu', { name: '保存方式', exact: true }).getByRole('menuitem', { name: /^新版本/ }).click();
  await expect.poll(() => release.length).toBe(2);
  release[0]!();
  await page.waitForTimeout(300);
  release[1]!();
  await expect(detailPane(page).getByRole('heading', { name: 'zeta-review', exact: true })).toBeVisible();
});

test.describe('on a phone, history is readable but copies and edit entries are absent', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });
  test('no unsaved section, edit/discard/resave/start/edit entries or ensureSession; history views still work', async ({ page }) => {
    const hashA = versionHash('a');
    const copy = { id: 'wf_1111111111111111', kind: 'edit', baseHash: versionHash('0'), lastSavedName: 'team-review',
      createdAt: '2026-12-20T00:00:00Z', name: 'team-review', summary: '检查', hash: versionHash('1'), editing: 'running' as const };
    const { lanes, requests } = await fakeHost(page, { pendingLane: true, copies: [copy],
      versions: { 'team-review': [{ label: '20261219.1', hash: hashA, savedAt: versionDate('20261219.1'), current: true }] },
      versionContent: {
        'team-review@20261219.1': {
          ...oldVersionContent('20261219.1', hashA),
          files: {
            'LANE.md': '---\nformat: 1\n---\n第一行上下文\n旧正文\n第三行上下文',
            'steps/build.md': '旧说明 build',
          },
        },
      } });
    lanes.get('team-review')!.files['LANE.md'] = '---\nformat: 1\n---\n第一行上下文\n新正文内容\n第三行上下文';
    await page.goto(url);
    await expect(list(page).getByRole('region', { name: '未保存', exact: true })).toHaveCount(0);
    await expect(list(page).locator('.library-editing-tag')).toHaveCount(0);
    await list(page).getByRole('button', { name: /^team-review/ }).click();
    const history = detail(page).getByRole('region', { name: '历史版本' });
    await expect(history.locator('[data-version="20261219.1"]')).toBeVisible();
    await expect(history.getByRole('button', { name: '以此版本开始编辑' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^(继续编辑|删除草稿|放弃修改|重新保存)$/ })).toHaveCount(0);
    await history.getByRole('button', { name: '查看内容' }).click();
    await expect(history.getByRole('region', { name: '版本内容' })).toContainText('旧正文');
    await history.getByRole('button', { name: '与当前对比' }).click();
    await expect(history.getByRole('region', { name: '与当前对比' })).toHaveCount(0);
    const diffDialog = page.getByRole('dialog');
    await expect(diffDialog).toContainText('旧正文');
    await expect(diffDialog).toContainText('新正文内容');
    await expectStackedDiff(page, { dialog: diffDialog, contextLine: '第一行上下文', paired: true });
    expect(await page.evaluate(extra => [
      ...document.querySelectorAll(`html, .wf-page, .wf-content, dialog, .desktop-dialog-body, ${extra}`),
    ].filter(el => el.scrollWidth > el.clientWidth).map(el => el.className), diffOverflowSelectors)).toEqual([]);
    if (process.env.WF_SCREENSHOT_DIR) {
      await page.screenshot({ path: join(process.env.WF_SCREENSHOT_DIR, 'workflow-diff-phone-390.png') });
    }
    await diffDialog.getByRole('button', { name: '关闭' }).last().click();
    await expect(diffDialog).toHaveCount(0);
    await page.evaluate(() => (window as unknown as { __wfPublishTopic: (topic: string) => void }).__wfPublishTopic('library/workflow'));
    expect(requests.filter(item => item.path === '/api/lanes/copies')).toEqual([]);
    expect(requests.filter(item => item.path === '/api/lanes/versions/start')).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls)).toEqual([]);
  });
});

async function assertSvgDagGeometry(page: Page, graph: ReturnType<Page['locator']>) {
  const report = await graph.evaluate(svg => {
    const scroll = svg.parentElement!;
    const overflow = scroll.scrollWidth - scroll.clientWidth;
    const nodeEls = [...svg.querySelectorAll<SVGGElement>('.wf-graph-node')];
    const nodes = nodeEls.map(node => {
      const rect = node.querySelector<SVGRectElement>('.wf-graph-box')!;
      const b = rect.getBBox();
      const texts = [...node.querySelectorAll<SVGTextElement>('text')].map(t => t.getBBox());
      return { id: node.dataset.step ?? '', box: { x: b.x, y: b.y, w: b.width, h: b.height }, texts };
    });
    const labels = [...svg.querySelectorAll<SVGTextElement>('.wf-graph-label, .wf-graph-group-title')].map(t => {
      const b = t.getBBox();
      return { text: t.textContent ?? '', x: b.x, y: b.y, w: b.width, h: b.height };
    });
    const paths = [...svg.querySelectorAll<SVGPathElement>('.wf-graph-edge, .wf-graph-back')].map(p => {
      const len = p.getTotalLength();
      const pts: { x: number; y: number }[] = [];
      for (let d = 0; d <= len; d += 1) {
        const pt = p.getPointAtLength(d);
        pts.push({ x: pt.x, y: pt.y });
      }
      const end = p.getPointAtLength(len);
      pts.push({ x: end.x, y: end.y });
      return { d: p.getAttribute('d') ?? '', pts };
    });
    const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }, m: number) =>
      a.x - m < b.x + b.w && a.x + a.w + m > b.x && a.y - m < b.y + b.h && a.y + a.h + m > b.y;
    const issues: string[] = [];
    if (overflow > 0) issues.push(`horizontal overflow ${overflow}`);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!;
      for (const t of n.texts) {
        if (t.x < n.box.x - 1 || t.x + t.width > n.box.x + n.box.w + 1 || t.y < n.box.y - 1 || t.y + t.height > n.box.y + n.box.h + 1) {
          issues.push(`text overflows node ${n.id}`);
        }
      }
      for (let j = i + 1; j < nodes.length; j++) {
        if (overlaps(n.box, nodes[j]!.box, 0)) issues.push(`nodes overlap ${n.id} & ${nodes[j]!.id}`);
      }
    }
    for (const { pts } of paths) {
      for (let k = 2; k < pts.length - 2; k++) {
        const pt = pts[k]!;
        for (const n of nodes) {
          if (pt.x > n.box.x + 1 && pt.x < n.box.x + n.box.w - 1 && pt.y > n.box.y + 1 && pt.y < n.box.y + n.box.h - 1) {
            issues.push(`path crosses node ${n.id}`);
            break;
          }
        }
      }
    }
    for (const label of labels) {
      for (const n of nodes) {
        if (overlaps(label, n.box, 2)) issues.push(`label "${label.text}" overlaps node ${n.id}`);
      }
      for (const { pts } of paths) {
        for (const pt of pts) {
          if (pt.x >= label.x - 2 && pt.x <= label.x + label.w + 2 && pt.y >= label.y - 2 && pt.y <= label.y + label.h + 2) {
            issues.push(`label "${label.text}" collides with edge at (${Math.round(pt.x)},${Math.round(pt.y)})`);
            break;
          }
        }
      }
    }
    return issues;
  });
  expect(report).toEqual([]);
}

test('workflow DAG structure renders pipeline box, conditional branch, merged backs, and diamond cleanly across 1440, 900, and 390', async ({ page }) => {
  await fakeHost(page, { dagLanes: true });
  for (const [width, height, expectedDir] of [[1440, 900, 'LR'], [900, 800, 'LR'], [390, 844, 'TB']] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(url);
    const openLane = async (name: string) => {
      const back = detail(page).getByRole('button', { name: '返回列表' });
      if (await back.isVisible()) await back.click();
      await list(page).getByRole('button', { name: new RegExp(`^${name}`) }).click();
    };
    await openLane('pipeline-dag');
    const graph = detail(page).getByRole('img', { name: '主路径与返工' });
    await expect(graph).toBeVisible();
    await expect(graph).toHaveAttribute('data-direction', expectedDir);
    await expect(graph.locator('.wf-graph-group')).toHaveCount(1);
    await expect(graph.locator('.wf-graph-node[data-step="build"]')).toContainText('多个同时做');
    await expect(graph.locator('.wf-graph-node[data-step="build"] .wf-graph-stack')).toHaveCount(2);
    await expect(graph.locator('.wf-graph-node[data-step="review"]')).toContainText('来一个审一个');
    await expect(graph.locator('.wf-graph-node[data-step="diagnose"]')).toHaveAttribute('data-conditional', 'true');
    await expect(graph).toContainText('全部审过');
    await expect(graph).toContainText('全部通过');
    await expect(graph).toContainText('没过');
    await expect(graph).toContainText('补跑通过');
    await expect(graph).toContainText('→ build');
    await expect(graph).toContainText('merge → sync');
    await assertSvgDagGeometry(page, graph);

    await openLane('diamond-dag');
    await expect(graph).toBeVisible();
    await expect(graph).toHaveAttribute('data-direction', expectedDir);
    await expect(graph.locator('.wf-graph-node[data-step="publish"]')).toHaveAttribute('data-conditional', 'true');
    await expect(graph.locator('.wf-graph-node[data-step="archive"]')).toHaveAttribute('data-conditional', 'true');
    await expect(graph).toContainText('通过');
    await expect(graph).toContainText('不通过');
    await assertSvgDagGeometry(page, graph);
    if (width === 1440) {
      for (const theme of ['light', 'dark', 'mist']) {
        const outlineRatio = await graph.evaluate((svg, theme) => {
          document.documentElement.dataset.theme = theme;
          const ctx = document.createElement('canvas').getContext('2d')!;
          const lum = (val: string) => {
            ctx.fillStyle = val;
            ctx.fillRect(0, 0, 1, 1);
            const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3)
              .map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4) as [number, number, number];
            return .2126 * r + .7152 * g + .0722 * b;
          };
          const ratio = (a: string, b: string) => {
            const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
            return (hi + .05) / (lo + .05);
          };
          const style = getComputedStyle(svg.querySelector('[data-step="publish"] .wf-graph-box')!);
          const bg = getComputedStyle(svg.parentElement!).backgroundColor;
          return { dash: style.strokeDasharray, ratio: Math.max(ratio(style.stroke, bg), ratio(style.stroke, style.fill)) };
        }, theme);
        expect(outlineRatio.dash, theme).not.toBe('none');
        expect(outlineRatio.ratio, theme).toBeGreaterThanOrEqual(3);
      }
    }

    await openLane('develop');
    await expect(graph).toBeVisible();
    await expect(graph).toHaveAttribute('data-direction', expectedDir);
    await assertSvgDagGeometry(page, graph);
  }
});
