// carries: apps/desktop/src/renderer/pages/WorkflowPage.tsx, apps/desktop/src/renderer/workflow-*.tsx, apps/desktop/src/renderer/workflow-analysis.tsx, apps/desktop/src/renderer/lane-analysis-client.ts, packages/ui/src/workflow/**, packages/ui/src/workitem/work-items-view.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { viteHarness } from './vite-harness.ts';
const home = '/workspace/polyforge';
type Json = Record<string, unknown>;
const phoneAgent = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';

type FakeLane = { id?: string; name: string; builtin: boolean; versionLabel: string; hash: string; header: any; files: Record<string, string>;
  update?: { hash: string; versionLabel: string }; pending?: boolean };
type FakeCopy = { id: string; kind: 'new' | 'edit' | 'clone'; baseHash: string; lastSavedName?: string; createdAt: string;
  files: Record<string, string>; hash: string; headerHint?: any; name?: string; summary?: string; errors?: string[] };
type FakeOptions = { noLanes?: boolean; projects?: string[]; defaultModels?: string[]; buildModels?: string[]; holdLanes?: { workspace: string; release: Promise<void> }; webLanes?: Json[]; bareLane?: boolean; noneAcceptanceLane?: boolean;
  removeConflictOnce?: boolean;
  builtinConflictOnce?: boolean; writeConflictTimes?: number; writeBusyTimes?: number; discardPendingOnce?: boolean; saveConflictOnce?: boolean;
  copies?: Json[]; versions?: Record<string, Json[]>; versionContent?: Record<string, Json>; pendingLane?: boolean;
  discardConflictOnce?: boolean; startConflictOnce?: boolean; versionsErrorOnce?: boolean; versionsErrorFor?: string;
  versionContentErrorOnce?: boolean; saveCopyError?: string;
  analyses?: { starts: Json[]; existing?: Json[]; then?: Json } };
