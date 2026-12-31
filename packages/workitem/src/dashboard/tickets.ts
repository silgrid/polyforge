import type { DashboardIssue, DashTicket, TicketsReply } from '@polyforge/contract';
import { failureReport, PfRefusal, readFailure, type api, type ReadFailure } from '@polyforge/contract/host';
import { keptReads } from '@polyforge/hub';
import { hubRows, type DefaultHub } from '@polyforge/hub/host';
import { failure } from '@polyforge/kernel';
import { isProfile } from '@polyforge/workspace';
import type { Data, ReadAt } from '../service.ts';

export type TicketsScope = 'mine' | 'team';

export type TicketsQuery = {
  profile: string;
  from: number;
  to: number;
  before?: number;
  scope: TicketsScope;
};

export interface TicketsSource {
  registry(): Promise<Data>;
  workItems(at: ReadAt, params: Record<string, string>): Promise<api.DashboardWorkItems | PfRefusal>;
  waiting?(profile: string): Promise<ReadonlySet<string>> | ReadonlySet<string>;
}

const keptMs = 10_000;
const readTimeoutMs = 30_000;
const emptySet: ReadonlySet<string> = new Set();

type Read<T> = { value: T; failure?: undefined } | { value?: undefined; failure: ReadFailure };

const text = {
  profile: '请指定有效的 AIHub。',
  unknownProfile: '未找到此 AIHub。',
  range: '时间范围无效。',
  scope: '范围无效。',
  registry: '无法读取 AIHub 列表。',
  inactive: (state: string) => `此 AIHub 当前不可用：${state}。`,
  keyRejected: 'AIHub 拒绝了此主机保存的密钥。',
  unreadable: '无法读取此 AIHub 的工单。',
} as const;

export function ticketStage(status: string, waitingLocally: boolean): DashTicket['at'] {
  if (status === 'draft') return 'draft';
  if (status === 'done') return 'done';
  if (status === 'canceled') return 'canceled';
  if (status === 'failed') return 'failed';
  if (status === 'needs_owner' || status === 'parked' || status === 'paused' || waitingLocally) return 'waiting';
  if (status === 'ready') return 'queued';
  return 'doing';
}

function parseMs(raw?: string): number | undefined {
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function dashTicketOf(raw: api.DashboardWorkItem, waiting: ReadonlySet<string>): DashTicket {
  const created = parseMs(raw.created_at) ?? 0;
  const updated = parseMs(raw.updated_at) ?? created;
  const lastEvent = parseMs(raw.last_event_at);
  const moved = lastEvent !== undefined && lastEvent > updated ? lastEvent : updated;
  const started = parseMs(raw.started_at);
  const closed = parseMs(raw.closed_at);
  return {
    id: raw.id,
    slug: raw.slug,
    title: raw.goal,
    project: raw.project,
    status: raw.status,
    at: ticketStage(raw.status, waiting.has(raw.id)),
    created,
    ...(started !== undefined ? { started } : {}),
    ...(closed !== undefined ? { closed } : {}),
    moved,
    ...(raw.reporter ? { reporter: raw.reporter } : {}),
    ...(raw.assignee ? { owner: raw.assignee } : {}),
    ...(raw.bundle_name ? { lane: raw.bundle_name } : {}),
    ...(raw.step ? { step: raw.step } : {}),
  };
}

function issueOf(problem: ReadFailure): DashboardIssue | { reason: 'old' } {
  const code = problem.refusal?.code;
  if (code === 'HTTP-404' || code === 'HTTP-405') return { reason: 'old' };
  const rejected = /^[A-Z]+-401$/.test(code ?? '');
  const { reason, detail } = failureReport([problem], '大盘读取失败：', 'dashboard');
  return {
    reason: rejected ? 'keyRejected' : 'unavailable',
    error: rejected ? text.keyRejected : `${text.unreadable}${reason ? `（${reason.replace(/。$/, '')}）` : ''}`,
    ...(code ? { code } : {}),
    ...(detail ? { detail } : {}),
  };
}

function emptyReply(profile: string, issue?: DashboardIssue | { reason: 'old' }): TicketsReply {
  return { profile, people: {}, projects: [], tickets: [], before: {}, ...(issue ? { issue } : {}) };
}

export function createDashboardTickets({ source, cwd, builtin, now = Date.now }: {
  source: TicketsSource;
  cwd: string;
  builtin?: () => Promise<DefaultHub>;
  now?: () => number;
}) {
  const shared = keptReads(now);
  const at = (profile: string): ReadAt => ({ profile, cwd, timeoutMs: readTimeoutMs });

  async function resolveTarget(profile: string, verify?: () => void): Promise<DashboardIssue | undefined> {
    const listed = await shared(['cell list'], keptMs, async (): Promise<Read<Data>> => {
      try {
        return { value: await source.registry() };
      } catch (error) {
        return { failure: readFailure('AIHub 列表', '读取 AIHub 列表', 'cell list', { cwd }, keptMs, error, 'AIHub 列表（profiles）') };
      }
    });
    const defaultHub = profile === 'default' && builtin ? await builtin() : undefined;
    verify?.();
    if (listed.failure) throw failure(503, text.registry);
    const row = hubRows(listed.value)?.find(entry => entry.profile === profile);
    if (!row || defaultHub?.identity === 'placeholder') throw failure(404, text.unknownProfile);
    if (row.state !== 'serving' && row.state !== 'degraded') {
      return { reason: 'inactive', error: text.inactive(row.state) };
    }
    return undefined;
  }

  return async function readTickets(input: TicketsQuery, verify?: () => void): Promise<TicketsReply> {
    const { profile, from, to, before, scope } = input;
    if (!isProfile(profile)) throw failure(400, text.profile);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) throw failure(400, text.range);
    if (before !== undefined && !Number.isFinite(before)) throw failure(400, text.range);
    if (scope !== 'mine' && scope !== 'team') throw failure(400, text.scope);
    verify?.();

    const targetIssue = await resolveTarget(profile, verify);
    if (targetIssue) return emptyReply(profile, targetIssue);

    const params: Record<string, string> = {
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
    };
    if (before !== undefined) params.before = new Date(before).toISOString();
    if (scope === 'mine') params.mine = 'any';

    const [read, waiting] = await Promise.all([
      shared(['dashboard work-items', profile, params], keptMs, async (): Promise<Read<api.DashboardWorkItems>> => {
        const result = await source.workItems(at(profile), params);
        return result instanceof PfRefusal
          ? { failure: readFailure('工单统计', '读取工单统计', 'dashboard work-items', at(profile), readTimeoutMs, result, '工单统计') }
          : { value: result };
      }),
      source.waiting ? source.waiting(profile) : emptySet,
    ]);
    verify?.();

    if (read.failure) return emptyReply(profile, issueOf(read.failure));
    const raw = read.value;
    return {
      profile,
      people: raw.people ?? {},
      projects: raw.projects ?? [],
      tickets: (raw.items ?? []).map(item => dashTicketOf(item, waiting)),
      before: raw.before ?? {},
    };
  };
}
