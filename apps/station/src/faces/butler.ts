import { readHandoverSettings, saveHandoverSettings } from '@polyforge/settings/host';
import { butlerHandbookParts, maxHandbookBytes } from '@polyforge/execution';
import type { workflow } from '@polyforge/workflow/host';
import { owner, type StationServices } from '../services.ts';
import { handoverRanges, inRange, isRunID, rangeText, RunsScope } from '@polyforge/contract';
import { HttpError, json, readJson, type Data } from '../http.ts';
import type { PageBindings, PageCall, PageHandler } from './page.ts';

export function butlerPages(services: StationServices, state: string, handbook: ReturnType<typeof workflow>['handbook']): PageBindings {
  services.threshold = () => readHandoverSettings(state).handoverThreshold;
  const post = (run: (input: Data, params: PageCall['params']) => Promise<Data>): PageHandler => async call => {
    if (call.req.headers.origin !== call.origin.origin) throw new HttpError(403, '需要主机页面发起的请求（Origin）。');
    const input = await readJson(call.req, maxHandbookBytes + 1024);
    call.verify();
    json(call.res, 200, await run(input, call.params));
  };
  function row(cell: unknown, project: unknown) {
    const driver = services.hubs.get(String(cell))?.projects.rows.get(String(project));
    if (!driver) throw new HttpError(404, '这个项目没有映射到本机。');
    return driver;
  }
  function endedRows(cell: string, project: string, wanted?: string) {
    const latest = new Map<string, NonNullable<ReturnType<typeof services.sessions.store.sessions.get>>>();
    for (const session of services.sessions.store.sessions.values()) {
      const key = session.butler;
      if (session.kind !== 'butler' || !key || key.cell !== cell || key.project !== project || !session.archived) continue;
      const current = latest.get(key.wi);
      if (!current || key.generation > current.butler!.generation) latest.set(key.wi, session);
    }
    let rows = [...latest.entries()].map(([wi, session]) => ({ wi, sessionId: session.id, harness: session.harness, cwd: session.cwd, at: session.createdAt }))
      .sort((a, b) => b.at - a.at);
    rows = wanted === undefined ? rows.slice(0, 20) : rows.filter(item => item.wi === wanted);
    return rows.map(({ at: _at, ...item }) => item);
  }
  function withUsage<T extends { sessionId?: string }>(item: T) {
    const usage = item.sessionId && services.sessions.contextUsage(owner, { id: item.sessionId });
    return { ...item, ...(usage && { context: { used: usage.usedTokens, threshold: services.threshold() } }) };
  }
  function ticketView(cell: string, project: string, wi: string) {
    const item = services.cells().get(cell)?.projects.rowFor(project, wi)?.view();
    return item && { ...withUsage(item), public: services.sessions.butlerPublic({ cell, project, wi }) };
  }
  type Mapped = Pick<ReturnType<typeof row>, 'pair'>;
  const runsRow: Mapped = { pair: { profile: RunsScope.hub, project: RunsScope.project, workspace: '' } };
  function view({ pair }: Mapped, questions: ReturnType<typeof services.mailbox.ownerInbox>, wanted?: string) {
    const item = { cell: pair.profile, project: pair.project, cwd: pair.workspace };
    const unread = services.hubs.get(item.cell)?.projects.unread.get(item.project);
    return { ...item,
      ...(unread && { unread: { reason: unread.reason, ...(unread.file && { file: unread.file }), ...unread.problems } }),
      ended: endedRows(item.cell, item.project, wanted),
      ...(wanted !== undefined && { ticket: ticketView(item.cell, item.project, wanted) }),
      pending: questions.filter(m => m.hub === item.cell && m.project === item.project).map(m => ({ ...m, title: m.text, slug: m.ref?.wi, step: m.ref?.step, options: m.options ?? [] })) };
  }
  async function book(driver: ReturnType<typeof row>) {
    const [ticketMemory, parts] = await Promise.all([
      services.handbook?.read(driver.pair),
      Promise.all(butlerHandbookParts.map(part => handbook.read(part))),
    ]);
    const [common, ticket] = parts;
    return { ticketMemory: ticketMemory ?? { text: '' },
      common: { text: common }, ticket: { text: ticket } };
  }
  return {
    'GET /api/butler': async call => {
      const wanted = call.url.searchParams.get('wi') ?? undefined;
      const questions = services.mailbox.ownerInbox({ unread: true });
      const rows = [...services.hubs.values()].flatMap(({ projects }) =>
        [...new Map<string, Mapped>([...projects.rows, ...projects.unread]).values()].map(item => view(item, questions, wanted)));
      if (isRunID(wanted)) rows.push(view(runsRow, questions, wanted));
      call.verify();
      json(call.res, 200, { ...readHandoverSettings(state), rows });
    },
    'PUT /api/butler/settings': post(async input => {
      const [[key, value] = []] = Object.entries(input), range = handoverRanges[key as keyof typeof handoverRanges];
      if (key !== 'auto' && !range) throw new HttpError(400, '没有这个设置。');
      if (range ? !inRange(range, value) : typeof value !== 'boolean') throw new HttpError(400, range ? rangeText(range) : '开关只能开或关。');
      return saveHandoverSettings(state, { [key!]: value });
    }),
    'GET /api/butler/handbook': async call => {
      const query = call.url.searchParams;
      const value = await book(row(query.get('cell'), query.get('project')));
      call.verify();
      json(call.res, 200, value);
    },
    'PUT /api/butler/handbook': post(async ({ cell, project, text, part }) => {
      const driver = row(cell, project);
      if (typeof text !== 'string' || Buffer.byteLength(text) > maxHandbookBytes) throw new HttpError(400, '手册内容无效。');
      if (part !== 'ticketMemory') throw new HttpError(400, '只能编辑项目手册；工作流怎么跑，写在它的 AGENT.md 里。');
      if (!services.handbook) throw new HttpError(400, '当前连接不能编辑项目手册。');
      await services.handbook.write(driver.pair, text);
      return book(driver);
    }),
    'POST /api/butler/{profile}/{project}/restart': post(async (input, { profile, project }) => {
      const wi = typeof input.wi === 'string' ? input.wi : '';
      const ticket = services.cells().get(profile)?.projects.rowFor(project, wi);
      if (!ticket) throw new HttpError(404, '它在这台主机上没有在跑。');
      await ticket.restart();
      return { row: view(ticket, services.mailbox.ownerInbox({ unread: true }), wi) };
    }),
  };
}
