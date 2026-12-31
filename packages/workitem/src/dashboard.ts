import { object as record, validWorkItem, type Service } from '@polyforge/contract';
import type { api, DashboardAgents } from '@polyforge/contract/host';
import { keptReads } from '@polyforge/hub';
import { hubRows, count, whoamiOf, type DefaultHub } from '@polyforge/hub/host';
import type {
  DashboardGap, DashboardIssue, DashboardItem, DashboardLens, DashboardLive, DashboardLiveJob,
  DashboardLiveMachine, DashboardMachine, DashboardMachines, DashboardSlots, ProjectsMe, Row, RowLive, WorkJira,
} from '@polyforge/contract';
import { isProfile, isProject } from '@polyforge/workspace';
import { type Data, type ReadAt, type WorkReads } from './service.ts';
import { failure, line } from '@polyforge/kernel';
import { failureReport, pfStatus, PfRefusal, readFailure, type ReadFailure } from '@polyforge/contract/host';
import { cappedText, moment, precedes, slugProject, waitingFor as waitingForOf, workRow } from './work-items.ts';

export interface DashboardSource extends Pick<WorkReads, 'queue' | 'show' | 'status'> {
  registry(): Promise<Data>;
  whoami(at: ReadAt): Promise<unknown>;
  machines(at: ReadAt): Promise<unknown>;
  users(at: ReadAt): Promise<unknown>;
  live(at: ReadAt, input: { project: string; mine: string; machine: string }): Promise<api.FleetLive | PfRefusal>;
  agents(at: ReadAt): Promise<Agents | PfRefusal>;
}

type Agents = { agents: api.AgentEntry[]; more: boolean };
type HeldStatus = 'running' | 'paused';

type DashboardInput = {
  part: 'item' | 'machines' | 'live' | 'agents';
  query: URLSearchParams;
  verify: Verify;
};

const wideLimit = 200;
const keptMs = 10_000;
const whoamiKeptMs = 5 * 60_000;
const listTimeoutMs = 30_000;
const readTimeoutMs = 15_000;
const contentCap = 256 * 1024;
const machineId = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;
const lenses: readonly DashboardLens[] = ['ops', 'mine'];
const statusWhere: Record<HeldStatus, string> = { running: '运行中的工单', paused: '暂停的工单' };

const text = {
  query: '查询参数无效。',
  profile: '请指定有效的 AIHub。',
  unknownProfile: '未找到此 AIHub。',
  project: '项目名称无效。',
  lens: '视角无效。',
  workItem: '工单 ID 无效。',
  registry: '无法读取 AIHub 列表。',
  inactive: (state: string) => `此 AIHub 当前不可用：${state}。`,
  keyRejected: 'AIHub 拒绝了此主机保存的密钥。',
  unreadable: '无法读取此 AIHub 的工单。',
  itemMissing: '未找到此工单，或此 AIHub 的密钥无权读取它。',
  itemUnavailable: '无法读取此工单。',
  agentsUnavailable: '无法读取此 AIHub 的 Agent 名单。',
  machine: '机器 ID 无效。',
} as const;

type Read<T> = { value: T; failure?: undefined } | { value?: undefined; failure: ReadFailure };
type Listed = { rows: Row[]; next: string };
type LocalJob = { id: string; slug: string; project: string };
type Verify = () => void;

type Target = { profile: string; issue?: DashboardIssue };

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

export function createDashboardService({ source, cwd, builtin, now = Date.now, machinesRevision }: {
  source: DashboardSource; cwd: string; builtin?: () => Promise<DefaultHub>; now?: () => number; machinesRevision?: (profile: string) => number;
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

  const wideRead = (profile: string, status: HeldStatus, full: boolean) =>
    shared(['queue', profile, status, full], keptMs, async (): Promise<Read<Listed>> => {
      const result = await source.queue(at(profile, listTimeoutMs), {
        readable: true, summary: !full, status, bundle: '', limit: wideLimit, after: '',
      });
      const raw = result instanceof PfRefusal ? undefined : record(result) as { items: ItemRow[] | null; next_cursor?: string } | undefined;
      if (raw) return { value: { rows: (raw.items ?? []).flatMap(row => rowOf(row) ?? []), next: raw.next_cursor ?? '' } };
      return { failure: readFailure(statusWhere[status], '读取工单列表', 'queue', at(profile), listTimeoutMs, result, '工单列表（items）') };
    });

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
      const [running, paused, live, names] = await Promise.all([wideRead(profile, 'running', false), wideRead(profile, 'paused', false),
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
    const [running, paused] = await Promise.all([wideRead(profile, 'running', true), wideRead(profile, 'paused', true)]);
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
    const allowed = { item: ['profile', 'wi'], machines: ['profile'], live: ['profile', 'project', 'lens', 'machine'], agents: ['profile'] }[part]!;
    const q = params(query, allowed);
    if (!isProfile(q.profile)) throw failure(400, text.profile);
    if (q.project !== undefined && !isProject(q.project)) throw failure(400, text.project);
    if (q.lens !== undefined && !lenses.includes(q.lens as DashboardLens)) throw failure(400, text.lens);
    const lens = (q.lens ?? 'ops') as DashboardLens;
    if (part === 'item' && !validWorkItem(q.wi)) throw failure(400, text.workItem);
    if (q.machine !== undefined && !machineId.test(q.machine)) throw failure(400, text.machine);
    verify();
    const found = await target(q.profile, verify);
    let body: Data;
    if (part === 'item') body = await item(found, q.wi!, verify);
    else if (part === 'machines') body = await machines(found, verify);
    else if (part === 'live') body = await liveView(found, { project: q.project ?? '', lens, machine: q.machine ?? '' }, verify);
    else body = await agents(found, verify);
    verify();
    return body;
  };
}
