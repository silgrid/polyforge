import { machinesList, projectsGet, projectsList } from '@polyforge/pf-cli/verbs/admin';
import { opsStatus } from '@polyforge/pf-cli/verbs/exec';
import { fileShow } from '@polyforge/pf-cli/verbs/file';
import { fleetLive } from '@polyforge/pf-cli/verbs/fleet';
import { queue } from '@polyforge/pf-cli/verbs/queue';
import { watchOnce } from '@polyforge/pf-cli/verbs/watch';
import type { OpContext } from '@polyforge/pf-cli/kernel';
import { protocol, type api } from '@polyforge/pf-core/contract';
import { cellRows, count, readRegistry } from './cells.ts';
import type {
  AttentionReason, AttentionRow, DashboardActive, DashboardGap, DashboardIssue, DashboardItem, DashboardLens, DashboardLive, DashboardLiveJob,
  DashboardLiveMachine, DashboardMachine, DashboardMachines, DashboardOverview, DashboardProject, DashboardProjectCounts, DashboardProjectDetail,
  DashboardSlots, DashboardStatus, ProjectsMe, Row, RowLive,
} from '@polyforge/shared';
import { isProfile, isProject, scopePairs } from './data-scope.ts';
import type { DefaultCell } from './host-aihub.ts';
import { HttpError, json, record } from './http.ts';
import type { Data } from './http.ts';
import { projectOf, readWhoami, whoamiOf } from './projects.ts';
import { failureReport, jsonOf, pfHttpError, PfRefusal, readFailure, settled, wire } from './station-pf.ts';
import type { Pf, ReadFailure } from './station-pf.ts';
import { cappedText, line, moment, slugProject, watchElsewhere, watchNote, watchStatus, workRow } from './work-items.ts';
import type { Pair, RouteHandler, WorkspaceScope } from './workspace-index.ts';

// The left rail's AIHub page (AIHub 大盘, polyforge#286 dev.30, design v2 §13; README「AIHub 大盘」; shapes in
// @polyforge/shared dashboard.ts): one AIHub — a Cell of the host's registry — and every project the host's key for it may read,
// read only through the station's pf in process, in the workstation root. AIHub filters by the key; the workspace
// mapping only names a project's bound workspaces. Every route is a GET and changes nothing. Each pf read is shared
// while it runs and its answer kept a while (10 s; whoami 5 min, the project list 2 min), so several open pages cost one
// call; a failed read is not kept, and no shared read carries a request's abort. Reach: the host login only — a step or
// task agent's process has none.
//
// dev.31 (FLEET): what runs where — a row's step, round, harness, model, its rate-limit backoff and its waiting question
// — is AIHub's live view (`pf fleet live`, every reporting host's heartbeat summary), one read every 10 s at most shared
// by every route, and GET /api/dashboard/live hands it to the page whole. An AIHub that predates the view leaves those
// parts empty (`live: 'unsupported'`); nothing else is read in their place.

const pageSize = 25;
/** pf queue's largest --limit: a count reads at most this many work items of one status. */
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
const workItemId = /^wi_[A-Za-z0-9]{1,64}$/;
/** a machine id as a heartbeat names it (the station's hostname default, an explicit [daemon] machine_id) */
const machineId = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;
const bundleName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** pf's next_cursor (base64url; never a leading dash) */
const pfCursor = /^[A-Za-z0-9_][A-Za-z0-9_=-]{0,511}$/;
const statuses: readonly DashboardStatus[] = ['running', 'paused', 'blocked', 'queued'];
const lenses: readonly DashboardLens[] = ['ops', 'mine'];
const reasonOrder: readonly AttentionReason[] = ['awaiting', 'stale', 'blocked', 'throttled', 'awaitingElsewhere', 'paused'];
const statusWhere: Record<DashboardStatus, string> = { running: '运行中的工单', paused: '暂停的工单', blocked: '受阻的工单', queued: '排队的工单' };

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
  stopped: '内置 AIHub 未运行。',
  keyRejected: 'AIHub 拒绝了此主机保存的密钥。',
  unsupported: '此 AIHub 版本过旧，不支持大盘，请联系 AIHub 管理员升级。',
  mineUnsupported: '此 AIHub 版本过旧，不支持「只看我的」，请切换到运维视角，或联系 AIHub 管理员升级。',
  unreadable: '无法读取此 AIHub 的工单。',
  itemMissing: '未找到此工单，或此 AIHub 的密钥无权读取它。',
  itemUnavailable: '无法读取此工单。',
  projectMissing: '项目不存在，或此 AIHub 的密钥无权读取它。',
  projectUnavailable: '无法读取此项目。',
  watchUnavailable: '无法读取工单运行状态。',
  machinesUnavailable: '无法读取机器列表。',
  machine: '机器 ID 无效。',
} as const;

/** The built-in AIHub's states in which nothing answers for the default Cell. */
const builtinDown = new Set(['stopped', 'disabled', 'starting', 'failed']);

/** One read's outcome: its value, or why it failed (pf's refusal, or an answer without what the read needs). */
type Read<T> = { value: T; failure?: undefined } | { value?: undefined; failure: ReadFailure };
/** One list read: its rows, and AIHub's cursor of the page after it ('' at the list's end). */
type Listed = { rows: Row[]; next: string };
/** One `pf queue` read; `mine`: AIHub's own filter by the key's user (`--mine any`, lens=mine). */
type ListQuery = { status: DashboardStatus | ''; project: string; bundle: string; summary: boolean; limit: number; after: string; mine: boolean };
type LocalJob = { id: string; slug: string; project: string; awaiting?: true };
/** AIHub's live view, or `unsupported`: an AIHub before it (`/fleet/live` answers CORE-404). */
type LiveView = { unsupported: true; live?: undefined } | { unsupported?: undefined; live: api.FleetLive };
/** The live view by work item and machine; `versions`: the machines' versions, when the key may read the machine list. */
type LiveIndex = { jobs: Map<string, DashboardLiveJob>; machines: Set<string>; versions?: Map<string, string> };
type Verify = () => void;

