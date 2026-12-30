import { object as record, validWorkItem, type Service } from '@polyforge/contract';
import type { api, DashboardAgents } from '@polyforge/contract/host';
import { hubRows, count, projectOf, whoamiOf, type DefaultHub } from '@polyforge/hub/host';
import type {
  AttentionReason, AttentionRow, DashboardActive, DashboardGap, DashboardIssue, DashboardItem, DashboardLens, DashboardLive, DashboardLiveJob,
  DashboardLiveMachine, DashboardMachine, DashboardMachines, DashboardOverview, DashboardProject, DashboardProjectCounts, DashboardProjectDetail,
  DashboardSlots, DashboardStatus, ProjectsMe, Row, RowLive, WorkJira,
} from '@polyforge/contract';
import { isProfile, isProject, scopePairs } from '@polyforge/workspace';
import { type Data, type ReadAt, type WorkReads } from './service.ts';
import { failure, line } from '@polyforge/kernel';
import { failureReport, pfStatus, PfRefusal, readFailure, type ReadFailure } from '@polyforge/contract/host';
import { cappedText, moment, precedes, slugProject, waitingFor as waitingForOf, watchElsewhere, watchNote, watchStatus, workRow } from './work-items.ts';
import type { Pair, WorkspaceScope } from '@polyforge/workspace';

export interface DashboardSource extends WorkReads {
  registry(): Promise<Data>;
  whoami(at: ReadAt): Promise<unknown>;
  projects(at: ReadAt): Promise<unknown>;
  project(at: ReadAt, name: string): Promise<unknown>;
  machines(at: ReadAt): Promise<unknown>;
  users(at: ReadAt): Promise<unknown>;
  live(at: ReadAt, input: { project: string; mine: string; machine: string }): Promise<api.FleetLive | PfRefusal>;
  agents(at: ReadAt): Promise<Agents | PfRefusal>;
}

type Agents = { agents: api.AgentEntry[]; more: boolean };

type DashboardInput = {
  part: 'overview' | 'active' | 'item' | 'progress' | 'project' | 'machines' | 'live' | 'agents';
  query: URLSearchParams;
  verify: Verify;
};

const pageSize = 25;
const wideLimit = 200;
const recentLimit = 20;
const attentionShown = 8;
const recentMine = 8;
const keptMs = 10_000;
const whoamiKeptMs = 5 * 60_000;
const projectsKeptMs = 2 * 60_000;
const listTimeoutMs = 30_000;
const readTimeoutMs = 15_000;
const contentCap = 256 * 1024;
const machineId = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;
const bundleName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const pfCursor = /^[A-Za-z0-9_][A-Za-z0-9_=-]{0,511}$/;
const statuses: readonly DashboardStatus[] = ['running', 'paused', 'parked', 'ready'];
const lenses: readonly DashboardLens[] = ['ops', 'mine'];
const reasonOrder: readonly AttentionReason[] = ['stale', 'parked', 'throttled', 'paused'];
const statusWhere: Record<DashboardStatus, string> = { running: '运行中的工单', paused: '暂停的工单', parked: '搁置的工单', ready: '就绪的工单' };

const text = {
  query: '查询参数无效。',
  profile: '请指定有效的 AIHub。',
  unknownProfile: '未找到此 AIHub。',
  project: '项目名称无效。',
  lens: '视角无效。',
  status: '工单状态筛选无效。',
  bundle: '工作流名称无效。',
  cursor: '翻页位置无效，请刷新列表。',
  workItem: '工单 ID 无效。',
  registry: '无法读取 AIHub 列表。',
  inactive: (state: string) => `此 AIHub 当前不可用：${state}。`,
  keyRejected: 'AIHub 拒绝了此主机保存的密钥。',
  unreadable: '无法读取此 AIHub 的工单。',
  itemMissing: '未找到此工单，或此 AIHub 的密钥无权读取它。',
  itemUnavailable: '无法读取此工单。',
  projectMissing: '项目不存在，或此 AIHub 的密钥无权读取它。',
  projectUnavailable: '无法读取此项目。',
  watchUnavailable: '无法读取工单运行状态。',
  machinesUnavailable: '无法读取机器列表。',
  agentsUnavailable: '无法读取此 AIHub 的 Agent 名单。',
  machine: '机器 ID 无效。',
} as const;

type Read<T> = { value: T; failure?: undefined } | { value?: undefined; failure: ReadFailure };
type Listed = { rows: Row[]; next: string };
type ListQuery = { status: DashboardStatus | ''; project: string; bundle: string; summary: boolean; limit: number; after: string; mine: boolean };
type LocalJob = { id: string; slug: string; project: string };
type Verify = () => void;

type Target = { profile: string; issue?: DashboardIssue };