async function fakeHost(page: Page, options: FakeOptions = {}) {
  const bodies: { path: string; method: string; body: Json }[] = [];
  const requests: { path: string; method: string }[] = [];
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
      max_rework: 2, acceptance: 'required', exclusive: true, branch: 'work/wf', fits: { conf_paths: 'docs_path' },
      params: { slug: 'workflow', note: '说明' }, steps }, files: filesFor(steps), ...(update ? { update } : {}) });
  if (!options.noLanes) {
    lanes.set('develop', seedLane('develop', true, '开发流程', devSteps, 'sha256:aaaaaaaaaaaa', 'a',
      { hash: `sha256:${'b'.repeat(64)}`, versionLabel: 'sha256:bbbbbbbbbbbb' }));
    const local = seedLane('team-review', false, '检查', teamSteps, '3', 'c');
    local.id = 'wf_1111111111111111';
    if (options.pendingLane) { local.pending = true; local.versionLabel = '待完成保存'; }
    lanes.set('team-review', local);
    if (options.bareLane) lanes.set('bare', { name: 'bare', builtin: false, versionLabel: '1', hash: `sha256:${'d'.repeat(64)}`,
      header: { format: 1, lane: 'bare', summary: '最少规则', steps: teamSteps }, files: filesFor(teamSteps) });
    if (options.noneAcceptanceLane) lanes.set('no-acceptance', { name: 'no-acceptance', builtin: false, versionLabel: '1', hash: `sha256:${'e'.repeat(64)}`,
      header: { format: 1, lane: 'no-acceptance', summary: '无需验收', acceptance: 'none', steps: teamSteps }, files: filesFor(teamSteps) });
  }
  const entryOf = (lane: FakeLane) => ({ name: lane.name, source: lane.builtin ? 'factory' : 'workspace', version: lane.builtin ? 1 : 0,
    hash: lane.hash, builtin: lane.builtin, readonly: lane.builtin, versionLabel: lane.versionLabel, header: lane.header,
    ...(lane.id ? { id: lane.id } : {}), ...(lane.pending ? { pending: true } : {}), ...(lane.update ? { update: lane.update } : {}) });
  const readOf = (lane: FakeLane) => ({ files: lane.files, header: lane.header,
    pin: { source: lane.builtin ? 'factory' : 'workspace', name: lane.name, version: lane.builtin ? 1 : 0, hash: lane.hash },
    hash: lane.hash, builtin: lane.builtin, readonly: lane.builtin, versionLabel: lane.versionLabel, ...(lane.update ? { update: lane.update } : {}) });
  const control = { versionsError: false, versionContentError: false };
  let conflictDone = false, builtinConflictDone = false, discardConflictDone = false, startConflictDone = false;
  let versionsErrorDone = false, versionContentErrorDone = false;
  const copies = new Map<string, FakeCopy>();
  let copySerial = 0;
  for (const row of options.copies ?? []) {
    const r = row as Record<string, any>;
    if (typeof r.id !== 'string') continue;
    copies.set(r.id, { id: r.id, kind: r.kind ?? 'edit', baseHash: r.baseHash ?? '', ...(r.lastSavedName !== undefined ? { lastSavedName: r.lastSavedName } : {}),
      createdAt: r.createdAt ?? '2026-12-20T00:00:00Z', files: r.files ?? {}, hash: r.hash ?? '', headerHint: r.header ?? undefined,
      ...(r.name !== undefined ? { name: r.name } : {}), ...(r.summary !== undefined ? { summary: r.summary } : {}), errors: r.errors ?? [] });
  }
  const hashFiles = (files: Record<string, string>) => 'sha256:' + createHash('sha256')
    .update(JSON.stringify(Object.keys(files).sort().map(key => [key, files[key]]))).digest('hex');
  const yamlField = (yaml: string, key: string) => {
    const line = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(yaml)?.[1]?.trim() ?? '';
    if (line.startsWith('"')) { try { const value: unknown = JSON.parse(line); if (typeof value === 'string') return value; } catch { /* raw */ } }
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
    if (!summary) errors.push('LANE.md 格式错误：summary');
    if (/^steps:\s*\[\]\s*$/m.test(yaml)) errors.push('LANE.md 格式错误：steps');
    const prev = copy.headerHint;
    const header = errors.length ? null : { format: 1, lane, summary,
      ...(prev ? { max_rework: prev.max_rework, acceptance: prev.acceptance, exclusive: prev.exclusive, branch: prev.branch, fits: prev.fits, params: prev.params } : {}),
      steps: prev?.steps ?? [{ id: 'work', run: 'session' }] };
    return { header, errors, name: lane || undefined, summary: summary || undefined };
  };
  const copyView = (copy: FakeCopy) => {
    const parsed = parseCopy(copy);
    const errors = copy.errors ?? parsed.errors;
    const name = copy.name ?? parsed.name;
    const summary = copy.summary ?? parsed.summary;
    return { id: copy.id, kind: copy.kind, baseHash: copy.baseHash,
      ...(copy.lastSavedName !== undefined ? { lastSavedName: copy.lastSavedName } : {}), createdAt: copy.createdAt,
      files: copy.files, header: parsed.header, errors,
      ...(name !== undefined ? { name } : {}), ...(summary !== undefined ? { summary } : {}), hash: copy.hash };
  };
  const identityOf = (copy: FakeCopy) => copy.name ?? parseCopy(copy).name;
  const nameUsed = (name: string, exceptId?: string) => lanes.has(name)
    || [...copies.values()].some(copy => copy.id !== exceptId && identityOf(copy) === name);
  let writeConflicts = options.writeConflictTimes ?? 0, writeBusy = options.writeBusyTimes ?? 0, discardPendingDone = false, saveConflictDone = false;
  await page.route('**/api/**', async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const method = request.method();
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    const body = method === 'GET' ? {} : request.postDataJSON() as Json;
    requests.push({ path: pathname, method });
    if (method !== 'GET') bodies.push({ path: pathname, method, body });
    if (pathname === '/api/workspaces') return send({ root: '/workspace', hostRoot: null, cells: [], unregistered: [],
      workspaces: page.url().includes('empty=1') ? [] : [{ path: home, name: 'polyforge', bindings: [
        { profile:'public', projects: options.projects ?? ['polyforge'] }] }, { path:'/workspace/web',name:'web',bindings:[{ profile:'public', projects:['web'] }] }] });
    if (pathname === '/api/client-state') return send({state:{}});
    if (pathname === '/api/projects/public/polyforge/settings') return send({ settings: { models: ['claude:project/model'],
      workflows: { develop: { step: { build: { models: options.buildModels ?? ['pi:step/model'] } } } } }, settings_rev: 1 });
    if (pathname === '/api/settings') return send({ config: { host: { value: { default_models: options.defaultModels ?? ['pi:host/model'] } }, hub: {}, workspace: {
      [home]: { value: { name: 'polyforge', project: { polyforge: { hub: 'public', models: ['claude:project/model'] } } } } } } });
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
    if (pathname === '/api/lanes/copies' && method === 'GET') {
      return send({ copies: [...copies.values()].map(copy => { const { files: _files, header: _header, ...summary } = copyView(copy); return summary; }) });
    }
    if (pathname === '/api/lanes/copies' && method === 'POST') {
      const kind = body.kind, name = String(body.name ?? ''), source = body.source === undefined ? undefined : String(body.source);
      if (kind === 'edit') {
        const sourceName = source ?? name, lane = lanes.get(sourceName);
        if (!lane) return send({ error: `lane ${sourceName} is not installed`, code: 'lane-not-found' }, 404);
        if (lane.builtin) return send({ error: `built-in lane ${sourceName} is read-only`, code: 'lane-builtin-readonly' }, 403);
        const existing = [...copies.values()].find(copy => copy.kind === 'edit' && (copy.lastSavedName === sourceName || (lane.id !== undefined && copy.id === lane.id)));
        if (existing) return send(copyView(existing));
        const id = lane.id && !copies.has(lane.id) ? lane.id : `wf_${(++copySerial).toString(16).padStart(16, '0')}`;
        const files = { ...lane.files, 'LANE.md': laneMd(sourceName, lane.header.summary, lane.files['LANE.md']) };
        const hash = hashFiles(files);
        const copy: FakeCopy = { id, kind: 'edit', baseHash: hash,
          lastSavedName: sourceName, createdAt: new Date().toISOString(), files, hash, headerHint: lane.header };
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
          return send({ error: `lane ${copy.id} has a running session; stop it before writing`, code: 'lane-conflict' }, 409);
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
      const parsed = parseCopy(copy);
      const pendingLane = (copy.lastSavedName ? lanes.get(copy.lastSavedName) : undefined) ?? [...lanes.values()].find(item => item.id === copy.id);
      if (!parsed.header && pendingLane) {
        pendingLane.pending = false; pendingLane.versionLabel = '20261220.2';
        copy.baseHash = copy.hash; copy.errors = [];
        return send(readOf(pendingLane));
      }
      if (!parsed.header) return send({ error: parsed.errors.join('；'), code: 'lane-invalid' }, 422);
      const name = parsed.header.lane;
      if (nameUsed(name, copy.id) && name !== copy.lastSavedName && name !== copy.name) {
        return send({ error: `lane ${name} already exists`, code: 'lane-name-conflict' }, 409);
      }
      const oldName = copy.lastSavedName;
      const previous = (oldName ? lanes.get(oldName) : undefined) ?? lanes.get(name);
      if (oldName && oldName !== name) lanes.delete(oldName);
      const label = options.pendingLane ? '20261220.2' : previous && /^\d+$/.test(previous.versionLabel) ? String(Number(previous.versionLabel) + 1) : '1';
      const lane: FakeLane = { name, builtin: false, versionLabel: label, hash: copy.hash, header: parsed.header, files: { ...copy.files },
        ...(previous?.id ? { id: previous.id } : {}), pending: false };
      lanes.set(name, lane); copy.lastSavedName = name; copy.baseHash = copy.hash; copy.headerHint = parsed.header; copy.errors = [];
      return send(readOf(lane));
    }
    if (pathname === '/api/lanes/versions') {
      const laneName = searchParams.get('name') ?? '';
      if (control.versionsError || (options.versionsErrorOnce && !versionsErrorDone && (!options.versionsErrorFor || options.versionsErrorFor === laneName))) {
        versionsErrorDone = true; return send({ error: 'version history unavailable' }, 503);
      }
      return send({ versions: options.versions?.[laneName] ?? [] });
    }
    if (pathname === '/api/lanes/versions/content') {
      if (control.versionContentError || (options.versionContentErrorOnce && !versionContentErrorDone)) {
        versionContentErrorDone = true; return send({ error: 'version content is damaged', code: 'lane-invalid' }, 422);
      }
      const key = `${searchParams.get('name') ?? ''}@${searchParams.get('version') ?? ''}`;
      const version = options.versionContent?.[key];
      return version ? send({ version }) : send({ error: 'lane has no such version', code: 'lane-not-found' }, 404);
    }
    if (pathname === '/api/lanes/versions/start' && method === 'POST') {
      if (options.startConflictOnce && !startConflictDone) {
        startConflictDone = true; return send({ error: '工作流会话正在回复中，无法从旧版本开始编辑', code: 'lane-conflict' }, 409);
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
    if (pathname === '/api/lanes/seeds') {
      const dev = lanes.get('develop'), fresh = lanes.get('newseed');
      return send({ seeds: [
        { name: 'develop', hash: dev?.hash ?? 'sha256:' + 'a'.repeat(64), versionLabel: 'sha256:aaaaaaaaaaaa', summary: '开发流程',
          status: !dev ? 'available' : dev.builtin ? 'installed' : 'conflict', ...(dev ? { installedHash: dev.hash } : {}) },
        { name: 'newseed', hash: fresh?.hash ?? 'sha256:' + 'd'.repeat(64), versionLabel: 'sha256:dddddddddddd', summary: '新种子',
          status: fresh ? 'installed' : 'available', ...(fresh ? { installedHash: fresh.hash } : {}) },
        { name: 'conflict', hash: 'sha256:' + 'e'.repeat(64), versionLabel: 'sha256:eeeeeeeeeeee', summary: '冲突种子', status: 'conflict' } ] });
    }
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
  return { bodies, requests, lanes, copies, control };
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
test('a host with no installed lane: the empty list points to the install entry for built-in seeds', async ({ page }) => {
  await fakeHost(page, { noLanes: true });
  await page.goto(url);
  await expect(group(page, '已安装')).toContainText('还没有工作流：从下方安装入口重装内置工作流。');
  await expect(page.getByRole('button', { name: /初始化车道|工作流市场|分享/ })).toHaveCount(0);
});

test('search, in-place detail without a model chain, explicit update and ifHash delete confirmation', async ({ page }) => {
  const { bodies, requests } = await fakeHost(page, { removeConflictOnce: true, builtinConflictOnce: true });
  await page.goto(url);
  const search = page.getByRole('searchbox', { name: '搜索工作流' });
  await search.fill('team');
  await expect(list(page).getByRole('button', { name: /^develop/ })).toHaveCount(0);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await expect(detail(page).getByRole('heading', { name: 'team-review' })).toBeVisible();
  await expect(detail(page).getByText('本地已修改')).toBeVisible();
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
  await expect(detail(page).getByText('内置 · 只读')).toBeVisible();
  const graph = detail(page).getByRole('img', { name: '主路径与返工' });
  await expect(graph).toBeVisible();
  await expect(graph).not.toContainText('Pi · model');
  await expect(graph).not.toContainText('Claude Code · project/model');
  const box = graph.locator('.wf-graph-box').first();
  await expect(graph.getByText('build', { exact: true })).toBeVisible();
  await expect.poll(() => box.evaluate(el => getComputedStyle(el).fill)).toBe('rgb(255, 255, 255)');
  await expect.poll(() => box.evaluate(el => getComputedStyle(el).stroke)).toBe('rgb(157, 179, 227)');
  const steps = detail(page).getByRole('region', { name: '步骤表' });
  await expect(steps).toContainText('工具 · 合入');
  await expect(steps).not.toContainText('本机模型链');
  await expect(steps).not.toContainText('主机默认：');
  await expect(steps).not.toContainText('项目覆盖：');
  await expect(steps).toContainText('file:report.md');
  // The five short columns stay on one line.
  for (const cell of await steps.locator('tbody tr').first().locator('td.wf-step-short').all()) {
    expect(await cell.evaluate(element => getComputedStyle(element).whiteSpace)).toBe('nowrap');
  }
  expect(await steps.locator('tbody tr').first().locator('td.wf-step-short code').evaluate(element => getComputedStyle(element).wordBreak)).toBe('keep-all');
  const modelSettings = detail(page).getByRole('button', { name: '在项目设置里选模型 ›', exact: true });
  await expect(modelSettings).toHaveCount(1);
  await modelSettings.click();
  expect(await page.evaluate(() => (window as unknown as { __wfOpenProject?: unknown }).__wfOpenProject)).toEqual({ cell: 'public', project: 'polyforge', workflow: 'develop' });
  expect(requests.filter(item => item.path === '/api/settings' || item.path.startsWith('/api/projects/'))).toEqual([]);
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

test('分析 an installed lane: its statistics, versions, findings and the suggestions that stand on them', async ({ page }, info) => {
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
  await expect(dialog.getByRole('button', { name: '改进（2 条）' })).toBeVisible();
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

test('install dialog: local seeds conflict/reinstall, and no AIHub install block or catalog request', async ({ page }, info) => {
  const { requests } = await fakeHost(page); await page.goto(url);
  await page.getByRole('button', { name: '内置工作流…' }).click(); const dialog = page.getByRole('dialog', { name: '内置工作流' });
  await expect(dialog.getByRole('region', { name: '从 AIHub 安装', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: /从 AIHub/ })).toHaveCount(0);
  await expect(dialog.locator('[data-seed="develop"]').getByRole('button', { name: '重装' })).toBeVisible(); const conflict = dialog.locator('[data-seed="conflict"]');
  await expect(conflict).toContainText('同名冲突'); await expect(conflict.getByRole('button', { name: /安装|重装/ })).toHaveCount(0);
  await dialog.locator('[data-seed="newseed"]').getByRole('button', { name: '安装' }).click(); await expect(dialog).toHaveCount(0);
  await expect(list(page).getByRole('button', { name: /^newseed/ })).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: `${process.env.WF_SCREENSHOT_DIR ?? info.outputDir}/workflows-desktop-1440.png`, fullPage: true }); await page.getByRole('button', { name: '内置工作流…' }).click();
  const reopened = page.getByRole('dialog', { name: '内置工作流' }); await expect(reopened.locator('[data-seed="newseed"]')).toContainText('已安装');
  expect(requests.filter(item => item.path === '/api/lanes/catalog')).toEqual([]);
});

test('switching scope discards a late list response from the previous workspace', async ({ page }) => {
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  await fakeHost(page, { holdLanes: { workspace: home, release: gate }, webLanes: [webLane] });
  const started = page.waitForRequest(request => request.url().includes('/api/lanes?') && request.url().includes(encodeURIComponent(home))); await page.goto(url);
  await started; await page.getByRole('group', { name: '工作空间' }).getByRole('button').click();
  await page.getByRole('radio', { name: 'web', exact: true }).click(); await expect(list(page).getByRole('button', { name: /^web-only/ })).toBeVisible();
  release(); await expect(list(page).getByRole('button', { name: /^develop/ })).toHaveCount(0);
  await expect(list(page).getByRole('button', { name: /^web-only/ })).toBeVisible();
});

test('a workflow page whose workspace binds no project hides the model settings link and shows no model chain', async ({ page }) => {
  const { requests } = await fakeHost(page, { projects: [] }); await page.goto(url);
  await list(page).getByRole('button', { name: /^develop/ }).click();
  const steps = detail(page).getByRole('region', { name: '步骤表' });
  await expect(steps).toContainText('工具 · 合入');
  await expect(steps).not.toContainText('主机默认：');
  await expect(detail(page).getByRole('button', { name: /项目覆盖|在项目设置里选模型/ })).toHaveCount(0);
  await expect(detail(page).getByRole('img', { name: '主路径与返工' })).not.toContainText('Pi · model');
  expect(requests.filter(item => item.path === '/api/settings' || item.path.startsWith('/api/projects/'))).toEqual([]);
});

test('workflow rules render as one line of effective values without unset cards', async ({ page }) => {
  await fakeHost(page); await page.goto(url);
  await list(page).getByRole('button', { name: /^develop/ }).click();
  const rules = detail(page).locator('.wf-rules');
  await expect(rules).toHaveText('最多返工 2 次 · 需要验收 · 同项目一次只跑一张票 · 子票分支 work/wf · 只用于 docs_path 声明的路径 · 可调参数：slug、note');
  await expect(detail(page)).not.toContainText('未设置');
  await expect(detail(page).locator('.wf-props')).toHaveCount(0);
  const lines = await rules.evaluate(el => new Set([...(() => {
    const range = document.createRange(); range.selectNodeContents(el); return [...range.getClientRects()];
  })()].map(rect => Math.round(rect.top))).size);
  expect(lines).toBe(1);
});

test('a lane without rework limit or acceptance shows the effective defaults', async ({ page }) => {
  await fakeHost(page, { bareLane: true }); await page.goto(url);
  await list(page).getByRole('button', { name: /^bare/ }).click();
  const rules = detail(page).locator('.wf-rules');
  await expect(rules).toHaveText('最多返工 2 次 · 需要验收 · 同项目可同时跑多张票');
  await expect(detail(page)).not.toContainText('未设置');
});

test('a lane with acceptance none says it needs no acceptance', async ({ page }) => {
  await fakeHost(page, { noneAcceptanceLane: true }); await page.goto(url);
  await list(page).getByRole('button', { name: /^no-acceptance/ }).click();
  await expect(detail(page).locator('.wf-rules')).toHaveText('最多返工 2 次 · 不需要验收 · 同项目可同时跑多张票');
});

test('a step card shows its run type and budget without a model chain, and keeps its geometry', async ({ page }, info) => {
  const chain = ['pi:polyforge-b6857920-0589-438d-bb45-f097e4bd6513/gpt-6.3-astra', 'antigravity:gemini-4-neon-high', 'claude:default:high'];
  await fakeHost(page, { buildModels: chain }); await page.goto(url);
  await list(page).getByRole('button', { name: /^develop/ }).click();
  const graph = detail(page).getByRole('img', { name: '主路径与返工' });
  const card = graph.locator('.wf-graph-node').filter({ has: page.getByText('build', { exact: true }) });
  const lines = card.locator('text[font-size="10"]');
  await expect(lines).toHaveCount(1);
  expect(await lines.evaluateAll(all => all.map(line => [...line.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join(''))))
    .toEqual(['会话 · 30m']);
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
  // Every card is as tall as the tallest one, and the rework lines run below them.
  expect(new Set(await graph.locator('.wf-graph-box').evaluateAll(all => all.map(rect => rect.getAttribute('height')))).size).toBe(1);
  // getBBox is the line alone, without its arrowhead; cards sit 18 below the top of the graph.
  const bottom = 18 + Number(await card.locator('.wf-graph-box').getAttribute('height'));
  const tops = await graph.locator('.wf-graph-back').evaluateAll(all => all.map(link => (link as SVGPathElement).getBBox().y));
  expect(tops.length).toBeGreaterThan(0); for (const top of tops) expect(top).toBeGreaterThanOrEqual(bottom);
  // The rework line ends going up into the card it returns to.
  const end = await graph.locator('.wf-graph-back').first().evaluate(link => {
    const path = link as SVGPathElement, length = path.getTotalLength(), tip = path.getPointAtLength(length), before = path.getPointAtLength(length - 5);
    return { x: tip.x - before.x, y: tip.y - before.y };
  });
  expect(end.x).toBeCloseTo(0, 3); expect(end.y).toBeCloseTo(-5, 3);
  await detail(page).screenshot({ path: `${process.env.WF_SCREENSHOT_DIR ?? info.outputDir}/step-card.png` });
});

test('the model settings link with several bound projects opens a chooser before jumping to the project workflow tab at the selected workflow', async ({ page }) => {
  await fakeHost(page, { projects: ['polyforge', 'sandbox'] }); await page.goto(url);
  await list(page).getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '在项目设置里选模型 ›', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '选择项目', exact: true });
  await expect(dialog.getByRole('button', { name: 'public.polyforge', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'public.sandbox', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { __wfOpenProject?: unknown }).__wfOpenProject)).toEqual({ cell: 'public', project: 'sandbox', workflow: 'develop' });
});

test('the editor page opens the workflow session of its copy and renders it through the app slot', async ({ page }) => {
  await fakeHost(page); await page.goto(url);
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('region', { name: '工作流编辑页' });
  await expect(editor).toBeVisible();
  await expect(editor.locator('[data-session-slot="wf-session-1"]')).toContainText('会话插槽 wf-session-1');
  const calls = await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls);
  expect(calls).toEqual([{ workspace: home, project: 'polyforge', profile: 'public', id: 'wf_1111111111111111', harness: 'pi' }]);
});

test.describe('on a phone, workflows are read-only single column with back', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });
  test('list, detail graph, analysis only, back; no write actions', async ({ page }, info) => {
    const { bodies } = await fakeHost(page); await page.goto(url);
    await expect(page.getByRole('button', { name: /^(新建|内置工作流…)$/ })).toHaveCount(0); await list(page).getByRole('button', { name: /^develop/ }).click();
    await expect(detail(page).getByRole('img', { name: '主路径与返工' })).toBeVisible(); await expect(detail(page).getByRole('button', { name: /编辑|克隆|删除|更新/ })).toHaveCount(0);
    await expect(detail(page).getByRole('button', { name: '分析' })).toBeVisible(); await page.screenshot({ path: `${process.env.WF_SCREENSHOT_DIR ?? info.outputDir}/workflows-narrow-390.png`, fullPage: true });
    await detail(page).getByRole('button', { name: '‹ 列表' }).click(); await expect(list(page).getByRole('button', { name: /^develop/ })).toBeVisible();
    await expect(page.getByRole('region', { name: '工作流编辑页' })).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls)).toEqual([]);
    expect(bodies.filter(item => item.path.startsWith('/api/lanes/copies'))).toEqual([]);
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

const editor = (page: Page) => page.getByRole('region', { name: '工作流编辑页' });
const detailPane = (page: Page) => page.getByRole('region', { name: '工作流详情' });
const setStatus = (page: Page, next: object, kind: 'activity' | 'settled' = 'activity') => page.evaluate(([value, event]) => {
  const w = window as unknown as { __wfSetSessionStatus?: (next: object) => void; __wfSessionEvent?: (kind: string) => void };
  w.__wfSetSessionStatus?.(value); w.__wfSessionEvent?.(event);
}, [next, kind] as const);

test('workflow copy entries: built-in only clone; new raw view; edit autosaves; save confirms diff and refreshes list', async ({ page }) => {
  const { bodies } = await fakeHost(page);
  await page.goto(url);
  await list(page).getByRole('button', { name: /^develop/ }).click();
  await expect(detailPane(page).getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
  await expect(detailPane(page).getByRole('button', { name: '克隆并编辑' })).toBeVisible();
  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await expect(detailPane(page).getByRole('button', { name: '编辑', exact: true })).toBeVisible();
  await expect(detailPane(page).getByRole('button', { name: '克隆并编辑' })).toBeVisible();
  await detailPane(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor(page)).toBeVisible();
  const name = editor(page).getByRole('textbox', { name: '工作流名称' });
  await expect(name).toHaveValue('team-review');
  const summary = editor(page).getByRole('textbox', { name: '工作流说明' });
  await expect(summary).toHaveValue('检查');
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
  await expect(editor(page).getByText('有未保存改动')).toBeVisible();
  expect(await page.evaluate(async () => (window as unknown as { __wfPrepareRefresh: () => Promise<unknown> }).__wfPrepareRefresh())).toMatchObject({ ok: false, reason: expect.stringContaining('工作流副本有未保存改动') });
  expect(await page.evaluate(() => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; })).toBe(true);
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  const saveDialog = page.getByRole('dialog');
  await expect(saveDialog).toContainText('保存前确认副本相对正式版本的差异');
  await expect(saveDialog.getByRole('list', { name: '保存差异' })).toContainText('说明：检查 → 新检查');
  await saveDialog.getByRole('button', { name: '确认保存' }).click();
  await expect(editor(page)).toHaveCount(0);
  await expect(detailPane(page)).toContainText('v4');

  await page.getByRole('button', { name: '新建' }).click();
  const newDialog = page.getByRole('dialog', { name: '新建工作流' });
  await newDialog.getByRole('textbox', { name: '名称' }).fill('fresh-lane');
  await newDialog.getByRole('button', { name: '创建副本' }).click();
  await expect(editor(page)).toBeVisible();
  await expect(editor(page).getByText('LANE.md 头部解析失败')).toBeVisible();
  const raw = editor(page).getByRole('textbox', { name: 'LANE.md 原文' });
  await expect(raw).toBeVisible();
  await raw.fill(`---\nformat: 1\nlane: fresh-lane\nsummary: 新流程\nsteps:\n  - id: work\n    run: session\n---\n正文\n`);
  await expect(editor(page).getByRole('textbox', { name: '工作流名称' })).toHaveValue('fresh-lane');
  await editor(page).getByRole('button', { name: '‹ 工作流' }).click();
  await expect(editor(page)).toHaveCount(0);

  await list(page).getByRole('button', { name: /^team-review/ }).click();
  await detailPane(page).getByRole('button', { name: '克隆并编辑' }).click();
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
  await expect(editor(page).getByText('工作流会话回复中 · 编辑已锁定')).toBeVisible();
  expect(await page.evaluate(async () => (window as unknown as { __wfPrepareRefresh: () => Promise<unknown> }).__wfPrepareRefresh())).toMatchObject({ ok: false, reason: expect.stringContaining('工作流会话回复中') });
  expect(await page.evaluate(() => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; })).toBe(true);
  await expect(summary).toBeDisabled();
  await expect(editor(page).getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  const beforeReads = copyReads;
  await setStatus(page, { running: false }, 'settled');
  await expect(editor(page).getByText('无未保存改动')).toBeVisible();
  await expect.poll(() => copyReads).toBeGreaterThan(beforeReads);
  for (const busy of [{ awaiting: true }, { background: 1 }]) {
    const reads = copyReads; await setStatus(page, busy);
    await expect(editor(page).getByText('工作流会话回复中 · 编辑已锁定')).toBeVisible();
    await setStatus(page, {}, 'settled');
    await expect(editor(page).getByText('无未保存改动')).toBeVisible();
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
  let dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '确认保存' }).click();
  await expect(dialog.getByRole('alert')).toContainText('待完成保存');
  await dialog.getByRole('button', { name: '取消' }).click();

  await editor(page).getByRole('button', { name: '放弃改动' }).click();
  dialog = page.getByRole('dialog', { name: '放弃改动？' });
  await dialog.getByRole('button', { name: '放弃改动' }).click();
  await expect(dialog.getByRole('alert')).toContainText('待完成保存');
  await expect(dialog.getByText('请先重新保存或删除工作流')).toBeVisible();
  await dialog.getByRole('button', { name: '放弃改动' }).click();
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
  await expect(editor(page).getByText('有未保存改动')).toBeVisible();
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
  await summary.fill('离开前写'); await editor(page).getByRole('button', { name: '‹ 工作流' }).click();
  await expect.poll(() => bodies.some(item => item.method === 'PUT' && String(item.body.content).includes('离开前写'))).toBe(true);
});

test('narrow desktop width is read-only: no edit entries, no openCopy or ensureSession', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 900 });
  const { bodies } = await fakeHost(page);
  await page.goto(url);
  await expect(list(page).getByRole('button', { name: /^develop/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^(新建|编辑|克隆并编辑)$/ })).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls)).toEqual([]);
  expect(bodies.filter(item => item.path.startsWith('/api/lanes/copies'))).toEqual([]);
});