/** A Cell ready to read, or why it is not (`issue`). */
type Target = { profile: string; issue?: DashboardIssue };

/**
 * The reads kept by key: one in flight is shared, one that answered is reused until `ttl` after it answered; a failure is
 * forgotten once it settled. Expired entries leave at the next read.
 */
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

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

/** One work item row of AIHub (a full row or a summary row) as the dashboard shows it; undefined for a malformed one. */
function rowOf(value: unknown): Row | undefined {
  const raw = record(value);
  const project = raw?.project;
  if (!raw || !isProject(project)) return;
  const base = workRow(raw, { profile: '', project });
  if (!base) return;
  const priority = line(raw.priority, 32);
  const reporter = line(raw.reporter, 128);
  const assignee = line(raw.assignee, 128);
  const machine = line(raw.session_machine, 128);
  const startedAt = moment(raw.session_started_at);
  const waitingFor = Array.isArray(raw.waiting_for) ? raw.waiting_for.slice(0, 50).flatMap(entry => {
    const blocker = record(entry);
    const slug = line(blocker?.slug, 200);
    const status = line(blocker?.status, 64);
    const via = line(blocker?.via, 32);
    return slug && status ? [{ slug, status, ...(via ? { via } : {}) }] : [];
  }) : [];
  const lock = record(raw.landing_lock);
  const lockState = line(lock?.state, 64);
  const positions = Array.isArray(lock?.keys) ? lock.keys.slice(0, 20).flatMap(entry => {
    const key = record(entry);
    const repo = line(key?.repo, 512);
    const branch = line(key?.branch, 256);
    const position = count(key?.position);
    return repo && branch && position ? [{ repo, branch, position }] : [];
  }) : [];
  return {
    id: base.id, slug: base.slug, project, goal: base.goal, status: base.status, ...(base.bundle_name ? { bundle: base.bundle_name } : {}),
    ...(priority ? { priority } : {}), ...(base.createdAt ? { createdAt: base.createdAt } : {}), ...(base.updatedAt ? { updatedAt: base.updatedAt } : {}),
    ...(reporter ? { reporter } : {}), ...(assignee ? { assignee } : {}), ...(machine ? { machine } : {}), ...(startedAt ? { startedAt } : {}),
    ...(waitingFor.length ? { waitingFor } : {}), ...(lockState ? { landingLock: { state: lockState, positions } } : {}),
    ...(base.childCount ? { childCount: base.childCount } : {}),
  };
}

/** One job of AIHub's live view as the page reads it; undefined for a malformed one. */
function liveJobOf(value: api.FleetLiveJob, machine: string): DashboardLiveJob | undefined {
  const raw = record(value);
  const project = raw?.project;
  const wi = raw?.wi;
  const state = line(raw?.state, 32);
  if (!raw || !matches(wi, workItemId) || !isProject(project) || !state) return;
  const slug = line(raw.slug, 200) ?? wi;
  const round = count(raw.round) ?? 0;
  const question = line(record(raw.question)?.summary, 800);
  const effort = line(raw.effort, 16);
  return { wi, slug, project, machine, state, step: line(raw.step, 128) ?? '', round, harness: line(raw.harness, 32) ?? '',
    model: line(raw.model, 128) ?? '', stepStartedAt: moment(raw.step_started_at) ?? '', throttled: raw.throttled === true,
    ...(effort ? { effort } : {}), ...(question ? { question } : {}) };
}

/** A live summary's slots in the page's names; undefined when absent or malformed. */
function slotsOf(value: unknown): DashboardSlots | undefined {
  const raw = record(value);
  const [busy, max, pending, tasksBusy, tasksMax] = [raw?.busy, raw?.max, raw?.pending, raw?.tasks_busy, raw?.tasks_max].map(count);
  return busy === undefined || max === undefined || pending === undefined || tasksBusy === undefined || tasksMax === undefined ? undefined
    : { busy, max, pending, tasksBusy, tasksMax };
}

/** AIHub's live view as the page reads it: its machines (an admin's: with operator, slots and drain) and their jobs. */
function liveOf(live: api.FleetLive): { machines: DashboardLiveMachine[]; jobs: DashboardLiveJob[] } {
  const machines: DashboardLiveMachine[] = [];
  const jobs: DashboardLiveJob[] = [];
  for (const value of Array.isArray(live.machines) ? live.machines : []) {
    const raw = record(value);
    const id = raw?.machine_id;
    if (!raw || !matches(id, machineId)) continue;
    const operator = line(raw.operator_id, 128);
    const slots = slotsOf(raw.slots);
    const drain = line(raw.drain, 32);
    machines.push({ id, ageSeconds: count(raw.age_seconds) ?? 0, stale: raw.stale === true, ...(operator ? { operator } : {}),
      ...(slots ? { slots } : {}), ...(slots ? { drain: drain ?? '' } : {}) });
    for (const job of Array.isArray(raw.jobs) ? raw.jobs : []) {
      const parsed = liveJobOf(job as api.FleetLiveJob, id);
      if (parsed) jobs.push(parsed);
    }
  }
  return { machines, jobs };
}