function keptReads(clock: () => number) {
  const kept = new Map<string, { done?: number; ttl: number; read: Promise<Read<unknown>> }>();
  return function shared<T>(key: unknown[], ttl: number, read: () => Promise<Read<T>>): Promise<Read<T>> {
    const at = clock();
    for (const [id, entry] of kept) if (entry.done !== undefined && at - entry.done >= entry.ttl) kept.delete(id);
    const id = JSON.stringify(key);
    const hit = kept.get(id);
    if (hit) return hit.read as Promise<Read<T>>;
    const entry: { done?: number; ttl: number; read: Promise<Read<unknown>> } = { ttl, read: Promise.resolve({ value: undefined }) };
    const forget = () => { if (kept.get(id) === entry) kept.delete(id); };
    entry.read = read().then(result => {
      if (result.failure) forget();
      else entry.done = clock();
      return result;
    }, error => { forget(); throw error; });
    kept.set(id, entry);
    return entry.read as Promise<Read<T>>;
  };
}

type ItemRow = api.WorkItem & { session_machine?: string | null; session_started_at?: string | null; waiting_for?: unknown };

function rowOf(raw: ItemRow): Row | undefined {
  const { project } = raw;
  const base = workRow(raw, { profile: '', project });
  if (!base) return;
  const startedAt = moment(raw.session_started_at);
  const waitingFor = waitingForOf(raw.waiting_for);
  const lock = raw.landing_lock;
  return {
    id: base.id, slug: base.slug, project, goal: base.goal, status: base.status, ...(base.bundle_name ? { bundle: base.bundle_name } : {}),
    ...(raw.priority ? { priority: raw.priority } : {}), ...(base.createdAt ? { createdAt: base.createdAt } : {}), ...(base.updatedAt ? { updatedAt: base.updatedAt } : {}),
    ...(raw.reporter ? { reporter: raw.reporter } : {}), ...(raw.assignee ? { assignee: raw.assignee } : {}),
    ...(raw.session_machine ? { machine: raw.session_machine } : {}), ...(startedAt ? { startedAt } : {}), ...(waitingFor.length ? { waitingFor } : {}),
    ...(lock ? { landingLock: { state: lock.state, positions: (lock.keys ?? []).slice(0, 20).map(({ repo, branch, position }) => ({ repo, branch, position })) } } : {}),
    ...(base.childCount ? { childCount: base.childCount } : {}),
  };
}

const liveJobOf = (job: api.FleetLiveJob, machine: string): DashboardLiveJob => ({
  wi: job.wi, slug: job.slug, project: job.project, machine, state: job.state, step: job.step ?? '', round: job.round ?? 0, harness: job.harness ?? '',
  model: job.model ?? '', stepStartedAt: moment(job.step_started_at) ?? '', throttled: job.throttled, ...(job.effort ? { effort: job.effort } : {}),
});

const slotsOf = (slots: api.MachineLiveSlots): DashboardSlots =>
  ({ busy: slots.busy, max: slots.max, pending: slots.pending, tasksBusy: slots.tasks_busy, tasksMax: slots.tasks_max });

function liveOf(live: api.FleetLive): { machines: DashboardLiveMachine[]; jobs: DashboardLiveJob[] } {
  const machines = live.machines ?? [];
  return {
    machines: machines.map(({ machine_id: id, age_seconds: ageSeconds, stale, operator_id: operator, slots, drain }) =>
      ({ id, ageSeconds, stale, ...(operator ? { operator } : {}), ...(slots ? { slots: slotsOf(slots), drain: drain ?? '' } : {}) })),
    jobs: machines.flatMap(({ machine_id, jobs }) => (jobs ?? []).map(job => liveJobOf(job, machine_id))),
  };
}

const liveByItem = (view: Read<api.FleetLive> | undefined): Map<string, DashboardLiveJob> | undefined =>
  view?.value && new Map(liveOf(view.value).jobs.map(job => [job.wi, job]));

const rowLive = ({ wi: _w, slug: _s, project: _p, machine: _m, ...live }: DashboardLiveJob): RowLive => live;

const withJobs = (local: Map<string, LocalJob>, live: Map<string, DashboardLiveJob> | undefined) => <T extends Row>(row: T): T => {
  const reported = live?.get(row.id);
  return { ...row, ...(local.has(row.id) ? { local: {} } : {}), ...(reported ? { live: rowLive(reported) } : {}) };
};

const placeOf = (row: Row): [string, string] => [row.createdAt ?? '', row.id];