test('App composition: the workflow editor renders the real SessionPanel through renderSession and sends a prompt', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { workspaces: { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['lib'] }] }] } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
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
      hash: lane.hash, builtin: false, readonly: false, versionLabel: '1' } });
  });
  expect((await page.request.post('/__fixture/reset', { data: { workspaces: { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['lib'] }] }] } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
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

test('未保存的工作流 list: continue editing, pending resave, discard conflict and discard', async ({ page }) => {
  const copy = { id: 'wf_1111111111111111', kind: 'edit', baseHash: versionHash('0'), lastSavedName: 'team-review',
    createdAt: '2026-12-20T00:00:00Z', name: 'team-review', summary: '检查', hash: versionHash('1') };
  const fresh = { id: 'wf_2222222222222222', kind: 'new', baseHash: versionHash('2'), createdAt: '2026-12-20T01:00:00Z',
    name: 'notes', summary: '新笔记', hash: versionHash('3') };
  const broken = { id: 'wf_3333333333333333', kind: 'edit', baseHash: versionHash('4'), lastSavedName: 'broken',
    createdAt: '2026-12-20T02:00:00Z', errors: ['LANE.md: missing header'] };
  const { bodies } = await fakeHost(page, { pendingLane: true, copies: [copy, fresh, broken], discardConflictOnce: true });
  await page.goto(url);
  const drafts = list(page).getByRole('region', { name: '未保存的工作流' });
  await expect(drafts.locator(`[data-copy="${copy.id}"]`)).toContainText('待完成保存');
  await expect(drafts.locator(`[data-copy="${fresh.id}"]`)).toContainText('新建');
  await expect(drafts.locator(`[data-copy="${broken.id}"]`)).toContainText('不可读');
  await expect(drafts.locator(`[data-copy="${broken.id}"]`)).toContainText('LANE.md: missing header');
  await expect(list(page).getByRole('button', { name: /^team-review/ })).toContainText('待完成保存');
  // Continuing a copy opens the editor and ensures that copy's workflow session.
  await drafts.locator(`[data-copy="${fresh.id}"]`).getByRole('button', { name: '继续编辑' }).click();
  const editor = page.getByRole('region', { name: '工作流编辑页' });
  await expect(editor).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls)).toEqual([
    { workspace: home, project: 'polyforge', profile: 'public', id: fresh.id, harness: 'pi' }]);
  await editor.getByRole('button', { name: '‹ 工作流' }).click();
  await expect(drafts.locator(`[data-copy="${copy.id}"]`).getByRole('button', { name: '重存' })).toBeVisible();
  await drafts.locator(`[data-copy="${copy.id}"]`).getByRole('button', { name: '重存' }).click();
  await expect.poll(() => bodies.filter(item => item.path === `/api/lanes/copies/${copy.id}/save`).length).toBe(1);
  await expect(drafts.locator(`[data-copy="${copy.id}"]`)).not.toContainText('待完成保存');
  // Discarding reports a copy waiting to finish saving and offers resave right there.
  await drafts.locator(`[data-copy="${copy.id}"]`).getByRole('button', { name: '丢弃' }).click();
  let dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('丢弃会把副本恢复为已安装工作流的内容');
  await dialog.getByRole('button', { name: '丢弃' }).click();
  await expect(dialog.getByRole('alert')).toContainText('待完成保存');
  await dialog.getByRole('button', { name: '重存' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => bodies.filter(item => item.path === `/api/lanes/copies/${copy.id}/save`).length).toBe(2);
  // A new copy is discarded after confirmation.
  await drafts.locator(`[data-copy="${fresh.id}"]`).getByRole('button', { name: '丢弃' }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('丢弃后副本和它的工作流会话会一起移除');
  await dialog.getByRole('button', { name: '丢弃' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(drafts.locator(`[data-copy="${fresh.id}"]`)).toHaveCount(0);
  await expect.poll(() => bodies.filter(item => item.method === 'DELETE').map(item => item.path)).toEqual([`/api/lanes/copies/${copy.id}`, `/api/lanes/copies/${fresh.id}`]);
});

test('an installed lane waiting to finish saving shows 待完成保存 and resaves from its list row', async ({ page }) => {
  const { bodies } = await fakeHost(page, { pendingLane: true });
  await page.goto(url);
  const row = list(page).locator('.wf-item-row').filter({ hasText: 'team-review' });
  await expect(row).toContainText('待完成保存');
  await row.getByRole('button', { name: '重存' }).click();
  await expect.poll(() => bodies.filter(item => item.path === '/api/lanes/copies/wf_1111111111111111/save').length).toBe(1);
  await expect(row).not.toContainText('待完成保存');
  await expect(row.getByRole('button', { name: /^team-review/ })).toContainText('20261220.2');
});

test('history refreshes when resave changes the lane entry', async ({ page }) => {
  const host = await fakeHost(page, { pendingLane: true, versions: { 'team-review': [] } }); await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  const reads = () => host.requests.filter(item => item.path === '/api/lanes/versions').length; await expect.poll(reads).toBeGreaterThan(0); const before = reads();
  await list(page).locator('.wf-item-row').filter({ hasText: 'team-review' }).getByRole('button', { name: '重存' }).click();
  await expect.poll(reads).toBeGreaterThan(before);
});

test('历史版本: latest label for a repeated hash, view content, compare with current and start editing', async ({ page }) => {
  const hashA = versionHash('a'), hashB = versionHash('b');
  const versions = [
    { label: '20261219.1', hash: hashA, savedAt: versionDate('20261219.1') },
    { label: '20261219.2', hash: hashB, savedAt: versionDate('20261219.2') },
    { label: '20261220.1', hash: hashA, savedAt: versionDate('20261220.1') },
  ];
  const { bodies } = await fakeHost(page, { versions: { 'team-review': versions },
    versionContent: { 'team-review@20261220.1': oldVersionContent('20261220.1', hashA) } });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  const history = detail(page).getByRole('region', { name: '历史版本' });
  await expect(history.locator('[data-version="20261219.1"]')).toHaveCount(0);
  await expect(history.locator('[data-version="20261220.1"]')).toContainText('20261220.1');
  await expect(history.locator('[data-version="20261219.2"]')).toContainText('20261219.2');
  await history.locator('[data-version="20261220.1"]').getByRole('button', { name: '查看内容' }).click();
  const content = history.getByRole('region', { name: '版本内容' });
  await expect(content).toContainText('旧检查');
  await expect(content).toContainText('旧正文');
  await expect(content).toContainText('旧说明 build');
  await history.locator('[data-version="20261220.1"]').getByRole('button', { name: '与当前对比' }).click();
  const diff = history.getByRole('region', { name: '与当前对比' });
  await expect(diff).toContainText('说明：旧检查 → 检查');
  await expect(diff).toContainText('正文 第 1 行：旧正文 → 正文内容');
  await expect(diff).toContainText('说明 steps/build.md 第 1 行：旧说明 build → 说明 steps/build.md');
  await history.locator('[data-version="20261220.1"]').getByRole('button', { name: '以此版本开始编辑' }).click();
  const editor = page.getByRole('region', { name: '工作流编辑页' });
  await expect(editor).toBeVisible();
  expect(bodies.filter(item => item.path === '/api/lanes/versions/start').map(item => item.body)).toEqual([
    { name: 'team-review', version: '20261220.1' }]);
  const startEnsureCalls = await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls);
  expect(startEnsureCalls.length).toBeGreaterThan(0);
  expect(startEnsureCalls.every(call => JSON.stringify(call) === JSON.stringify(
    { workspace: home, project: 'polyforge', profile: 'public', id: 'wf_1111111111111111', harness: 'pi' }))).toBe(true);
});

test('starting from an older version asks first when the copy has unsaved changes, and reports a refused start', async ({ page }) => {
  const hashA = versionHash('a');
  const versions = [{ label: '20261219.1', hash: hashA, savedAt: versionDate('20261219.1') }];
  const unsaved = { id: 'wf_1111111111111111', kind: 'edit', baseHash: versionHash('0'), lastSavedName: 'team-review',
    createdAt: '2026-12-20T00:00:00Z', name: 'team-review', summary: '检查', hash: versionHash('1') };
  const { bodies } = await fakeHost(page, { copies: [unsaved], versions: { 'team-review': versions },
    versionContent: { 'team-review@20261219.1': oldVersionContent('20261219.1', hashA) }, startConflictOnce: true });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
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
  const host = await fakeHost(page, { versions: { 'team-review': versions },
    versionContent: { 'team-review@20261219.1': oldVersionContent('20261219.1', hashA) } });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^develop/ }).click();
  await expect(detail(page).getByRole('region', { name: '历史版本' })).toContainText('还没有历史版本');
  host.control.versionsError = true;
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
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
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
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
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  await analysisDialog(page, 'team-review').getByRole('button', { name: '改进（2 条）' }).click();
  const editor = page.getByRole('region', { name: '工作流编辑页' });
  await expect(editor).toBeVisible();
  expect(bodies.filter(item => item.path === '/api/lanes/copies').map(item => item.body)).toEqual([
    { kind: 'edit', name: 'team-review', source: 'team-review' }]);
  const improveEnsureCalls = await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls);
  expect(improveEnsureCalls.length).toBeGreaterThan(0);
  expect(improveEnsureCalls.every(call => JSON.stringify(call) === JSON.stringify(
    { workspace: home, project: 'polyforge', profile: 'public', id: 'wf_1111111111111111', harness: 'pi' }))).toBe(true);
  const input = editor.getByLabel('消息');
  await expect(input).toHaveValue(/请基于当前编辑副本处理下面 2 条改进意见/);
  await expect(input).toHaveValue(/review 反复退回 build/);
  expect(await input.inputValue()).not.toContain('草稿');
  // The composer is prefilled only; no message is sent.
  const updates = await page.evaluate(() => (window as unknown as { __wfComposerUpdates: { sessionId: string; draft: string }[] }).__wfComposerUpdates);
  expect(updates).toHaveLength(1);
  expect(updates[0]!.sessionId).toBe('wf-session-1');
  expect(bodies.filter(item => item.path.startsWith('/api/sessions') || item.path.startsWith('/api/agent'))).toEqual([]);
});

