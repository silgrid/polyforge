import type {
  LinksReply, QuotaReply, RunsReply, TasksReply, TeamReply, TicketsReply, TrailReply, TurnsReply, UsageReply, WorkReply,
} from '@polyforge/contract';
import { json, type Data } from '../http.ts';
import type { PageBindings, PageHandler } from './page.ts';

const answer = (reply: (query: URLSearchParams) => Data): PageHandler =>
  call => json(call.res, 200, reply(call.url.searchParams));

export function dashboardPages(): PageBindings {
  return {
    'GET /api/dashboard/runs': answer((): RunsReply => ({ runs: [], before: {} })),
    'GET /api/dashboard/turns': answer((): TurnsReply => ({ runs: [], turns: [] })),
    'GET /api/dashboard/quota': answer((): QuotaReply => ({ accounts: [] })),
    'GET /api/dashboard/tasks': answer((): TasksReply => ({ runs: [], recent: {}, before: {} })),
    'GET /api/dashboard/links': answer((): LinksReply => ({ nodes: [], starts: [], letters: [] })),
    'GET /api/dashboard/tickets': answer((query): TicketsReply =>
      ({ profile: query.get('profile') ?? '', people: {}, projects: [], tickets: [], before: {} })),
    'GET /api/dashboard/work': answer((): WorkReply => ({ since: Date.now(), work: [] })),
    'GET /api/dashboard/ticket': answer((): TrailReply => ({ rows: [] })),
    'GET /api/dashboard/team': answer((): TeamReply => ({ people: [], nodes: [], starts: [], letters: [] })),
    'GET /api/dashboard/usage': answer((): UsageReply => ({ rows: [], silent: 0 })),
  };
}