/** The live view by work item and by machine (undefined: none to show — the read failed or the AIHub predates it). */
function liveIndex(view: Read<LiveView> | undefined, versions?: Map<string, string>): LiveIndex | undefined {
  if (!view?.value?.live) return;
  const { machines, jobs } = liveOf(view.value.live);
  return { jobs: new Map(jobs.map(job => [job.wi, job])), machines: new Set(machines.map(machine => machine.id)), ...(versions ? { versions } : {}) };
}

/** A live job's face on its row. */
const rowLive = ({ wi: _w, slug: _s, project: _p, machine: _m, ...live }: DashboardLiveJob): RowLive => live;

/**
 * A row with what this host and the live view know of it: `local` for a job of this host's engine (`awaiting` while it
 * waits for the owner), `live` for a job a host reports, `unreported` for a running row whose machine sends no summary.
 */
const withJobs = (local: Map<string, LocalJob>, live: LiveIndex | undefined) => <T extends Row>(row: T): T => {
  const job = local.get(row.id);
  const reported = live?.jobs.get(row.id);
  const silent = live && !reported && row.status === 'running' && row.machine && !live.machines.has(row.machine);
  const version = silent ? live.versions?.get(row.machine!) : undefined;
  return {
    ...row, ...(job ? { local: job.awaiting ? { awaiting: true as const } : {} } : {}), ...(reported ? { live: rowLive(reported) } : {}),
    ...(silent ? { unreported: version ? { version } : {} } : {}),
  };
};

/** AIHub's order: created_at DESC, id DESC. */
function precedes(a: readonly [string, string], b: readonly [string, string]): boolean {
  return a[0] !== b[0] ? a[0] > b[0] : a[1] > b[1];
}
const placeOf = (row: Row): [string, string] => [row.createdAt ?? '', row.id];

