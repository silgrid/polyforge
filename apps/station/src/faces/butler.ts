import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { write } from '@polyforge/kernel';
import { maxHandbookBytes } from '@polyforge/execution';
import { butlerHandbookParts, isButlerHandbookPart } from '@polyforge/workflow';
import { owner, type StationServices } from '../services.ts';
import { HttpError, json, readJson, type Data } from '../http.ts';
import type { PageBindings, PageCall, PageHandler } from './page.ts';

export function projectButlerSessions(store: StationServices['sessions']['store'], cell: string, project: string, current?: string) {
  const rows: { generation: number; sessionId: string; harness: string; startedAt: string; model?: string }[] = [];
  for (const session of store.sessions.values()) {
    const key = session.butler;
    if (session.kind !== 'butler' || !key || key.cell !== cell || key.project !== project || key.wi !== undefined) continue;
    if (session.id !== current && store.history(session.id, 1).entryIds.length === 0) continue;
    const model = session.requested?.model;
    rows.push({ generation: key.generation, sessionId: session.id, harness: session.harness,
      startedAt: new Date(session.createdAt).toISOString(),
      ...(model && { model: model.provider ? `${model.provider}/${model.id}` : model.id }) });
  }
  return rows.sort((a, b) => b.generation - a.generation || Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

export function butlerPages(services: StationServices, state: string): PageBindings {
  const file = join(state, 'butler', 'settings.json');
  services.threshold = () => {
    try { return JSON.parse(readFileSync(file, 'utf8')).handoverThreshold; }
    catch { return 600_000; }
  };
  const post = (run: (input: Data, params: PageCall['params']) => Promise<Data>): PageHandler => async call => {
    if (call.req.headers.origin !== call.origin.origin) throw new HttpError(403, '需要主机页面发起的请求（Origin）。');
    const input = await readJson(call.req, maxHandbookBytes + 1024);
    call.verify();
    json(call.res, 200, await run(input, call.params));
  };
  function row(cell: unknown, project: unknown) {
    const driver = services.hubs.get(String(cell))?.projects.rows.get(String(project));
    if (!driver) throw new HttpError(404, '这个项目在本机没有管家。');
    return driver;
  }
  function endedRows(cell: string, project: string, wanted?: string) {
    const latest = new Map<string, NonNullable<ReturnType<typeof services.sessions.store.sessions.get>>>();
    for (const session of services.sessions.store.sessions.values()) {
      const key = session.butler;
      if (session.kind !== 'butler' || !key || key.cell !== cell || key.project !== project || !key.wi || !session.archived) continue;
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
    const item = services.hubs.get(cell)?.projects.rowFor(project, wi)?.view();
    return item && withUsage(item);
  }
  async function view(driver: ReturnType<typeof row>, wanted?: string) {
    const item = driver.view();
    const pending = await services.mailbox.for(owner, { hub: item.cell, project: item.project }).inbox('owner', { unread: true });
    return { ...withUsage(item),
      sessions: projectButlerSessions(services.sessions.store, item.cell, item.project, item.sessionId),
      ended: endedRows(item.cell, item.project, wanted),
      ...(wanted !== undefined && { ticket: ticketView(item.cell, item.project, wanted) }),
      pending: pending.filter(m => m.hub === item.cell && m.project === item.project).map(m => ({ ...m, title: m.text, slug: m.ref?.wi, step: m.ref?.step, options: m.options ?? [] })) };
  }
  async function book(driver: ReturnType<typeof row>) {
    const [memory, ticketMemory, parts] = await Promise.all([
      services.handbook?.read(driver.pair, 'project'),
      services.handbook?.read(driver.pair, 'ticket'),
      Promise.all(butlerHandbookParts.map(part => driver.source.handbook.read(part))),
    ]);
    const [common, projectButler, ticket] = parts;
    const part = (text: string) => ({ text, modified: true, factoryUpdated: false });
    return { memory: memory ?? { text: '' }, ticketMemory: ticketMemory ?? { text: '' },
      common: part(common), project: part(projectButler), ticket: part(ticket) };
  }
  return {
    'GET /api/butler': async call => {
      const wanted = call.url.searchParams.get('wi') ?? undefined;
      const rows = await Promise.all([...services.hubs.values()].flatMap(h => [...h.projects.rows.values()].map(driver => view(driver, wanted))));
      call.verify();
      json(call.res, 200, { handoverThreshold: services.threshold(), rows });
    },
    'PUT /api/butler/settings': post(async ({ handoverThreshold: value }) => {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 50_000 || value > 2_000_000) throw new HttpError(400, '交接阈值须是 50000 到 2000000 之间的整数。');
      write(file, Buffer.from(JSON.stringify({ handoverThreshold: value })), 0o600);
      return { handoverThreshold: value };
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
      if (part === 'memory' || part === 'ticketMemory') {
        if (!services.handbook) throw new HttpError(400, '当前连接不能编辑项目手册。');
        await services.handbook.write(driver.pair, text, part === 'memory' ? 'project' : 'ticket');
      } else if (isButlerHandbookPart(part)) await driver.source.handbook.write(part, text);
      else throw new HttpError(400, '请选择要编辑的手册。');
      return book(driver);
    }),
    'POST /api/butler/handbook/restore': post(async ({ cell, project, part }) => {
      const driver = row(cell, project);
      if (!isButlerHandbookPart(part)) throw new HttpError(400, '请选择要恢复的工厂手册。');
      await driver.source.handbook.reset(part);
      return book(driver);
    }),
    'POST /api/butler/{profile}/{project}/restart': post(async (input, { profile, project }) => {
      const driver = row(profile, project);
      const wi = typeof input.wi === 'string' && input.wi ? input.wi : undefined;
      if (wi !== undefined) {
        const ticket = services.hubs.get(profile)?.projects.rowFor(project, wi);
        if (!ticket) throw new HttpError(404, '这张票在本机没有票管家。');
        await ticket.restart();
        return { row: await view(driver, wi) };
      }
      await driver.restart();
      return { row: await view(driver) };
    }),
  };
}
