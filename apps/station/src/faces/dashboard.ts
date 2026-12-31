import type {
  LinksReply, QuotaReply, RunsReply, TasksReply, TeamReply, TicketsReply, TrailReply, TurnsReply, WorkReply,
} from '@polyforge/contract';
import { json } from '../http.ts';
import type { PageBindings, PageHandler } from './page.ts';

const answer = <Reply extends object>(reply: (query: URLSearchParams) => Reply): PageHandler =>
  call => json(call.res, 200, reply(call.url.searchParams));

export function dashboardPages(): PageBindings {
  return {
    'GET /api/dashboard/runs': answer<RunsReply>(() => ({ runs: [], before: {} })),
    'GET /api/dashboard/turns': answer<TurnsReply>(() => ({ runs: [], turns: [] })),
    'GET /api/dashboard/quota': answer<QuotaReply>(() => ({ accounts: [] })),
    'GET /api/dashboard/tasks': answer<TasksReply>(() => ({ runs: [], recent: {}, before: {} })),
    'GET /api/dashboard/links': answer<LinksReply>(() => ({ nodes: [], starts: [], letters: [] })),
    'GET /api/dashboard/tickets': answer<TicketsReply>(query =>
      ({ profile: query.get('profile') ?? '', people: {}, projects: [], tickets: [], before: {} })),
    'GET /api/dashboard/work': answer<WorkReply>(() => ({ since: Date.now(), work: [] })),
    'GET /api/dashboard/ticket': answer<TrailReply>(() => ({ rows: [] })),
    'GET /api/dashboard/team': answer<TeamReply>(() => ({ people: [], nodes: [], starts: [], letters: [] })),
  };
}