/** p (0–1) of the values by nearest rank: the ⌈p·n⌉-th smallest. */
function nearestRank(sorted: readonly number[], p: number): number {
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

/** The query parameters of a route: only `allowed`, each once; else 400. */
function params(query: URLSearchParams, allowed: readonly string[]): Record<string, string | undefined> {
  for (const key of query.keys()) {
    if (!allowed.includes(key) || query.getAll(key).length !== 1) throw new HttpError(400, text.query);
  }
  return Object.fromEntries(allowed.map(key => [key, query.get(key) ?? undefined]));
}

/** The failed parts of an answer whose other parts were read: which ones, why, and 「复制详情」. */
function gapOf(failures: readonly ReadFailure[]): DashboardGap {
  if (!failures.length) return {};
  const parts = [...new Set(failures.map(failure => failure.where))];
  return { unavailable: `无法读取${parts.join('、')}。`, ...failureReport(failures, '大盘有部分内容读取失败：', 'dashboard') };
}

/** pf's refusal of a `--mine` read whose answer does not echo it: an AIHub before dev.31 (it ignores `mine=`). */
const mineIgnored = (failure: ReadFailure) => failure.op === 'queue' && !failure.refusal?.code && Boolean(failure.refusal?.detail.startsWith('queue --mine:'));

/**
 * Why nothing could be read, when one of the failures says so of the whole AIHub: a refused key (any *-401) or an
 * AIHub that predates the summary list, whoami or the `mine` filter (只看我的). With `whole`, any failure is an issue
 * (`unavailable` otherwise).
 */
function issueOf(failures: readonly ReadFailure[], whole: boolean): DashboardIssue | undefined {
  if (!failures.length) return;
  const rejected = failures.find(failure => /^[A-Z]+-401$/.test(failure.refusal?.code ?? ''));
  const old = failures.find(failure => (failure.op === 'whoami' && failure.refusal?.code === 'HTTP-404') ||
    (failure.op === 'queue' && failure.refusal?.code === 'CORE-404' && failure.refusal.detail.startsWith('queue --summary:')) || mineIgnored(failure));
  if (!rejected && !old && !whole) return;
  const { reason, detail } = failureReport(failures, '大盘读取失败：', 'dashboard');
  const named = rejected ?? old ?? failures.find(failure => failure.refusal?.code);
  const code = named?.refusal?.code;
  return {
    reason: rejected ? 'keyRejected' : old ? (mineIgnored(old) ? 'mineUnsupported' : 'unsupported') : 'unavailable',
    error: rejected ? text.keyRejected : old ? (mineIgnored(old) ? text.mineUnsupported : text.unsupported)
      : `${text.unreadable}${reason ? `（${reason.replace(/。$/, '')}）` : ''}`,
    ...(code ? { code } : {}), ...(detail ? { detail } : {}),
  };
}

/** The one failure of a single read as the route's error: its sentence at the U4 status, with pf's cause beside it. */
function readError(failure: ReadFailure, message: string): HttpError {
  const { reason, detail } = failureReport([failure], message, 'dashboard');
  const extra = { ...(reason ? { reason } : {}), ...(detail ? { detail } : {}) };
  return failure.refusal ? pfHttpError(failure.refusal, message, { extra }) : new HttpError(502, message, extra);
}

/**
 * The dashboard routes. `cwd`: the workstation root, where pf runs; `scope`: the workspace registry (a project's bound
 * workspaces); `builtin`: the default Cell's identity and the built-in AIHub's state (host-aihub.ts); `now`: the clock
 * (readAt, the queue wait, the kept reads).
 */
export function createDashboardRoute({ pf, cwd, scope, builtin, now = () => Date.now() }: {
  pf: Pf; cwd: string; scope: WorkspaceScope; builtin?: () => Promise<DefaultCell>; now?: () => number;
}): RouteHandler {
  const shared = keptReads(now);

  /** One pf op of the Cell `profile` in the workstation root: its value, or its refusal. */
  const call = <R>(op: string, profile: string, body: (ctx: OpContext) => Promise<R>, timeoutMs: number) =>
    settled(pf.cell(op, { profile, cwd }, body, { timeoutMs }));
  const at = (profile: string) => ({ profile, cwd });

  /** The registry's Cell `profile`: 404 when the host has none of that name; `issue` when it cannot be read now. */
  async function target(profile: string, verify: Verify): Promise<Target> {
    const listed = await shared(['cell list'], keptMs, async () => {
      try { return { value: await readRegistry(pf, cwd) }; } catch (error) {
        return { failure: readFailure('AIHub 列表', '读取 AIHub 列表', 'cell list', { cwd }, keptMs, error, 'AIHub 列表（profiles）') };
      }
    });
    const defaultCell = profile === 'default' && builtin ? await builtin() : undefined;
    verify();
    if (listed.failure) throw new HttpError(503, text.registry);
    const row = cellRows(listed.value)?.find(entry => entry.profile === profile);
    if (!row || defaultCell?.identity === 'placeholder') throw new HttpError(404, text.unknownProfile);
    if (defaultCell?.identity === 'builtin' && builtinDown.has(defaultCell.state)) {
      return { profile, issue: { reason: 'stopped', error: text.stopped } };
    }
    if (row.state !== 'serving' && row.state !== 'degraded') return { profile, issue: { reason: 'inactive', error: text.inactive(row.state) } };
    return { profile };
  }

  /** Who the Cell's key is (`pf whoami`). */
  const whoamiRead = (profile: string) => shared(['whoami', profile], whoamiKeptMs, async (): Promise<Read<ProjectsMe>> => {
    const result = await readWhoami(pf, at(profile), readTimeoutMs);
    const who = whoamiOf(result);
    return 'me' in who ? { value: who.me } : { failure: readFailure('账号', '读取账号', 'whoami', at(profile), readTimeoutMs, result, '账号（id）') };
  });

  /** The readable projects, deactivated ones too (`pf projects list --show-deactivated`): AIHub's rows. */
  const projectsRead = (profile: string) => shared(['projects list', profile], projectsKeptMs, async (): Promise<Read<unknown[]>> => {
    const result = await call('projects list', profile, async ctx => jsonOf(await projectsList(ctx, { showDeactivated: true })), listTimeoutMs);
    const items = result instanceof PfRefusal ? undefined : record(result)?.items;
    return Array.isArray(items) ? { value: items }
      : { failure: readFailure('项目列表', '读取项目列表', 'projects list', at(profile), listTimeoutMs, result, '项目列表（items）') };
  });

  /** One page of `pf queue`: every readable project (--readable) or the one named (--project); with `mine`, `--mine any`. */
  const listRead = (profile: string, q: ListQuery, where: string) => shared(['queue', profile, q], keptMs, async (): Promise<Read<Listed>> => {
    const result = await call('queue', profile, async ctx => jsonOf(await queue(ctx, {
      ...(q.project ? { project: q.project } : { readable: true }), summary: q.summary, status: q.status, bundle: q.bundle, limit: q.limit, after: q.after,
      ...(q.mine ? { mine: 'any' } : {}),
    })), listTimeoutMs);
    const raw = result instanceof PfRefusal ? undefined : record(result);
    // AIHub's Go slice can be null for an empty result, with total 0
    const items = raw?.items === null && raw.total === 0 ? [] : raw?.items;
    const next = raw?.next_cursor ?? '';
    if (Array.isArray(items) && (next === '' || matches(next, pfCursor))) {
      const seen = new Set<string>();
      const rows = items.flatMap(value => {
        const row = rowOf(value);
        if (!row || seen.has(row.id)) return [];
        seen.add(row.id);
        return [row];
      });
      return { value: { rows, next } };
    }
    return { failure: readFailure(where, '读取工单列表', 'queue', at(profile), listTimeoutMs, result,
      Array.isArray(items) ? '翻页游标（next_cursor）' : '工单列表（items）') };
  });

  /** The status's work items as a count reads them: at most wideLimit, summary rows unless `full`; with `mine`, mine only. */
  const wideRead = (profile: string, status: DashboardStatus, project: string, bundle: string, full: boolean, mine = false) =>
    listRead(profile, { status, project, bundle, summary: !full, limit: wideLimit, after: '', mine }, statusWhere[status]);

  /**
   * This host's engine's jobs of the Cell (`pf ops status`): which wait for the owner's answer (its status row's
   * needs_input). What each runs is the live view's, not a watch per job.
   */
  const localRead = (profile: string) => shared(['local', profile], keptMs, async (): Promise<Read<LocalJob[]>> => {
    const result = await call('ops status', profile, async ctx => jsonOf(await opsStatus(ctx)), readTimeoutMs);
    const ops = result instanceof PfRefusal ? undefined : record(result);
    if (!record(ops?.queue) || !Array.isArray(ops?.jobs)) {
      return { failure: readFailure('本机运行状态', '读取运行状态', 'ops status', at(profile), readTimeoutMs, result, '运行队列（queue 与 jobs）') };
    }
    const seen = new Set<string>();
    const jobs = ops.jobs.flatMap(value => {
      const job = record(value);
      const project = slugProject(job?.slug);
      if (!job || !matches(job.work_item_id, workItemId) || !project || seen.has(job.work_item_id) ||
          (job.profile !== undefined && job.profile !== profile)) return [];
      seen.add(job.work_item_id);
      return [{ id: job.work_item_id, slug: job.slug as string, project, ...(job.needs_input === true ? { awaiting: true as const } : {}) }];
    }).slice(0, wideLimit);
    return { value: jobs };
  });

  /** AIHub's live view of the fleet (`pf fleet live`): with lens=mine its own filter (mine=any); `unsupported` before it. */
  const liveRead = (profile: string, project: string, lens: DashboardLens, machine = '') =>
    shared(['fleet live', profile, project, lens, machine], keptMs, async (): Promise<Read<LiveView>> => {
      const result = await call('fleet live', profile, async ctx => (await fleetLive(ctx, { project, mine: lens === 'mine' ? 'any' : '', machine })).live,
        readTimeoutMs);
      if (result instanceof PfRefusal) {
        // an AIHub before the live view: its parts stay empty, nothing is read in their place
        if (result.code === 'CORE-404' && result.detail.startsWith('fleet live:')) return { value: { unsupported: true } };
        return { failure: readFailure('机群实时数据', '读取机群实时数据', 'fleet live', at(profile), readTimeoutMs, result, '机群实时数据') };
      }
      return { value: { live: result } };
    });

  /** The AIHub's machines (`pf machines list`, an admin's read); `forbidden` when the key may not read them (AUTH-403). */
  const machinesRead = (profile: string) => shared(['machines list', profile], keptMs, async (): Promise<Read<Data>> => {
    const result = await call('machines list', profile, async ctx => jsonOf(await machinesList(ctx)), readTimeoutMs);
    const doc = result instanceof PfRefusal ? undefined : record(result);
    return Array.isArray(doc?.machines) ? { value: doc }
      : { failure: readFailure('机器列表', '读取机器列表', 'machines list', at(profile), readTimeoutMs, result, '机器列表（machines）') };
  });

  /** One work item's full row (`pf file show`). */
  const itemRead = (profile: string, wi: string) => shared(['file show', profile, wi], keptMs, async (): Promise<Read<Data>> => {
    const result = await call('file show', profile, async ctx => jsonOf((await fileShow(ctx, { ref: wi, deps: false })).wi), readTimeoutMs);
    const value = result instanceof PfRefusal ? undefined : record(result);
    return value?.id === wi ? { value } : { failure: readFailure('工单', '读取工单', 'file show', at(profile), readTimeoutMs, result, '此工单的记录（id）') };
  });

  /**
   * Per project, the paths of the host's workspaces that map it on this AIHub (every registered workspace's pairs, kept
   * like a pf read); none when the registry cannot be read: a missing binding only hides 「本机已绑定」.
   */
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

  /** The machines' versions by id, when the key may read the machine list (an admin's unscoped key). */
  async function versionsOf(profile: string, who: Read<ProjectsMe>): Promise<Map<string, string> | undefined> {
    if (!who.value?.admin || who.value.projectScope) return;
    const listed = await machinesRead(profile);
    if (!Array.isArray(listed.value?.machines)) return;
    const versions = new Map<string, string>();
    for (const value of listed.value.machines) {
      const machine = record(value);
      const id = line(machine?.id, 128);
      const version = line(machine?.runtime_version, 128);
      if (id && version) versions.set(id, version);
    }
    return versions;
  }

  async function overview(target: Target, project: string, lens: DashboardLens, verify: Verify): Promise<DashboardOverview> {
    const { profile } = target;
    const readAt = new Date(now()).toISOString();
    const empty = { profile, lens, readAt, byProject: {}, attention: [], attentionTotal: 0 };
    const nullCounts = { running: null, paused: null, blocked: null, queued: null, awaitingElsewhere: null, throttled: null, capped: [] };
    if (target.issue) return { ...empty, issue: target.issue, counts: { ...nullCounts, awaitingLocal: null } };
    const whoRead = whoamiRead(profile);
    // lens=mine: AIHub's own filter (mine=any) on the same summary reads and the live view
    const [who, listed, bound, local, lists, machines, live] = await Promise.all([whoRead, projectsRead(profile), boundOf(profile), localRead(profile),
      Promise.all(statuses.map(status => wideRead(profile, status, project, '', false, lens === 'mine'))),
      whoRead.then(who => who.value?.admin && !who.value.projectScope ? machinesRead(profile) : undefined), liveRead(profile, project, lens)]);
    verify();
    const me = who.value;
    const failures = [who, listed, local, ...lists, machines, live].flatMap(outcome =>
      outcome?.failure && !(outcome.failure.op === 'machines list' && outcome.failure.refusal?.code === 'AUTH-403') ? [outcome.failure] : []);
    const localJobs = (local.value ?? []).filter(job => !project || job.project === project);
    const awaitingLocal = local.value ? localJobs.filter(job => job.awaiting).length : null;
    const issue = issueOf(failures, lists.every(list => list.failure));
    if (issue) return { ...empty, issue, counts: { ...nullCounts, awaitingLocal } };
    const liveIdx = liveIndex(live);
    const localAwaiting = new Set(localJobs.flatMap(job => job.awaiting ? [job.id] : []));
    const liveJobs = liveIdx ? [...liveIdx.jobs.values()] : undefined;

    const byStatus = new Map<DashboardStatus, Row[]>();
    const capped: DashboardStatus[] = [];
    statuses.forEach((status, index) => {
      const value = lists[index]!.value;
      if (!value) return;
      byStatus.set(status, value.rows.filter(row => status !== 'queued' || row.bundle));
      if (value.next) capped.push(status);
    });
    const sized = (status: DashboardStatus) => byStatus.get(status)?.length ?? null;
    const counts: DashboardOverview['counts'] = { running: sized('running'), paused: sized('paused'), blocked: sized('blocked'),
      queued: sized('queued'), awaitingLocal,
      awaitingElsewhere: liveJobs ? liveJobs.filter(job => job.question !== undefined && !localAwaiting.has(job.wi)).length : null,
      throttled: liveJobs ? liveJobs.filter(job => job.throttled).length : null, capped };
    // an admin's unscoped key: the slots of the machines reporting fresh summaries, and what stale ones still hold
    const liveMachines = live.value?.live?.admin_view ? liveOf(live.value.live).machines : undefined;
    const slots = liveMachines ? liveMachines.reduce((sum, machine) => machine.stale
      ? { ...sum, staleJobs: sum.staleJobs + (liveJobs ?? []).filter(job => job.machine === machine.id).length }
      : { ...sum, busy: sum.busy + (machine.slots?.busy ?? 0), max: sum.max + (machine.slots?.max ?? 0) }, { busy: 0, max: 0, staleJobs: 0 }) : undefined;

    const clock = now();
    const waits = (byStatus.get('queued') ?? []).flatMap(row => row.updatedAt ? [Math.max(0, (clock - Date.parse(row.updatedAt)) / 1000)] : [])
      .sort((a, b) => a - b);
    const queueWait = waits.length ? { p50: Math.floor(nearestRank(waits, 0.5)), p95: Math.floor(nearestRank(waits, 0.95)) } : undefined;

    const byProject: Record<string, DashboardProjectCounts> = {};
    for (const [status, rows] of byStatus) {
      for (const row of rows) {
        const entry = byProject[row.project] ??= { running: 0, paused: 0, blocked: 0, queued: 0 };
        entry[status] = (entry[status] ?? 0) + 1;
      }
    }

    const staleMachines = Array.isArray(machines?.value?.machines) ? machines.value.machines.flatMap(value => {
      const machine = record(value);
      const id = line(machine?.id, 128);
      if (!machine || !id || machine.stale !== true) return [];
      return [{ id, items: Array.isArray(machine.live_wi_ids) ? machine.live_wi_ids.filter(item => matches(item, workItemId)) : [] }];
    }) : undefined;
    const stale = staleMachines ? { machines: staleMachines.map(machine => machine.id), items: [...new Set(staleMachines.flatMap(machine => machine.items))] }
      : undefined;

    const localById = new Map(localJobs.map(job => [job.id, job]));
    const localized = withJobs(localById, liveIdx);
    const attention = attentionRows(byStatus, localJobs, new Set(stale?.items ?? []), liveJobs ?? []).map(localized);
    const recent = lens === 'mine' ? [...byStatus.get('running') ?? [], ...byStatus.get('paused') ?? [], ...byStatus.get('blocked') ?? []]
      .sort((a, b) => {
        const [x, y] = [a.startedAt ?? a.updatedAt ?? '', b.startedAt ?? b.updatedAt ?? ''];
        return x !== y ? (x > y ? -1 : 1) : (a.id > b.id ? -1 : 1);
      }).slice(0, recentMine).map(localized) : undefined;

    const projects = listed.value?.flatMap(value => projectRow(value, me, bound) ?? []).sort((a, b) =>
      a.status !== b.status ? (a.status === 'active' ? -1 : 1) : a.name.localeCompare(b.name));
    return {
      profile, lens, readAt, ...(me ? { me } : {}), ...(projects ? { projects } : {}), counts, ...(slots ? { slots } : {}),
      ...(live.value?.unsupported ? { live: 'unsupported' as const } : {}), ...(lens === 'ops' && queueWait ? { queueWait } : {}),
      ...(stale ? { stale } : {}), byProject, attention: attention.slice(0, attentionShown), attentionTotal: attention.length,
      ...(recent ? { recent } : {}), ...gapOf(failures),
    };
  }

  /**
   * The work items that need attention, once each with every reason, the most urgent first: a local job waiting for an
   * answer, held by a stale machine, blocked, rate-limited, another machine's job waiting for an answer, paused; rows of
   * the same first reason by updated_at, the oldest first.
   */
  function attentionRows(byStatus: Map<DashboardStatus, Row[]>, local: readonly LocalJob[], staleItems: Set<string>,
    live: readonly DashboardLiveJob[]): AttentionRow[] {
    const unfinished = new Map<string, Row>();
    for (const status of ['running', 'paused', 'blocked'] as const) for (const row of byStatus.get(status) ?? []) unfinished.set(row.id, row);
    const found = new Map<string, { row: Row; reasons: Set<AttentionReason> }>();
    const add = (row: Row, reason: AttentionReason) => {
      const entry = found.get(row.id) ?? { row, reasons: new Set<AttentionReason>() };
      entry.reasons.add(reason);
      found.set(row.id, entry);
    };
    // a job this host runs that waits for an answer is the owner's, read or not (a list stops at wideLimit)
    for (const job of local) {
      if (job.awaiting) add(unfinished.get(job.id) ?? { id: job.id, slug: job.slug, project: job.project, goal: '', status: 'running' }, 'awaiting');
    }
    // a job a host reports: rate-limited, or waiting for an answer on another machine (read or not, like a local one)
    const localAwaiting = new Set(local.flatMap(job => job.awaiting ? [job.id] : []));
    for (const job of live) {
      const row = unfinished.get(job.wi) ?? { id: job.wi, slug: job.slug, project: job.project, goal: '', status: 'running', machine: job.machine };
      if (job.throttled) add(row, 'throttled');
      if (job.question !== undefined && !localAwaiting.has(job.wi)) add(row, 'awaitingElsewhere');
    }
    for (const row of unfinished.values()) {
      if (staleItems.has(row.id)) add(row, 'stale');
      if (row.status === 'blocked') add(row, 'blocked');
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
    const localJobs = q.status === 'queued' ? Promise.resolve(undefined) : localRead(profile);
    // one page at the AIHub; lens=mine is its own filter (mine=any) on the same read
    const [page, local, live] = await Promise.all([listRead(profile, { status: q.status, project: q.project, bundle: q.bundle,
      summary: q.status === 'queued', limit: pageSize, after: q.cursor ?? '', mine: q.lens === 'mine' }, statusWhere[q.status]), localJobs,
      q.status === 'queued' ? undefined : liveRead(profile, q.project, q.lens)]);
    verify();
    const failures = [page.failure, local?.failure, live?.failure].flatMap(failure => failure ? [failure] : []);
    if (!page.value) return { ...base, issue: issueOf(failures, true) };
    const items = page.value.rows.filter(row => q.status !== 'queued' || row.bundle)
      .map(withJobs(new Map(local?.value?.map(job => [job.id, job])), liveIndex(live)));
    return { ...base, items, ...(page.value.next ? { nextCursor: page.value.next } : {}), ...gapOf(failures) };
  }

  /**
   * 执行 at running (dev.31): every running work item at once, up to wideLimit full rows (lens=mine: the AIHub's filter),
   * each with its live summary; the page pages, filters and groups them. A row whose machine sends no summary is
   * `unreported` (with the machine's version when the key may read the machine list).
   */
  async function allRunning(target: Target, q: { project: string; bundle: string; lens: DashboardLens }, verify: Verify): Promise<DashboardActive> {
    const { profile } = target;
    const base = { profile, status: 'running' as const, lens: q.lens, readAt: new Date(now()).toISOString() };
    const who = whoamiRead(profile);
    const [wide, local, live, versions] = await Promise.all([wideRead(profile, 'running', q.project, q.bundle, true, q.lens === 'mine'),
      localRead(profile), liveRead(profile, q.project, q.lens), who.then(read => versionsOf(profile, read))]);
    verify();
    const failures = [wide.failure, local.failure, live.failure].flatMap(failure => failure ? [failure] : []);
    if (!wide.value) return { ...base, issue: issueOf(failures, true) };
    const items = wide.value.rows.map(withJobs(new Map(local.value?.map(job => [job.id, job])), liveIndex(live, versions)));
    return { ...base, items, ...(wide.value.next ? { capped: true as const } : {}), ...(live.value?.unsupported ? { live: 'unsupported' as const } : {}),
      ...gapOf(failures) };
  }

  async function item(target: Target, wi: string, verify: Verify): Promise<DashboardItem> {
    if (target.issue) throw new HttpError(503, target.issue.error, { issue: target.issue });
    const [read, local, live] = await Promise.all([itemRead(target.profile, wi), localRead(target.profile), liveRead(target.profile, '', 'ops')]);
    verify();
    if (read.failure) {
      if (read.failure.refusal?.code === 'CORE-404') throw new HttpError(404, text.itemMissing);
      throw readError(read.failure, text.itemUnavailable);
    }
    const row = rowOf(read.value);
    if (!row) throw readError(readFailure('工单', '读取工单', 'file show', at(target.profile), readTimeoutMs, read.value, '可读的工单记录'), text.itemUnavailable);
    const content = cappedText(read.value.content, contentCap);
    const shown = withJobs(new Map(local.value?.map(job => [job.id, job])), liveIndex(live))(row);
    return { profile: target.profile, readAt: new Date(now()).toISOString(), item: { ...shown, ...(content !== undefined ? { content } : {}) } };
  }

  /** The shape of GET /api/polyforge/watch: the steps, a note why there are none to show here, or why pf could not be read. */
  async function progress(target: Target, wi: string, verify: Verify): Promise<Data> {
    if (target.issue) throw new HttpError(503, target.issue.error, { issue: target.issue });
    const { profile } = target;
    const found = await itemRead(profile, wi);
    verify();
    const failed = (failure: ReadFailure) => ({ status: null, error: text.watchUnavailable, ...failureReport([failure], text.watchUnavailable, 'dashboard') });
    if (found.failure) {
      if (found.failure.refusal?.code === 'CORE-404') throw new HttpError(404, text.itemMissing);
      return failed(found.failure);
    }
    const project = found.value.project;
    const work = isProject(project) ? workRow(found.value, { profile, project }) : undefined;
    if (!work) return failed(readFailure('工单', '读取工单', 'file show', at(profile), readTimeoutMs, found.value, '可读的工单记录（id、slug 与 status）'));
    const watched = await shared(['watch', profile, wi], keptMs, async (): Promise<Read<Data | undefined>> => {
      const result = await call('watch', profile, async ctx => wire(protocol.WatchSnapshot, await watchOnce(ctx, { wi, after: 0 })), readTimeoutMs);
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
    if (target.issue) throw new HttpError(503, target.issue.error, { issue: target.issue });
    const { profile } = target;
    const [got, who, recent, bound] = await Promise.all([
      shared(['projects get', profile, name], keptMs, async (): Promise<Read<unknown>> => {
        const result = await call('projects get', profile, async ctx => jsonOf(await projectsGet(ctx, { project: name })), readTimeoutMs);
        return result instanceof PfRefusal ? { failure: readFailure('项目', '读取项目', 'projects get', at(profile), readTimeoutMs, result, '项目') }
          : { value: result };
      }),
      whoamiRead(profile),
      listRead(profile, { status: '', project: name, bundle: '', summary: true, limit: recentLimit, after: '', mine: false }, '项目最近的工单'),
      boundOf(profile)]);
    verify();
    if (got.failure) {
      if (got.failure.refusal?.code === 'CORE-404') throw new HttpError(404, text.projectMissing);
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
      // the work items a machine holds, by slug where this key may read them; its slots and drain from the live view
      const [running, paused, live] = await Promise.all([wideRead(profile, 'running', '', '', false), wideRead(profile, 'paused', '', '', false),
        liveRead(profile, '', 'ops')]);
      verify();
      const slugs = new Map([...running.value?.rows ?? [], ...paused.value?.rows ?? []].map(row => [row.id, row.slug]));
      const reported = new Map(live.value?.live ? liveOf(live.value.live).machines.flatMap(machine =>
        machine.slots ? [[machine.id, { slots: machine.slots, drain: machine.drain ?? '' }] as const] : []) : []);
      const rows = (listed.value.machines as unknown[]).flatMap((value): DashboardMachine[] => {
        const machine = record(value);
        const id = line(machine?.id, 128);
        if (!machine || !id) return [];
        const operator = line(machine.operator_id, 128);
        const role = line(machine.role, 64);
        const launcher = line(machine.launcher, 64);
        const version = line(machine.runtime_version, 128);
        const mode = line(machine.mode, 64);
        const heartbeatAt = moment(machine.last_heartbeat_at);
        const age = count(machine.heartbeat_age_seconds);
        const items = Array.isArray(machine.live_wi_ids) ? machine.live_wi_ids.filter(item => matches(item, workItemId)).map(item => slugs.get(item) ?? item) : [];
        return [{ id, ...(operator ? { operator } : {}), ...(role ? { role } : {}), ...(launcher ? { launcher } : {}), ...(version ? { version } : {}),
          ...(mode ? { mode } : {}), ...(heartbeatAt ? { heartbeatAt } : {}), ...(age !== undefined ? { heartbeatAgeSeconds: age } : {}),
          stale: machine.stale === true, items, ...(reported.has(id) ? { live: reported.get(id)! } : {}) }];
      });
      const staleAfter = count(listed.value.stale_after_seconds) ?? 0;
      return { ...base, admin: true, machines: rows, staleAfter, ...(live.value?.unsupported ? { live: 'unsupported' as const } : {}),
        ...gapOf([...failures, ...[running.failure, paused.failure, live.failure].flatMap(f => f ? [f] : [])]) };
    }
    if (listed?.failure && listed.failure.refusal?.code !== 'AUTH-403') failures.push(listed.failure);
    // anyone else (or an admin whose machine list failed): the machines that hold what the key may read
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

  /** GET /api/dashboard/live: AIHub's live view as the page reads it (the models' 现在在跑, the machines' slots). */
  async function liveView(target: Target, q: { project: string; lens: DashboardLens; machine: string }, verify: Verify): Promise<DashboardLive> {
    const base = { profile: target.profile, lens: q.lens, readAt: new Date(now()).toISOString(), machines: [], jobs: [] };
    if (target.issue) return { ...base, issue: target.issue };
    const read = await liveRead(target.profile, q.project, q.lens, q.machine);
    verify();
    if (read.failure) return { ...base, issue: issueOf([read.failure], true) };
    if (read.value.unsupported) return { ...base, unsupported: true };
    const live = read.value.live;
    return { ...base, asOf: live.as_of, admin: live.admin_view === true, staleAfter: count(live.stale_after_seconds) ?? 0, ...liveOf(live) };
  }

  return async (req, res, url, { verify }) => {
    const route = /^\/api\/dashboard(?:\/(active|item|progress|project|machines|live))?$/.exec(url.pathname);
    if (!route) return false;
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const part = route[1] ?? '';
    const allowed = { '': ['profile', 'project', 'lens'], active: ['profile', 'status', 'project', 'bundle', 'lens', 'cursor'], item: ['profile', 'wi'],
      progress: ['profile', 'wi'], project: ['profile', 'project'], machines: ['profile'], live: ['profile', 'project', 'lens', 'machine'] }[part]!;
    const q = params(url.searchParams, allowed);
    if (!isProfile(q.profile)) throw new HttpError(400, text.profile);
    if (q.project !== undefined && !isProject(q.project)) throw new HttpError(400, text.project);
    if (part === 'project' && q.project === undefined) throw new HttpError(400, text.project);
    if (q.lens !== undefined && !lenses.includes(q.lens as DashboardLens)) throw new HttpError(400, text.lens);
    const lens = (q.lens ?? 'ops') as DashboardLens;
    if (part === 'active' && !statuses.includes(q.status as DashboardStatus)) throw new HttpError(400, text.status);
    if (q.bundle !== undefined && !matches(q.bundle, bundleName)) throw new HttpError(400, text.bundle);
    if (q.cursor !== undefined && !matches(q.cursor, pfCursor)) throw new HttpError(400, text.cursor);
    if ((part === 'item' || part === 'progress') && !matches(q.wi, workItemId)) throw new HttpError(400, text.workItem);
    if (q.machine !== undefined && !matches(q.machine, machineId)) throw new HttpError(400, text.machine);
    if (part === 'active' && q.status === 'running' && q.cursor !== undefined) throw new HttpError(400, text.cursor);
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
    else body = await overview(found, q.project ?? '', lens, verify);
    verify();
    json(res, 200, body);
    return true;
  };
}