test('按建议改进 on a built-in workflow opens a clone copy', async ({ page }) => {
  const { bodies } = await fakeHost(page, { analyses: { starts: [], existing: [analysisOf({ lane: 'develop', version: null,
    stats: { tickets: 5, versions: ['develop'], overall: block(5, 0.4), by_version: { develop: block(5, 0.4) } } })] } });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  await analysisDialog(page, 'develop').getByRole('button', { name: '改进（2 条）' }).click();
  await expect(page.getByRole('region', { name: '工作流编辑页' })).toBeVisible();
  expect(bodies.filter(item => item.path === '/api/lanes/copies').map(item => item.body)).toEqual([
    { kind: 'clone', name: 'develop-copy', source: 'develop' }]);
});

test.describe('on a phone, history is readable but copies and edit entries are absent', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });
  test('no unsaved section, edit/discard/resave/start/edit entries or ensureSession; history views still work', async ({ page }) => {
    const hashA = versionHash('a');
    const copy = { id: 'wf_1111111111111111', kind: 'edit', baseHash: versionHash('0'), lastSavedName: 'team-review',
      createdAt: '2026-12-20T00:00:00Z', name: 'team-review', summary: '检查', hash: versionHash('1') };
    const { requests } = await fakeHost(page, { pendingLane: true, copies: [copy],
      versions: { 'team-review': [{ label: '20261219.1', hash: hashA, savedAt: versionDate('20261219.1'), current: true }] },
      versionContent: { 'team-review@20261219.1': oldVersionContent('20261219.1', hashA) } });
    await page.goto(url);
    await expect(list(page).getByRole('region', { name: '未保存的工作流' })).toHaveCount(0);
    await list(page).getByRole('button', { name: /^team-review/ }).click();
    const history = detail(page).getByRole('region', { name: '历史版本' });
    await expect(history.locator('[data-version="20261219.1"]')).toBeVisible();
    await expect(history.getByRole('button', { name: '以此版本开始编辑' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^(继续编辑|丢弃|重存)$/ })).toHaveCount(0);
    await history.getByRole('button', { name: '查看内容' }).click();
    await expect(history.getByRole('region', { name: '版本内容' })).toContainText('旧正文');
    await history.getByRole('button', { name: '与当前对比' }).click();
    await expect(history.getByRole('region', { name: '与当前对比' })).toContainText('正文');
    expect(requests.filter(item => item.path === '/api/lanes/copies')).toEqual([]);
    expect(requests.filter(item => item.path === '/api/lanes/versions/start')).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { __wfEnsureCalls: unknown[] }).__wfEnsureCalls)).toEqual([]);
  });
});
