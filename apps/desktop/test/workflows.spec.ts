// carries: apps/desktop/src/renderer/pages/WorkflowPage.tsx, apps/desktop/src/renderer/workflow-*.tsx, apps/desktop/src/renderer/workflow-analysis.tsx, apps/desktop/src/renderer/lane-analysis-client.ts, packages/ui/src/workflow/**
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { join } from 'node:path';
import { viteHarness } from './vite-harness.ts';
const home = '/workspace/polyforge';
type Json = Record<string, unknown>;
const phoneAgent = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';

type FakeLane = { name: string; builtin: boolean; versionLabel: string; hash: string; header: any; files: Record<string, string>;
  update?: { hash: string; versionLabel: string } };
type FakeOptions = { noLanes?: boolean; projects?: string[]; holdLanes?: { workspace: string; release: Promise<void> }; webLanes?: Json[];
  catalog?: Json[] | 'offline'; install?: 'half-once' | 'offline'; removeConflictOnce?: boolean; chatError?: boolean;
  builtinConflictOnce?: boolean; saveFail?: boolean; saveGate?: Promise<void>;
  analyses?: { starts: Json[]; existing?: Json[]; then?: Json } };
async function fakeHost(page: Page, options: FakeOptions = {}) {
  const bodies: { path: string; method: string; body: Json }[] = [];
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
  const seedLane = (name: string, builtin: boolean, summary: string, steps: any[], versionLabel: string, hashChar: string, update?: FakeLane['update']): FakeLane =>
    ({ name, builtin, versionLabel, hash: `sha256:${hashChar.repeat(64)}`, header: { format: 1, lane: name, summary,
      max_rework: 2, acceptance: 'required', exclusive: true, branch: 'work/wf', fits: { conf_paths: 'workflows/**' },
      params: { slug: 'workflow', note: '说明' }, steps }, files: filesFor(steps), ...(update ? { update } : {}) });
  if (!options.noLanes) {
    lanes.set('develop', seedLane('develop', true, '开发流程', devSteps, 'sha256:aaaaaaaaaaaa', 'a',
      { hash: `sha256:${'b'.repeat(64)}`, versionLabel: 'sha256:bbbbbbbbbbbb' }));
    lanes.set('team-review', seedLane('team-review', false, '检查', teamSteps, '3', 'c'));
  }
  const entryOf = (lane: FakeLane) => ({ name: lane.name, source: lane.builtin ? 'factory' : 'workspace', version: lane.builtin ? 1 : 0,
    hash: lane.hash, builtin: lane.builtin, readonly: lane.builtin, versionLabel: lane.versionLabel, header: lane.header,
    ...(lane.update ? { update: lane.update } : {}) });
  const readOf = (lane: FakeLane) => ({ files: lane.files, header: lane.header,
    pin: { source: lane.builtin ? 'factory' : 'workspace', name: lane.name, version: lane.builtin ? 1 : 0, hash: lane.hash },
    hash: lane.hash, builtin: lane.builtin, readonly: lane.builtin, versionLabel: lane.versionLabel, ...(lane.update ? { update: lane.update } : {}) });
  const drafts = new Map<string, any>();
  let nextDraft = 0, nextHash = 0, halfDone = false, conflictDone = false, builtinConflictDone = false, proposalSeq = 0;
  const draftOut = (draft: any) => ({ workspace: home, project: 'polyforge', profile: 'public', createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z', ...draft });
  const summaryOf = (draft: any) => ({ id: draft.id, kind: draft.kind, name: draft.name, summary: draft.summary,
    ...(draft.base ? { source: draft.base.name } : {}), revision: draft.revision, updatedAt: '2026-12-08T00:00:00Z', inputPending: !!draft.input });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const method = request.method();
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    const body = method === 'GET' ? {} : request.postDataJSON() as Json;
    if (method !== 'GET') bodies.push({ path: pathname, method, body });
    if (pathname === '/api/workspaces') return send({ root: '/workspace', hostRoot: null, cells: [], unregistered: [],
      workspaces: page.url().includes('empty=1') ? [] : [{ path: home, name: 'polyforge', bindings: [
        { profile:'public', projects: options.projects ?? ['polyforge'] }] }, { path:'/workspace/web',name:'web',bindings:[] }] });
    if (pathname === '/api/client-state') return send({state:{}});
    if (pathname === '/api/settings') return send({ config: { host: { value: { default_models: ['pi:host/model'] } }, hub: {}, workspace: {
      [home]: { value: { name: 'polyforge', project: { polyforge: { hub: 'public', models: ['claude:project/model'],
        step: { build: { models: ['pi:step/model'] } } } } } } } } });
    if (pathname === '/api/lanes') {
      const ws = searchParams.get('workspace');
      if (options.holdLanes?.workspace === ws) await options.holdLanes.release;
      if (ws === '/workspace/web') return send({ lanes: options.webLanes ?? [] });
      return send({ lanes: [...lanes.values()].map(entryOf) });
    }
    if (pathname === '/api/lanes/read') {
      const lane = lanes.get(searchParams.get('name') ?? '');
      return lane ? send(readOf(lane)) : send({ error: 'lane not found' }, 404);
    }
    if (pathname === '/api/lanes/seeds') {
      const dev = lanes.get('develop'), fresh = lanes.get('newseed');
      return send({ seeds: [
        { name: 'develop', hash: dev?.hash ?? 'sha256:' + 'a'.repeat(64), versionLabel: 'sha256:aaaaaaaaaaaa', summary: '开发流程',
          status: !dev ? 'available' : dev.builtin ? 'installed' : 'conflict', ...(dev ? { installedHash: dev.hash } : {}) },
        { name: 'newseed', hash: fresh?.hash ?? 'sha256:' + 'd'.repeat(64), versionLabel: 'sha256:dddddddddddd', summary: '新种子',
          status: fresh ? 'installed' : 'available', ...(fresh ? { installedHash: fresh.hash } : {}) },
        { name: 'conflict', hash: 'sha256:' + 'e'.repeat(64), versionLabel: 'sha256:eeeeeeeeeeee', summary: '冲突种子', status: 'conflict' } ] });
    }
    if (pathname === '/api/lanes/catalog') return options.catalog === 'offline' ? send({ error: 'AIHub registry offline' }, 503)
      : send({ lanes: options.catalog ?? [{ name: 'team-review', version: 2 }, { name: 'hubnew', version: 5 }] });
    if (pathname === '/api/lanes/builtin') {
      const name = String(body.name), seedHash = String(body.seedHash ?? ''), expect = body.expect;
      if (!seedHash || (expect !== 'installed' && expect !== 'absent')) return send({ error: 'invalid built-in install expectation' }, 422);
      if (options.builtinConflictOnce && !builtinConflictDone) {
        builtinConflictDone = true; return send({ error: `built-in lane ${name} changed since it was opened; refresh and retry` }, 409);
      }
      const current = lanes.get(name);
      if (expect === 'installed' && (!current || !body.ifHash || body.ifHash !== current.hash))
        return send({ error: `built-in lane ${name} changed since it was opened; refresh and retry` }, 409);
      if (expect === 'absent' && current) return send({ error: `built-in lane ${name} is no longer absent; refresh and retry` }, 409);
      if (name === 'conflict' || (current && !current.builtin)) return send({ error: `a custom lane named ${name} exists; built-in ${name} was not installed` }, 409);
      const lane = seedLane(name, true, name === 'newseed' ? '新种子' : name,
        [{ id: 'build', run: 'session', brief: 'steps/build.md' }], `sha256:${'f'.repeat(12)}`, 'f');
      if (/^sha256:[0-9a-f]{64}$/.test(seedHash)) lane.hash = seedHash;
      lanes.set(name, lane); return send(entryOf(lane));
    }
    if (pathname === '/api/lanes/install') {
      const name = String(body.name), version = Number(body.version);
      if (options.install === 'offline') return send({ error: 'AIHub registry offline' }, 503);
      if (options.install === 'half-once' && !halfDone) {
        halfDone = true; lanes.set(name, seedLane(name, false, '来自 AIHub', teamSteps, String(version), '9'));
        return send({ error: `local install of ${name}@${version} succeeded; project registration failed (retryable): offline` }, 502);
      }
      if (lanes.has(name)) {
        const local = lanes.get(name)!;
        if (!local.builtin && local.versionLabel === String(version)) return send({ name, version, registered: true });
        return send({ error: `a lane named ${name} already exists in this workspace` }, 409);
      }
      const lane = seedLane(name, false, '来自 AIHub', teamSteps, String(version), '9');
      lanes.set(name, lane); return send({ name, version, registered: true });
    }
    if (pathname === '/api/lanes/remove') {
      const name = String(body.name), lane = lanes.get(name);
      if (typeof body.ifHash !== 'string' || !body.ifHash) return send({ error: `lane ${name} removal requires ifHash; refresh and retry` }, 409);
      if (options.removeConflictOnce && !conflictDone) { conflictDone = true; return send({ error: `lane ${name} changed since it was read` }, 409); }
      if (!lane) return send({ error: `lane ${name} is not installed` }, 404);
      if (body.ifHash !== lane.hash) return send({ error: `lane ${name} changed since it was read` }, 409);
      lanes.delete(name); return send({ ok: true });
    }
    if (pathname === '/api/lanes/drafts' && method === 'GET') return send({ drafts: [...drafts.values()].map(summaryOf) });
    if (pathname === '/api/lanes/drafts' && method === 'POST') {
      const kind = String(body.kind), name = String(body.name), source = body.source ? String(body.source) : undefined;
      if (!/^[a-z][a-z0-9-]*$/.test(name)) return send({ error: '名称需以小写字母开头，只含小写字母、数字和连字符' }, 422);
      const other = [...drafts.values()].some(draft => draft.name === name);
      const sourceLane = kind === 'new' ? undefined : lanes.get(source ?? name);
      if (other || (kind !== 'edit' && lanes.has(name)) || (kind !== 'new' && !sourceLane))
        return send({ error: `已有同名工作流或草稿：${name}` }, 409);
      if (kind === 'edit' && sourceLane!.builtin) return send({ error: '内置工作流只读，请克隆后编辑' }, 403);
      const base = sourceLane ? { name: sourceLane.name, source: sourceLane.builtin ? 'factory' : 'workspace', version: sourceLane.builtin ? 1 : 0,
        hash: sourceLane.hash, builtin: sourceLane.builtin } : undefined;
      const header = sourceLane ? { ...structuredClone(sourceLane.header), lane: name, summary: String(body.summary ?? sourceLane.header.summary) }
        : { format: 1, lane: name, summary: String(body.summary ?? ''), steps: [] };
      const files = sourceLane ? Object.fromEntries(Object.entries(sourceLane.files).filter(([path]) => path !== 'LANE.md')) : {};
      const draft = { id: `dr_${String(++nextDraft).padStart(16, '0')}`, kind, name, summary: header.summary, header,
        body: sourceLane ? '正文内容' : '', files, conversation: [], input: '', revision: 1, ...(base ? { base } : {}) };
      drafts.set(draft.id, draft); return send(draftOut(draft));
    }
    const draftMatch = pathname.match(/^\/api\/lanes\/drafts\/(dr_[0-9a-f]+)(?:\/(save|apply|chat))?$/);
    if (draftMatch) {
      const draft = drafts.get(draftMatch[1]!);
      if (!draft) return send({ error: 'draft not found' }, 404);
      if (method === 'GET') return send(draftOut(draft));
      if (method === 'DELETE') { drafts.delete(draft.id); return send({ ok: true }); }
      if (method === 'PUT') {
        if (options.saveGate) await options.saveGate;
        if (options.saveFail) return send({ error: '草稿保存失败，请重试' }, 500);
        if (body.ifRevision !== draft.revision) return send({ error: `草稿 revision 不匹配（current ${draft.revision}）` }, 409);
        for (const key of ['name', 'summary', 'header', 'body', 'files', 'conversation', 'input']) if (key in body) draft[key] = body[key];
        draft.header = { ...draft.header, lane: draft.name, summary: draft.summary };
        draft.revision += 1; return send(draftOut(draft));
      }
      if (draftMatch[2] === 'chat') return options.chatError ? send({ error: '未配置默认模型链，无法使用 AI 对话；仍可手动编辑' }, 503) : (() => {
        if (body.ifRevision !== draft.revision) return send({ error: '草稿 revision 不匹配' }, 409);
        const text = String(body.message ?? '');
        draft.conversation.push({ id: `m_u${draft.revision}`, role: 'user', text, at: '2026-12-08T00:00:00Z' });
        draft.revision += 1;
        const steps = [...draft.header.steps, { id: 'ai-check', run: 'session', brief: 'steps/ai-check.md' }];
        const summary = draft.summary || 'AI 补充说明';
        const header = { ...draft.header, summary, steps };
        const files = { ...draft.files, 'steps/ai-check.md': '核对交付' };
        const proposal = { id: `pr_${String(++proposalSeq).padStart(16, '0')}`, baseRevision: draft.revision,
          name: draft.name, summary, header, body: draft.body, files };
        draft.conversation.push({ id: `m_a${draft.revision}`, role: 'assistant', text: '已生成修改建议', at: '2026-12-08T00:00:00Z', proposal });
        return send(draftOut(draft));
      })();
      if (draftMatch[2] === 'apply') {
        if (body.ifRevision !== draft.revision) return send({ error: '草稿 revision 不匹配' }, 409);
        const proposal = draft.conversation.flatMap((m: any) => m.proposal ? [m.proposal] : []).find((p: any) => p.id === body.proposalId);
        if (!proposal) return send({ error: '建议已过期' }, 409);
        if (proposal.baseRevision !== draft.revision) return send({ error: '建议已过期，未覆盖当前草稿' }, 409);
        draft.name = proposal.name; draft.summary = proposal.summary; draft.header = { ...proposal.header, lane: draft.name, summary: draft.summary };
        draft.body = proposal.body; draft.files = proposal.files; draft.revision += 1; return send(draftOut(draft));
      }
      if (draftMatch[2] === 'save') {
        if (body.ifRevision !== draft.revision) return send({ error: '草稿 revision 不匹配' }, 409);
        if (!draft.header.steps.length) return send({ error: '至少需要一个步骤' }, 422);
        if (!draft.name || !draft.summary) return send({ error: '请填写工作流名称和说明' }, 422);
        const existing = lanes.get(draft.name);
        if (existing && !(draft.kind === 'edit' && draft.base?.name === draft.name)) return send({ error: `已有同名工作流：${draft.name}` }, 409);
        const lane: FakeLane = { name: draft.name, builtin: false, versionLabel: '1',
          hash: `sha256:${String(++nextHash).padStart(64, '0')}`, header: { ...draft.header, lane: draft.name, summary: draft.summary },
          files: { ...draft.files, 'LANE.md': md(draft.body) } };
        if (draft.kind === 'edit' && draft.base && draft.base.name !== draft.name) lanes.delete(draft.base.name);
        lanes.set(lane.name, lane); drafts.delete(draft.id); return send(readOf(lane));
      }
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
  return { bodies };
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
const group = (page: Page, _name: string) => list(page).getByRole('region', { name: '已安装', exact: true });
const detail = (page: Page) => page.getByRole('region', { name: '工作流详情' });
const webLane = { name: 'web-only', source: 'workspace', version: 0, builtin: false, versionLabel: '1', hash: `sha256:${'3'.repeat(64)}`,
  header: { format: 1, lane: 'web-only', summary: 'web', steps: [{ id: 'build', run: 'session', brief: 'steps/build.md' }] } };
test('a host with no installed lane: the empty list guides to new or installing built-in seeds', async ({ page }) => {
  await fakeHost(page, { noLanes: true });
  await page.goto(url);
  await expect(group(page, '已安装')).toContainText('还没有工作流：点「新建」创建工作流，或从下方安装入口重装内置工作流。');
  await expect(page.getByRole('button', { name: /初始化车道|工作流市场|分享/ })).toHaveCount(0);
});

test('search, in-place detail with real model chain, explicit update and ifHash delete confirmation', async ({ page }) => {
  const { bodies } = await fakeHost(page, { removeConflictOnce: true, builtinConflictOnce: true });
  await page.goto(url);
  const search = page.getByRole('searchbox', { name: '搜索工作流' });
  await search.fill('team');
  await expect(list(page).getByRole('button', { name: /^develop/ })).toHaveCount(0);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await expect(detail(page).getByRole('heading', { name: 'team-review' })).toBeVisible();
  await expect(detail(page).getByText('本地已修改')).toBeVisible();
  await search.fill('');
  await list(page).getByRole('button', { name: /^develop/ }).click();
  await expect(detail(page).getByText('内置 · 只读')).toBeVisible();
  await expect(detail(page).getByRole('img', { name: '主路径与返工' })).toBeVisible();
  const steps = detail(page).getByRole('region', { name: '步骤表' });
  await expect(steps).toContainText('工具 · 合入');
  await expect(steps).toContainText('pi:step/model（步骤设置）');
  await expect(steps).toContainText('claude:project/model（项目默认）');
  await expect(steps).toContainText('file:report.md');
  await expect(detail(page).getByText('_shared/guide.md')).toBeVisible();
  await expect(detail(page).getByRole('button', { name: /分享|发布/ })).toHaveCount(0);
  await detail(page).getByRole('button', { name: '更新到 sha256:bbbbbbbbbbbb' }).click();
  let update = page.getByRole('dialog');
  await expect(update).toContainText('只有在这里确认');
  await update.getByRole('button', { name: '确认更新' }).click();
  await expect(update.getByRole('alert')).toContainText('changed since it was opened');
  await update.getByRole('button', { name: '重新加载' }).click();
  await detail(page).getByRole('button', { name: '更新到 sha256:bbbbbbbbbbbb' }).click();
  update = page.getByRole('dialog');
  await update.getByRole('button', { name: '确认更新' }).click();
  await expect(update).toHaveCount(0);
  const expectedUpdate = { name: 'develop', seedHash: `sha256:${'b'.repeat(64)}`, expect: 'installed', ifHash: `sha256:${'a'.repeat(64)}` };
  expect(bodies.filter(item => item.path === '/api/lanes/builtin').map(item => item.body)).toEqual([expectedUpdate, expectedUpdate]);
  await detail(page).getByRole('button', { name: '删除' }).click();
  let confirm = page.getByRole('dialog');
  await expect(confirm).toContainText('升级主机也不会将它重新安装');
  await confirm.getByRole('button', { name: '删除' }).click();
  await expect(confirm.getByRole('alert')).toContainText('changed since it was read');
  await confirm.getByRole('button', { name: '重新加载' }).click();
  await detail(page).getByRole('button', { name: '删除' }).click();
  confirm = page.getByRole('dialog');
  await confirm.getByRole('button', { name: '删除' }).click();
  await expect(list(page).getByRole('button', { name: /^develop/ })).toHaveCount(0);
  const removals = bodies.filter(item => item.path === '/api/lanes/remove');
  expect(removals).toHaveLength(2);
  expect(removals[0]!.body.ifHash).toBeTruthy();
  expect(removals[1]!.body.ifHash).toBe(removals[0]!.body.ifHash);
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
  await expect(dialog.getByRole('row', { name: /耗时最长的步骤/ })).toContainText('build 25 分钟 / 45 分钟、review 4 分钟 / 6 分钟');
  await expect(dialog.getByRole('region', { name: '版本对比' }).locator('tbody tr')).toHaveText([/v1.*3.*0%/, /v2.*2.*100%/]);
  await expect(dialog.locator('[data-finding="F2"]')).toContainText('review 退回 build 5 次，涉及 3 张票工单：polyforge#2、polyforge#3、polyforge#4');
  await expect(dialog.locator('[data-suggestion="F2"]')).toContainText('证据：polyforge#2、polyforge#3、polyforge#4，共 5 次（F2）');
  await expect(dialog.getByText('另有 1 条意见没有对应的发现，已略去。')).toBeVisible();
  await page.screenshot({ path: info.outputPath('analysis-1440.png') });
  // One of the two chosen; 改进 opens an edit draft with the input prefilled, never auto-sent.
  await dialog.locator('[data-suggestion="F1"]').getByRole('checkbox').uncheck();
  await dialog.getByRole('button', { name: '改进（1 条）' }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  const composer = page.getByLabel('对话内容');
  await expect(composer).toHaveValue(/^请基于当前草稿处理下面 1 条改进意见/);
  await expect(composer).toHaveValue(/证据：polyforge#2、polyforge#3、polyforge#4，共 5 次（发现 F2）\n   建议改动：在 build 的说明里加一份交付前自查清单/);
  await expect(composer).not.toHaveValue(/max_rewinds|改完跑校验/);
  expect(bodies.filter(item => item.path.endsWith('/chat'))).toHaveLength(0);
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
  await group(page, '已安装').getByRole('button', { name: /^develop/ }).click();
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

test('改进 a builtin opens a clone dialog with a new name and prefilled input; unreadable run summaries say why', async ({ page }) => {
  const { bodies } = await fakeHost(page, { analyses: { starts: [analysisOf({ lane: 'develop' })] } });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'develop');
  await dialog.getByRole('button', { name: '开始分析' }).click();
  await dialog.getByRole('button', { name: '改进（2 条）' }).click();
  const clone = page.getByRole('dialog', { name: '克隆工作流' });
  await expect(clone.getByLabel('工作流名称')).toHaveValue('develop-copy');
  await clone.getByRole('button', { name: '创建' }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  await expect(page.getByLabel('对话内容')).toHaveValue(/^请基于当前草稿处理下面 2 条改进意见/);
  expect(bodies.filter(item => item.path.endsWith('/chat'))).toHaveLength(0);
  await page.getByRole('button', { name: '返回' }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  await page.getByRole('dialog', { name: '分析 develop' }).getByRole('button', { name: '重新分析' }).click();
  await expect(page.getByRole('dialog', { name: '分析 develop' }).getByRole('alert')).toContainText('没有开始分析：没有完成车道分析：DAEMON-503');
});

test('install dialog: local seeds conflict/reinstall, AIHub offline stays local with retry', async ({ page }, info) => {
  await fakeHost(page, { catalog: 'offline' }); await page.goto(url);
  await page.getByRole('button', { name: '安装工作流…' }).click(); const dialog = page.getByRole('dialog', { name: '安装工作流' });
  await expect(dialog.locator('[data-seed="develop"]').getByRole('button', { name: '重装' })).toBeVisible(); const conflict = dialog.locator('[data-seed="conflict"]');
  await expect(conflict).toContainText('同名冲突'); await expect(conflict.getByRole('button', { name: /安装|重装/ })).toHaveCount(0);
  await dialog.locator('[data-seed="newseed"]').getByRole('button', { name: '安装' }).click(); await expect(dialog).toHaveCount(0);
  await expect(list(page).getByRole('button', { name: /^newseed/ })).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: `${process.env.WF_SCREENSHOT_DIR ?? info.outputDir}/workflows-desktop-1440.png`, fullPage: true }); await page.getByRole('button', { name: '安装工作流…' }).click();
  const reopened = page.getByRole('dialog', { name: '安装工作流' }); await expect(reopened.locator('[data-seed="newseed"]')).toContainText('已安装');
  await reopened.getByRole('button', { name: '从 AIHub 安装…' }).click(); await expect(reopened.getByRole('alert')).toContainText('AIHub registry offline');
  await expect(reopened.getByRole('button', { name: '重试' })).toBeVisible(); await expect(reopened.locator('[data-seed="develop"]')).toBeVisible();
});

test('AIHub install: installed names conflict, half-success is not done and can retry, success selects', async ({ page }) => {
  const { bodies } = await fakeHost(page, { catalog: [{ name: 'team-review', version: 2 }, { name: 'hubnew', version: 5 }], install: 'half-once' }); await page.goto(url);
  await page.getByRole('button', { name: '安装工作流…' }).click(); const dialog = page.getByRole('dialog', { name: '安装工作流' });
  await dialog.getByRole('button', { name: '从 AIHub 安装…' }).click(); await expect(dialog.locator('[data-catalog="team-review@2"]')).toContainText('不提供覆盖');
  const row = dialog.locator('[data-catalog="hubnew@5"]'); await row.getByRole('button', { name: /安装 hubnew/ }).click();
  await expect(dialog.getByRole('alert')).toContainText('本地已安装 hubnew@5，但项目登记失败'); await expect(dialog).toBeVisible();
  await dialog.locator('footer').getByRole('button', { name: '关闭' }).click();
  await page.getByRole('button', { name: '安装工作流…' }).click(); const reopened = page.getByRole('dialog', { name: '安装工作流' });
  await reopened.getByRole('button', { name: '从 AIHub 安装…' }).click();
  await expect(reopened.locator('[data-catalog="team-review@2"]')).toContainText('不提供覆盖');
  const retry = reopened.locator('[data-catalog="hubnew@5"]'); await expect(retry).toContainText('本地已有同版本');
  await retry.getByRole('button', { name: '重试登记' }).click(); await expect(reopened).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { name: 'hubnew' })).toBeVisible(); expect(bodies.filter(item => item.path === '/api/lanes/install')).toHaveLength(2);
});

test('create/clone dialog validation, clone writes nothing until save, resume and discard confirmation', async ({ page }) => {
  const { bodies } = await fakeHost(page); await page.goto(url);
  await page.getByRole('button', { name: '新建' }).click(); let dialog = page.getByRole('dialog', { name: '新建工作流' });
  await dialog.getByLabel('工作流名称').fill('Bad Name'); await dialog.getByRole('button', { name: '创建' }).click();
  await expect(dialog.getByText('名称需以小写字母开头')).toBeVisible(); await dialog.getByLabel('工作流名称').fill('team-review');
  await dialog.getByRole('button', { name: '创建' }).click(); await expect(dialog.getByText(/已有同名工作流或草稿/)).toBeVisible();
  await dialog.getByRole('button', { name: '取消' }).click(); await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '克隆' }).click();
  dialog = page.getByRole('dialog', { name: '克隆工作流' }); await expect(dialog.getByLabel('工作流名称')).toHaveValue('team-review-copy');
  await dialog.getByRole('button', { name: '取消' }).click();
  expect(bodies.filter(item => item.path === '/api/lanes/drafts' && item.method === 'POST' && item.body.name === 'team-review-copy')).toHaveLength(0);
  await detail(page).getByRole('button', { name: '克隆' }).click(); await page.getByRole('dialog', { name: '克隆工作流' }).getByRole('button', { name: '创建' }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible(); await page.getByRole('button', { name: '返回' }).click();
  await expect(list(page).getByRole('button', { name: /^team-review-copy/ })).toHaveCount(0);
  await expect(list(page).getByRole('button', { name: '继续编辑 · team-review-copy' })).toBeVisible(); expect(bodies.filter(item => item.path.endsWith('/save'))).toHaveLength(0);
  await list(page).getByRole('button', { name: '继续编辑 · team-review-copy' }).click(); await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  await page.getByRole('button', { name: '放弃草稿' }).click(); await expect(page.getByRole('dialog', { name: '放弃草稿？' })).toBeVisible();
  await page.getByRole('dialog', { name: '放弃草稿？' }).getByRole('button', { name: '取消' }).click(); await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
});

test('new workflow editor: zero steps without limits, manual step edits, rework rename fix, keyboard select, save refreshes list', async ({ page }) => {
  const { bodies } = await fakeHost(page); await page.goto(url);
  await page.getByRole('button', { name: '新建' }).click(); const dialog = page.getByRole('dialog', { name: '新建工作流' });
  await dialog.getByLabel('工作流名称').fill('fresh-flow'); await dialog.getByLabel('说明').fill('新流程说明');
  await dialog.getByRole('button', { name: '创建' }).click(); await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  await expect(page.getByText('还没有步骤。可以手动添加，也可以请 AI 起草。')).toBeVisible(); await expect(page.getByLabel('时限')).toHaveCount(0);
  await page.getByRole('button', { name: '添加步骤' }).click(); await page.getByLabel('步骤名').fill('build');
  await page.getByLabel('时限').fill('30m'); await page.getByLabel('说明路径').fill('steps/build.md');
  await page.getByLabel('说明 steps/build.md').fill('构建说明'); await page.getByRole('button', { name: '添加步骤' }).click();
  await page.getByLabel('步骤名').fill('review'); await page.getByLabel('说明路径').fill('steps/review.md');
  await page.getByLabel('说明 steps/review.md').fill('审查说明'); await page.getByLabel('返工到').fill('build');
  await expect(page.locator('.wf-graph-scroll')).toHaveCSS('overflow-x', 'auto'); await page.getByRole('button', { name: '步骤 build' }).focus();
  await page.keyboard.press('ArrowRight'); await expect(page.getByLabel('步骤名')).toHaveValue('review');
  await page.getByRole('button', { name: '1. build' }).click(); await page.getByLabel('步骤名').fill('compile');
  await expect(page.getByText('已修正返工引用：build → compile')).toBeVisible(); await page.getByRole('button', { name: '2. review' }).click();
  await expect(page.getByLabel('返工到')).toHaveValue('compile'); await page.getByRole('button', { name: '保存到本地' }).click();
  await expect(detail(page).getByRole('heading', { name: 'fresh-flow' })).toBeVisible();
  await expect(list(page).getByRole('button', { name: /^fresh-flow/ })).toHaveAttribute('aria-pressed', 'true');
  expect(bodies.some(item => item.path.endsWith('/save') && item.method === 'POST')).toBe(true);
});

test('draft AI conversation: diff, apply, explicit save; offline model error still allows manual editing', async ({ page }) => {
  const { bodies } = await fakeHost(page, { chatError: true }); await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click(); await detail(page).getByRole('button', { name: '编辑' }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible(); await page.getByLabel('对话内容').fill('加一个检查步骤');
  await page.getByRole('button', { name: '发送' }).click(); await expect(page.getByText(/未配置默认模型链/)).toBeVisible();
  await expect(page.getByLabel('工作流名称')).toBeEnabled(); await page.unroute('**/api/**');
  const second = await fakeHost(page); await page.reload();
  await list(page).getByRole('button', { name: /^team-review/ }).click(); await detail(page).getByRole('button', { name: '编辑' }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible(); await page.getByLabel('对话内容').fill('加一个检查步骤');
  await page.getByRole('button', { name: '发送' }).click(); await expect(page.getByRole('region', { name: 'AI 建议' })).toContainText('新增步骤 ai-check');
  const savesBefore = second.bodies.filter(item => item.path.endsWith('/save')).length; await page.getByRole('button', { name: '应用到草稿' }).click();
  await expect(page.getByText('已应用 AI 建议，尚未保存到本地。')).toBeVisible(); expect(second.bodies.filter(item => item.path.endsWith('/save')).length).toBe(savesBefore);
  await page.getByRole('button', { name: '保存到本地' }).click(); await expect(detail(page)).toContainText('ai-check');
});

test('switching scope discards a late list response from the previous workspace', async ({ page }) => {
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  await fakeHost(page, { holdLanes: { workspace: home, release: gate }, webLanes: [webLane] });
  const started = page.waitForRequest(request => request.url().includes('/api/lanes?') && request.url().includes(encodeURIComponent(home))); await page.goto(url);
  await started; await page.getByRole('group', { name: '数据范围' }).getByRole('button').click();
  await page.getByText('未配置 AIHub · 项目').last().click(); await expect(list(page).getByRole('button', { name: /^web-only/ })).toBeVisible();
  release(); await expect(list(page).getByRole('button', { name: /^develop/ })).toHaveCount(0);
  await expect(list(page).getByRole('button', { name: /^web-only/ })).toBeVisible();
});

test.describe('on a phone, workflows are read-only single column with back', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });
  test('list, detail graph, analysis only, back; no write actions', async ({ page }, info) => {
    const { bodies } = await fakeHost(page); await page.goto(url);
    await expect(page.getByRole('button', { name: /^(新建|安装工作流…)$/ })).toHaveCount(0); await list(page).getByRole('button', { name: /^develop/ }).click();
    await expect(detail(page).getByRole('img', { name: '主路径与返工' })).toBeVisible(); await expect(detail(page).getByRole('button', { name: /编辑|克隆|删除|更新/ })).toHaveCount(0);
    await expect(detail(page).getByRole('button', { name: '分析' })).toBeVisible(); expect(bodies.filter(item => item.path === '/api/lanes/drafts')).toHaveLength(0); await page.screenshot({ path: `${process.env.WF_SCREENSHOT_DIR ?? info.outputDir}/workflows-narrow-390.png`, fullPage: true });
    await detail(page).getByRole('button', { name: '‹ 列表' }).click(); await expect(list(page).getByRole('button', { name: /^develop/ })).toBeVisible();
  });
});

test('analysis 改进 appends to existing unsent draft input without sending or overwriting', async ({ page }) => {
  const { bodies } = await fakeHost(page, { analyses: { starts: [analysisOf({ lane: 'team-review' })] } }); await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click(); await detail(page).getByRole('button', { name: '编辑' }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible(); await page.getByLabel('对话内容').fill('我先写下的未发输入');
  await page.getByRole('button', { name: '返回' }).click(); await expect(list(page).getByRole('button', { name: '继续编辑 · team-review' })).toBeVisible();
  await list(page).getByRole('button', { name: /^team-review/ }).click(); await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'team-review'); await dialog.getByRole('button', { name: '开始分析' }).click();
  await dialog.getByRole('button', { name: '改进（2 条）' }).click(); await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  await expect(page.getByLabel('对话内容')).toHaveValue(/^我先写下的未发输入\n\n请基于当前草稿处理下面 2 条改进意见/);
  expect(bodies.filter(item => item.path.endsWith('/chat'))).toHaveLength(0);
});

test('scope switch flushes dirty draft before leaving old client; failed flush keeps editor text', async ({ page }) => {
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  const state = { saveGate: gate, webLanes: [webLane] };
  await fakeHost(page, state); await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click(); await detail(page).getByRole('button', { name: '编辑' }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  await page.getByLabel('对话内容').fill('切换前的未保存草稿');
  const saving = page.waitForRequest(req => req.method() === 'PUT' && req.url().includes('/api/lanes/drafts/dr_') && (req.postData() ?? '').includes('切换前的未保存草稿'));
  await page.evaluate(() => (window as unknown as { __wfSetWorkspace: (path: string) => void }).__wfSetWorkspace('/workspace/web'));
  await saving; await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  release(); await expect(list(page).getByRole('button', { name: /^web-only/ })).toBeVisible();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toHaveCount(0);

  await page.unroute('**/api/**');
  const failing = { saveFail: true, webLanes: [webLane] }; await fakeHost(page, failing); await page.reload();
  await list(page).getByRole('button', { name: /^team-review/ }).click(); await detail(page).getByRole('button', { name: '编辑' }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  await page.getByLabel('对话内容').fill('失败也要保留的未保存草稿');
  await page.evaluate(() => (window as unknown as { __wfSetWorkspace: (path: string) => void }).__wfSetWorkspace('/workspace/web'));
  await expect(page.getByRole('alert').filter({ hasText: '草稿尚未保存' })).toBeVisible();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  await expect(page.getByLabel('对话内容')).toHaveValue('失败也要保留的未保存草稿');
  failing.saveFail = false; await page.getByRole('button', { name: '返回' }).click();
  await expect(list(page).getByRole('button', { name: /^web-only/ })).toBeVisible();
});
