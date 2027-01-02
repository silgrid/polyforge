import { isRunID, RunsScope } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import type { createMailbox } from '@polyforge/messaging';
import type { Sessions } from '@polyforge/session/host';
import { parseHandoverChange, readHandoverSettings, saveHandoverSettings } from '@polyforge/settings/host';
import type { workflow } from '@polyforge/workflow/host';
import { butlerHandbookParts, maxHandbookBytes, type butlerPf } from '../butler.ts';
import type { projectDrivers } from './projects.ts';
import { owner } from './session-directory.ts';
import type { MailCell } from './ticket-mail.ts';

type ProjectDrivers = ReturnType<typeof projectDrivers>;
type MappedRow = NonNullable<ReturnType<ProjectDrivers['rows']['get']>>;
type Mapped = Pick<MappedRow, 'pair'>;

export type ButlerFaceServices = {
  hubs: ReadonlyMap<string, { projects: Pick<ProjectDrivers, 'rows' | 'unread'> }>;
  cells(): ReadonlyMap<string, Pick<MailCell, 'projects'>>;
  sessions: Pick<Sessions, 'store' | 'contextUsage' | 'butlerPublic'>;
  mailbox: Pick<ReturnType<typeof createMailbox>, 'ownerInbox'>;
  threshold(): number;
  handbook?: ReturnType<typeof butlerPf>['handbook'];
};

export function createButlerFace(
  services: ButlerFaceServices,
  state: string,
  handbook: ReturnType<typeof workflow>['handbook'],
) {
  function row(cell: unknown, project: unknown) {
    const driver = services.hubs.get(String(cell))?.projects.rows.get(String(project));
    if (!driver) throw failure(404, '这个项目没有映射到此主机。');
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
    list(wanted?: string) {
      const questions = services.mailbox.ownerInbox({ unread: true });
      const rows = [...services.hubs.values()].flatMap(({ projects }) =>
        [...new Map<string, Mapped>([...projects.rows, ...projects.unread]).values()].map(item => view(item, questions, wanted)));
      if (isRunID(wanted)) rows.push(view(runsRow, questions, wanted));
      return { ...readHandoverSettings(state), rows };
    },
    saveSettings(input: Record<string, unknown>) {
      return saveHandoverSettings(state, parseHandoverChange(input));
    },
    readHandbook(cell: unknown, project: unknown) {
      return book(row(cell, project));
    },
    async writeHandbook({ cell, project, text, part }: Record<string, unknown>) {
      const driver = row(cell, project);
      if (typeof text !== 'string' || Buffer.byteLength(text) > maxHandbookBytes) throw failure(400, '手册内容无效。');
      if (part !== 'ticketMemory') throw failure(400, '只能编辑项目手册；工作流怎么跑，写在它的 AGENT.md 里。');
      if (!services.handbook) throw failure(400, '当前连接不能编辑项目手册。');
      await services.handbook.write(driver.pair, text);
      return book(driver);
    },
    async restart(profile: string, project: string, input: Record<string, unknown>) {
      const wi = typeof input.wi === 'string' ? input.wi : '';
      const ticket = services.cells().get(profile)?.projects.rowFor(project, wi);
      if (!ticket) throw failure(404, '它在此主机上未运行。');
      await ticket.restart();
      return { row: view(ticket, services.mailbox.ownerInbox({ unread: true }), wi) };
    },
  };
}