function nearestRank(sorted: readonly number[], p: number): number {
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

function params(query: URLSearchParams, allowed: readonly string[]): Record<string, string | undefined> {
  for (const key of query.keys()) {
    if (!allowed.includes(key) || query.getAll(key).length !== 1) throw failure(400, text.query);
  }
  return Object.fromEntries(allowed.map(key => [key, query.get(key) ?? undefined]));
}

function gapOf(failures: readonly ReadFailure[]): DashboardGap {
  if (!failures.length) return {};
  const parts = [...new Set(failures.map(failure => failure.where))];
  return { unavailable: `无法读取${parts.join('、')}。`, ...failureReport(failures, '大盘有部分内容读取失败：', 'dashboard') };
}

function issueOf(failures: readonly ReadFailure[], whole: boolean, unreadable: string = text.unreadable): DashboardIssue | undefined {
  if (!failures.length) return;
  const rejected = failures.find(failure => /^[A-Z]+-401$/.test(failure.refusal?.code ?? ''));
  if (!rejected && !whole) return;
  const { reason, detail } = failureReport(failures, '大盘读取失败：', 'dashboard');
  const named = rejected ?? failures.find(failure => failure.refusal?.code);
  const code = named?.refusal?.code;
  return {
    reason: rejected ? 'keyRejected' : 'unavailable',
    error: rejected ? text.keyRejected : `${unreadable}${reason ? `（${reason.replace(/。$/, '')}）` : ''}`,
    ...(code ? { code } : {}), ...(detail ? { detail } : {}),
  };
}

function readError(problem: ReadFailure, message: string) {
  const { reason, detail } = failureReport([problem], message, 'dashboard');
  const { refusal } = problem;
  return failure(refusal ? pfStatus(refusal) : 502, message, {
    ...(refusal?.code ? { code: refusal.code } : {}), ...(reason ? { reason } : {}), ...(detail ? { detail } : {}),
  });
}

export function createDashboardService({ source, cwd, scope, builtin, now = Date.now, machinesRevision }: {
  source: DashboardSource; cwd: string; scope: WorkspaceScope; builtin?: () => Promise<DefaultHub>; now?: () => number; machinesRevision?: (profile: string) => number;
}): Service<DashboardInput, Data> {
  const shared = keptReads(now);
  const at = (profile: string, timeoutMs = readTimeoutMs) => ({ profile, cwd, timeoutMs });

  async function target(profile: string, verify: Verify): Promise<Target> {
    const listed = await shared(['cell list'], keptMs, async () => {
      try { return { value: await source.registry() }; } catch (error) {
        return { failure: readFailure('AIHub 列表', '读取 AIHub 列表', 'cell list', { cwd }, keptMs, error, 'AIHub 列表（profiles）') };
      }
    });
    const defaultHub = profile === 'default' && builtin ? await builtin() : undefined;
    verify();
    if (listed.failure) throw failure(503, text.registry);
    const row = hubRows(listed.value)?.find(entry => entry.profile === profile);
    if (!row || defaultHub?.identity === 'placeholder') throw failure(404, text.unknownProfile);
    if (row.state !== 'serving' && row.state !== 'degraded') return { profile, issue: { reason: 'inactive', error: text.inactive(row.state) } };
    return { profile };
  }

  const whoamiRead = (profile: string) => shared(['whoami', profile], whoamiKeptMs, async (): Promise<Read<ProjectsMe>> => {
    const result = await source.whoami(at(profile));
    const who = whoamiOf(result);
    return 'me' in who ? { value: who.me } : { failure: readFailure('账号', '读取账号', 'whoami', at(profile), readTimeoutMs, result, '账号（id）') };
  });

  const projectsRead = (profile: string) => shared(['projects list', profile], projectsKeptMs, async (): Promise<Read<unknown[]>> => {
    const result = await source.projects(at(profile, listTimeoutMs));
    const items = result instanceof PfRefusal ? undefined : record(result)?.items;
    return Array.isArray(items) ? { value: items }
      : { failure: readFailure('项目列表', '读取项目列表', 'projects list', at(profile), listTimeoutMs, result, '项目列表（items）') };
  });

  const listRead = (profile: string, q: ListQuery, where: string) => shared(['queue', profile, q], keptMs, async (): Promise<Read<Listed>> => {
    const result = await source.queue(at(profile, listTimeoutMs), {
      ...(q.project ? { project: q.project } : { readable: true }), summary: q.summary, status: q.status, bundle: q.bundle, limit: q.limit, after: q.after,
      ...(q.mine ? { mine: 'any' } : {}),
    });
    const raw = result instanceof PfRefusal ? undefined : record(result) as { items: ItemRow[] | null; next_cursor?: string } | undefined;
    if (raw) return { value: { rows: (raw.items ?? []).flatMap(row => rowOf(row) ?? []), next: raw.next_cursor ?? '' } };
    return { failure: readFailure(where, '读取工单列表', 'queue', at(profile), listTimeoutMs, result, '工单列表（items）') };
  });

  const wideRead = (profile: string, status: DashboardStatus, project: string, bundle: string, full: boolean, mine = false) =>
    listRead(profile, { status, project, bundle, summary: !full, limit: wideLimit, after: '', mine }, statusWhere[status]);

  const localRead = (profile: string) => shared(['local', profile], keptMs, async (): Promise<Read<LocalJob[]>> => {
    const result = await source.status(at(profile));
    const ops = result instanceof PfRefusal ? undefined : record(result);
    if (!record(ops?.queue) || !Array.isArray(ops?.jobs)) {
      return { failure: readFailure('本机运行状态', '读取运行状态', 'ops status', at(profile), readTimeoutMs, result, '运行队列（queue 与 jobs）') };
    }
    const seen = new Set<string>();
    const jobs = ops.jobs.flatMap(value => {
      const job = record(value);
      const project = slugProject(job?.slug);
      if (!job || !validWorkItem(job.work_item_id) || !project || seen.has(job.work_item_id) ||
          (job.profile !== undefined && job.profile !== profile)) return [];
      seen.add(job.work_item_id);
      return [{ id: job.work_item_id, slug: job.slug as string, project }];
    }).slice(0, wideLimit);
    return { value: jobs };
  });

  const liveRead = (profile: string, project: string, lens: DashboardLens, machine = '') =>
    shared(['fleet live', profile, project, lens, machine], keptMs, async (): Promise<Read<api.FleetLive>> => {
      const result = await source.live(at(profile), { project, mine: lens === 'mine' ? 'any' : '', machine });
      return result instanceof PfRefusal
        ? { failure: readFailure('机群实时数据', '读取机群实时数据', 'fleet live', at(profile), readTimeoutMs, result, '机群实时数据') } : { value: result };
    });

  const machinesRead = (profile: string) => shared(['machines list', profile, machinesRevision?.(profile)], keptMs, async (): Promise<Read<Data>> => {
    const result = await source.machines(at(profile));
    const doc = result instanceof PfRefusal ? undefined : record(result);
    return Array.isArray(doc?.machines) ? { value: doc }
      : { failure: readFailure('机器列表', '读取机器列表', 'machines list', at(profile), readTimeoutMs, result, '机器列表（machines）') };
  });

  const agentsRead = (profile: string) => shared(['agents list', profile], keptMs, async (): Promise<Read<Agents>> => {
    const result = await source.agents(at(profile));
    if (result instanceof PfRefusal) {
      return { failure: readFailure('Agent 名单', '读取 Agent 名单', 'agents list', at(profile), readTimeoutMs, result, 'Agent 名单（agents）') };
    }
    return { value: { agents: [...new Map(result.agents.map(agent => [agent.address, agent])).values()], more: result.more } };
  });

  const userNamesRead = (profile: string) => shared(['users list', profile], keptMs, async (): Promise<Read<Map<string, string>>> => {
    const result = await source.users(at(profile));
    const items = result instanceof PfRefusal ? [] : (record(result) as { items: api.User[] | null } | undefined)?.items ?? [];
    return { value: new Map(items.map(user => [user.id, user.display_name])) };
  });

  const itemRead = (profile: string, wi: string) => shared(['file show', profile, wi], keptMs, async (): Promise<Read<Data>> => {
    const result = await source.show(at(profile), wi);
    const value = result instanceof PfRefusal ? undefined : record(result);
    return value?.id === wi ? { value } : { failure: readFailure('工单', '读取工单', 'file show', at(profile), readTimeoutMs, result, '此工单的记录（id）') };
  });

  async function boundOf(profile: string): Promise<Map<string, string[]>> {
    const bound = new Map<string, string[]>();
    const pairs = await shared(['workspace pairs'], keptMs, async (): Promise<Read<Pair[]>> => {
      let read: Pair[] | undefined;
      let error: unknown;
      try { read = await scopePairs(scope, undefined); } catch (caught) { error = caught; }
      return read ? { value: read } : { failure: readFailure('工作空间', '读取工作空间', 'config list', { cwd }, keptMs, error, '工作空间') };
    });
    for (const pair of pairs.value ?? []) {
      if (pair.profile !== profile) continue;
      bound.set(pair.project, [...bound.get(pair.project) ?? [], pair.workspace]);
    }
    return bound;
  }

  function projectRow(value: unknown, me: ProjectsMe | undefined, bound: Map<string, string[]>): DashboardProject | undefined {
    const parsed = projectOf(value, me);
    if (!parsed) return;
    const { id, name, status, description, myRole, memberCount, canManage } = parsed.row;
    return { id, name, status, ...(description ? { description } : {}), myRole, memberCount, repoCount: parsed.repos.length, canManage,
      bound: bound.get(name) ?? [] };
  }

  async function overview(target: Target, project: string, lens: DashboardLens, verify: Verify): Promise<DashboardOverview> {
    const { profile } = target;
    const readAt = new Date(now()).toISOString();
    const empty = { profile, lens, readAt, byProject: {}, attention: [], attentionTotal: 0 };
    const nullCounts = { running: null, paused: null, parked: null, ready: null, throttled: null, capped: [] };
    if (target.issue) return { ...empty, issue: target.issue, counts: nullCounts };
    const whoRead = whoamiRead(profile);
    const [who, listed, bound, local, lists, machines, live] = await Promise.all([whoRead, projectsRead(profile), boundOf(profile), localRead(profile),
      Promise.all(statuses.map(status => wideRead(profile, status, project, '', false, lens === 'mine'))),
      whoRead.then(who => who.value?.admin && !who.value.projectScope ? machinesRead(profile) : undefined), liveRead(profile, project, lens)]);
    verify();
    const me = who.value;
    const failures = [who, listed, local, ...lists, machines, live].flatMap(outcome =>
      outcome?.failure && !(outcome.failure.op === 'machines list' && outcome.failure.refusal?.code === 'AUTH-403') ? [outcome.failure] : []);
    const localJobs = (local.value ?? []).filter(job => !project || job.project === project);
    const issue = issueOf(failures, lists.every(list => list.failure));
    if (issue) return { ...empty, issue, counts: nullCounts };
    const byItem = liveByItem(live);
    const liveJobs = byItem && [...byItem.values()];

    const byStatus = new Map<DashboardStatus, Row[]>();
    const capped: DashboardStatus[] = [];
    statuses.forEach((status, index) => {
      const value = lists[index]!.value;
      if (!value) return;
      byStatus.set(status, value.rows.filter(row => status !== 'ready' || row.bundle));
      if (value.next) capped.push(status);
    });
    const sized = (status: DashboardStatus) => byStatus.get(status)?.length ?? null;
    const counts: DashboardOverview['counts'] = { running: sized('running'), paused: sized('paused'), parked: sized('parked'),
      ready: sized('ready'),
      throttled: liveJobs ? liveJobs.filter(job => job.throttled).length : null, capped };
    const liveMachines = live.value?.admin_view ? liveOf(live.value).machines : undefined;
    const slots = liveMachines ? liveMachines.reduce((sum, machine) => machine.stale
      ? { ...sum, staleJobs: sum.staleJobs + (liveJobs ?? []).filter(job => job.machine === machine.id).length }
      : { ...sum, busy: sum.busy + (machine.slots?.busy ?? 0), max: sum.max + (machine.slots?.max ?? 0) }, { busy: 0, max: 0, staleJobs: 0 }) : undefined;

    const clock = now();
    const waits = (byStatus.get('ready') ?? []).flatMap(row => row.updatedAt ? [Math.max(0, (clock - Date.parse(row.updatedAt)) / 1000)] : [])
      .sort((a, b) => a - b);
    const queueWait = waits.length ? { p50: Math.floor(nearestRank(waits, 0.5)), p95: Math.floor(nearestRank(waits, 0.95)) } : undefined;

    const byProject: Record<string, DashboardProjectCounts> = {};
    for (const [status, rows] of byStatus) {
      for (const row of rows) {
        const entry = byProject[row.project] ??= { running: 0, paused: 0, parked: 0, ready: 0 };
        entry[status] = (entry[status] ?? 0) + 1;
      }
    }

    const staleMachines = Array.isArray(machines?.value?.machines) ? machines.value.machines.flatMap(value => {
      const machine = record(value);
      const id = line(machine?.id, 128);
      if (!machine || !id || machine.stale !== true) return [];
      return [{ id, items: Array.isArray(machine.live_wi_ids) ? machine.live_wi_ids.filter(validWorkItem) : [] }];
    }) : undefined;
    const stale = staleMachines ? { machines: staleMachines.map(machine => machine.id), items: [...new Set(staleMachines.flatMap(machine => machine.items))] }
      : undefined;

    const localById = new Map(localJobs.map(job => [job.id, job]));
    const localized = withJobs(localById, byItem);
    const attention = attentionRows(byStatus, new Set(stale?.items ?? []), liveJobs ?? []).map(localized);
    const recent = lens === 'mine' ? [...byStatus.get('running') ?? [], ...byStatus.get('paused') ?? [], ...byStatus.get('parked') ?? []]
      .sort((a, b) => {
        const [x, y] = [a.startedAt ?? a.updatedAt ?? '', b.startedAt ?? b.updatedAt ?? ''];
        return x !== y ? (x > y ? -1 : 1) : (a.id > b.id ? -1 : 1);
      }).slice(0, recentMine).map(localized) : undefined;

    const projects = listed.value?.flatMap(value => projectRow(value, me, bound) ?? []).sort((a, b) =>
      a.status !== b.status ? (a.status === 'active' ? -1 : 1) : a.name.localeCompare(b.name));
    return {
      profile, lens, readAt, ...(me ? { me } : {}), ...(projects ? { projects } : {}), counts, ...(slots ? { slots } : {}),
      ...(lens === 'ops' && queueWait && !capped.includes('ready') ? { queueWait } : {}),
      ...(stale ? { stale } : {}), byProject, attention: attention.slice(0, attentionShown), attentionTotal: attention.length,
      ...(recent ? { recent } : {}), ...gapOf(failures),
    };
  }

  function attentionRows(byStatus: Map<DashboardStatus, Row[]>, staleItems: Set<string>, live: readonly DashboardLiveJob[]): AttentionRow[] {
    const unfinished = new Map<string, Row>();
    for (const status of ['running', 'paused', 'parked'] as const) for (const row of byStatus.get(status) ?? []) unfinished.set(row.id, row);
    const found = new Map<string, { row: Row; reasons: Set<AttentionReason> }>();
    const add = (row: Row, reason: AttentionReason) => {
      const entry = found.get(row.id) ?? { row, reasons: new Set<AttentionReason>() };
      entry.reasons.add(reason);
      found.set(row.id, entry);
    };
    for (const job of live) {
      const row = unfinished.get(job.wi) ?? { id: job.wi, slug: job.slug, project: job.project, goal: '', status: 'running', machine: job.machine };
      if (job.throttled) add(row, 'throttled');
    }
    for (const row of unfinished.values()) {
      if (staleItems.has(row.id)) add(row, 'stale');
      if (row.status === 'parked') add(row, 'parked');
      if (row.status === 'paused') add(row, 'paused');
    }
    const rank = (reasons: Set<AttentionReason>) => reasonOrder.findIndex(reason => reasons.has(reason));
    return [...found.values()].sort((a, b) => rank(a.reasons) - rank(b.reasons) ||
      (a.row.updatedAt ?? '~').localeCompare(b.row.updatedAt ?? '~') || a.row.id.localeCompare(b.row.id))
      .map(({ row, reasons }) => ({ ...row, reasons: reasonOrder.filter(reason => reasons.has(reason)) }));
  }

  async function active(target: Target, q: { status: DashboardStatus; project: string; bundle: string; lens: DashboardLens; cursor?: string },
    verify: Verify): Promise<DashboardActive> {
    const { profile } = target;
    const base = { profile, status: q.status, lens: q.lens, readAt: new Date(now()).toISOString() };
    if (target.issue) return { ...base, issue: target.issue };
    if (q.status === 'running') return allRunning(target, q, verify);
    const localJobs = q.status === 'ready' ? Promise.resolve(undefined) : localRead(profile);
    const [page, local, live] = await Promise.all([listRead(profile, { status: q.status, project: q.project, bundle: q.bundle,
      summary: q.status === 'ready', limit: pageSize, after: q.cursor ?? '', mine: q.lens === 'mine' }, statusWhere[q.status]), localJobs,
      q.status === 'ready' ? undefined : liveRead(profile, q.project, q.lens)]);
    verify();
    const failures = [page.failure, local?.failure, live?.failure].flatMap(failure => failure ? [failure] : []);
    if (!page.value) return { ...base, issue: issueOf(failures, true) };
    const items = page.value.rows.filter(row => q.status !== 'ready' || row.bundle)
      .map(withJobs(new Map(local?.value?.map(job => [job.id, job])), liveByItem(live)));
    return { ...base, items, ...(page.value.next ? { nextCursor: page.value.next } : {}), ...gapOf(failures) };
  }

  async function allRunning(target: Target, q: { project: string; bundle: string; lens: DashboardLens }, verify: Verify): Promise<DashboardActive> {
    const { profile } = target;
    const base = { profile, status: 'running' as const, lens: q.lens, readAt: new Date(now()).toISOString() };
    const [wide, local, live] = await Promise.all([wideRead(profile, 'running', q.project, q.bundle, true, q.lens === 'mine'),
      localRead(profile), liveRead(profile, q.project, q.lens)]);
    verify();
    const failures = [wide.failure, local.failure, live.failure].flatMap(failure => failure ? [failure] : []);
    if (!wide.value) return { ...base, issue: issueOf(failures, true) };
    const items = wide.value.rows.map(withJobs(new Map(local.value?.map(job => [job.id, job])), liveByItem(live)));
    return { ...base, items, ...(wide.value.next ? { capped: true as const } : {}), ...gapOf(failures) };
  }

  async function item(target: Target, wi: string, verify: Verify): Promise<DashboardItem> {
    if (target.issue) throw failure(503, target.issue.error, { issue: target.issue });
    const [read, local, live] = await Promise.all([itemRead(target.profile, wi), localRead(target.profile), liveRead(target.profile, '', 'ops')]);
    verify();
    if (read.failure) {
      if (read.failure.refusal?.code === 'CORE-404') throw failure(404, text.itemMissing);
      throw readError(read.failure, text.itemUnavailable);
    }
    const row = rowOf(read.value as unknown as ItemRow);
    if (!row) throw readError(readFailure('工单', '读取工单', 'file show', at(target.profile), readTimeoutMs, read.value, '可读的工单记录'), text.itemUnavailable);
    const content = cappedText(read.value.content, contentCap);
    const shown = withJobs(new Map(local.value?.map(job => [job.id, job])), liveByItem(live))(row);
    return { profile: target.profile, readAt: new Date(now()).toISOString(), item: { ...shown, ...(content !== undefined ? { content } : {}),
      ...(read.value.jira ? { jira: read.value.jira as WorkJira } : {}) } };
  }

  async function progress(target: Target, wi: string, verify: Verify): Promise<Data> {
    if (target.issue) throw failure(503, target.issue.error, { issue: target.issue });
    const { profile } = target;
    const found = await itemRead(profile, wi);
    verify();
    const failed = (failure: ReadFailure) => ({ status: null, error: text.watchUnavailable, ...failureReport([failure], text.watchUnavailable, 'dashboard') });
    if (found.failure) {
      if (found.failure.refusal?.code === 'CORE-404') throw failure(404, text.itemMissing);
      return failed(found.failure);
    }
    const project = found.value.project;
    const work = isProject(project) ? workRow(found.value, { profile, project }) : undefined;
    if (!work) return failed(readFailure('工单', '读取工单', 'file show', at(profile), readTimeoutMs, found.value, '可读的工单记录（id、slug 与 status）'));
    const watched = await shared(['watch', profile, wi], keptMs, async (): Promise<Read<Data | undefined>> => {
      const result = await source.watch(at(profile), wi);
      return result instanceof PfRefusal ? { failure: readFailure('执行步骤', '读取执行步骤', 'watch', at(profile), readTimeoutMs, result, '执行快照') }
        : { value: record(result) };
    });
    verify();
    const status = watchStatus(watched.value, work);
    if (status) return { status };
    const refusal = watched.failure?.refusal;
    const note = watchNote(watched.value, work) ?? (refusal?.code ? watchElsewhere.get(refusal.code) : undefined);
    if (note) return { status: null, note: refusal ? `${note}（${refusal.code}）。` : note };
    return failed(watched.failure ?? readFailure('执行步骤', '读取执行步骤', 'watch', at(profile), readTimeoutMs, watched.value,
      '可读的执行快照（work_item、known 与 execution）'));
  }

  async function project(target: Target, name: string, verify: Verify): Promise<DashboardProjectDetail> {
    if (target.issue) throw failure(503, target.issue.error, { issue: target.issue });
    const { profile } = target;
    const [got, who, recent, bound] = await Promise.all([
      shared(['projects get', profile, name], keptMs, async (): Promise<Read<unknown>> => {
        const result = await source.project(at(profile), name);
        return result instanceof PfRefusal ? { failure: readFailure('项目', '读取项目', 'projects get', at(profile), readTimeoutMs, result, '项目') }
          : { value: result };
      }),
      whoamiRead(profile),
      listRead(profile, { status: '', project: name, bundle: '', summary: true, limit: recentLimit, after: '', mine: false }, '项目最近的工单'),
      boundOf(profile)]);
    verify();
    if (got.failure) {
      if (got.failure.refusal?.code === 'CORE-404') throw failure(404, text.projectMissing);
      throw readError(got.failure, text.projectUnavailable);
    }
    const parsed = projectOf(got.value, who.value);
    const row = projectRow(got.value, who.value, bound);
    if (!parsed || !row || row.name !== name) {
      throw readError(readFailure('项目', '读取项目', 'projects get', at(profile), readTimeoutMs, got.value, '项目（id 与 name）'), text.projectUnavailable);
    }
    return { profile, readAt: new Date(now()).toISOString(), project: row, members: parsed.members, repos: parsed.repos,
      ...(recent.value ? { recent: recent.value.rows } : {}), ...gapOf(recent.failure ? [recent.failure] : []) };
  }

  async function machines(target: Target, verify: Verify): Promise<DashboardMachines> {
    const { profile } = target;
    const base = { profile, readAt: new Date(now()).toISOString() };
    if (target.issue) return { ...base, admin: false, holders: [], issue: target.issue };
    const who = await whoamiRead(profile);
    const listed = who.value?.admin && !who.value.projectScope ? await machinesRead(profile) : undefined;
    verify();
    const failures: ReadFailure[] = [];
    if (who.failure) failures.push(who.failure);
    if (listed?.value) {
      const [running, paused, live, names] = await Promise.all([wideRead(profile, 'running', '', '', false), wideRead(profile, 'paused', '', '', false),
        liveRead(profile, '', 'ops'), userNamesRead(profile)]);
      verify();
      const slugs = new Map([...running.value?.rows ?? [], ...paused.value?.rows ?? []].map(row => [row.id, row.slug]));
      const reported = new Map(live.value ? liveOf(live.value).machines.flatMap(machine =>
        machine.slots ? [[machine.id, { slots: machine.slots, drain: machine.drain ?? '' }] as const] : []) : []);
      const rows = (listed.value.machines as unknown[]).flatMap((value): DashboardMachine[] => {
        const machine = record(value);
        const id = line(machine?.id, 128);
        if (!machine || !id) return [];
        const operatorId = line(machine.operator_id, 128);
        const operator = operatorId && (names.value?.get(operatorId) || operatorId);
        const role = line(machine.role, 64);
        const launcher = line(machine.launcher, 64);
        const version = line(machine.runtime_version, 128);
        const mode = line(machine.mode, 64);
        const heartbeatAt = moment(machine.last_heartbeat_at);
        const age = count(machine.heartbeat_age_seconds);
        const items = Array.isArray(machine.live_wi_ids) ? machine.live_wi_ids.filter(validWorkItem).map(item => slugs.get(item) ?? item) : [];
        return [{ id, ...(operator ? { operator } : {}), ...(role ? { role } : {}), ...(launcher ? { launcher } : {}), ...(version ? { version } : {}),
          ...(mode ? { mode } : {}), ...(heartbeatAt ? { heartbeatAt } : {}), ...(age !== undefined ? { heartbeatAgeSeconds: age } : {}),
          stale: machine.stale === true, items, ...(reported.has(id) ? { live: reported.get(id)! } : {}) }];
      });
      const staleAfter = count(listed.value.stale_after_seconds) ?? 0;
      return { ...base, admin: true, machines: rows, staleAfter,
        ...gapOf([...failures, ...[running.failure, paused.failure, live.failure].flatMap(f => f ? [f] : [])]) };
    }
    if (listed?.failure && listed.failure.refusal?.code !== 'AUTH-403') failures.push(listed.failure);
    const [running, paused] = await Promise.all([wideRead(profile, 'running', '', '', true), wideRead(profile, 'paused', '', '', true)]);
    verify();
    for (const read of [running, paused]) if (read.failure) failures.push(read.failure);
    const issue = issueOf(failures, !running.value && !paused.value);
    if (issue) return { ...base, admin: false, holders: [], issue };
    const held = new Map<string, Row[]>();
    for (const row of [...running.value?.rows ?? [], ...paused.value?.rows ?? []].sort((a, b) => precedes(placeOf(a), placeOf(b)) ? -1 : 1)) {
      if (row.machine) held.set(row.machine, [...held.get(row.machine) ?? [], row]);
    }
    const holders = [...held].sort(([a], [b]) => a.localeCompare(b)).map(([machine, rows]) => ({ machine, items: rows.map(row => row.slug) }));
    return { ...base, admin: false, holders, ...(running.value?.next || paused.value?.next ? { capped: true as const } : {}), ...gapOf(failures) };
  }

  async function liveView(target: Target, q: { project: string; lens: DashboardLens; machine: string }, verify: Verify): Promise<DashboardLive> {
    const base = { profile: target.profile, lens: q.lens, readAt: new Date(now()).toISOString(), machines: [], jobs: [] };
    if (target.issue) return { ...base, issue: target.issue };
    const read = await liveRead(target.profile, q.project, q.lens, q.machine);
    verify();
    if (read.failure) return { ...base, issue: issueOf([read.failure], true) };
    const live = read.value;
    return { ...base, asOf: live.as_of, admin: live.admin_view === true, staleAfter: count(live.stale_after_seconds) ?? 0, ...liveOf(live) };
  }

  async function agents({ profile, issue }: Target, verify: Verify): Promise<DashboardAgents> {
    const base = { profile, readAt: new Date(now()).toISOString(), agents: [] };
    if (issue) return { ...base, issue };
    const [who, read] = await Promise.all([whoamiRead(profile), agentsRead(profile)]);
    verify();
    if (read.failure) return { ...base, issue: issueOf([read.failure], true, text.agentsUnavailable) };
    return { ...base, ...(who.value && { me: who.value.id }), agents: read.value.agents, ...(read.value.more && { capped: true }),
      ...gapOf(who.failure ? [who.failure] : []) };
  }

  return async (_, { part, query, verify }) => {
    const allowed = { overview: ['profile', 'project', 'lens'], active: ['profile', 'status', 'project', 'bundle', 'lens', 'cursor'], item: ['profile', 'wi'],
      progress: ['profile', 'wi'], project: ['profile', 'project'], machines: ['profile'], live: ['profile', 'project', 'lens', 'machine'], agents: ['profile'] }[part]!;
    const q = params(query, allowed);
    if (!isProfile(q.profile)) throw failure(400, text.profile);
    if (q.project !== undefined && !isProject(q.project)) throw failure(400, text.project);
    if (part === 'project' && q.project === undefined) throw failure(400, text.project);
    if (q.lens !== undefined && !lenses.includes(q.lens as DashboardLens)) throw failure(400, text.lens);
    const lens = (q.lens ?? 'ops') as DashboardLens;
    if (part === 'active' && !statuses.includes(q.status as DashboardStatus)) throw failure(400, text.status);
    if (q.bundle !== undefined && !bundleName.test(q.bundle)) throw failure(400, text.bundle);
    if (q.cursor !== undefined && !pfCursor.test(q.cursor)) throw failure(400, text.cursor);
    if ((part === 'item' || part === 'progress') && !validWorkItem(q.wi)) throw failure(400, text.workItem);
    if (q.machine !== undefined && !machineId.test(q.machine)) throw failure(400, text.machine);
    if (part === 'active' && q.status === 'running' && q.cursor !== undefined) throw failure(400, text.cursor);
    verify();
    const found = await target(q.profile, verify);
    let body: Data;
    if (part === 'active') {
      body = await active(found, { status: q.status as DashboardStatus, project: q.project ?? '', bundle: q.bundle ?? '', lens,
        ...(q.cursor !== undefined ? { cursor: q.cursor } : {}) }, verify);
    } else if (part === 'item') body = await item(found, q.wi!, verify);
    else if (part === 'progress') body = await progress(found, q.wi!, verify);
    else if (part === 'project') body = await project(found, q.project!, verify);
    else if (part === 'machines') body = await machines(found, verify);
    else if (part === 'live') body = await liveView(found, { project: q.project ?? '', lens, machine: q.machine ?? '' }, verify);
    else if (part === 'agents') body = await agents(found, verify);
    else body = await overview(found, q.project ?? '', lens, verify);
    verify();
    return body;
  };
}
