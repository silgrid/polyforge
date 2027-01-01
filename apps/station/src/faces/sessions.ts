import type { Automations } from '@polyforge/automation/host';
import {
  indexSessionFiles, maxSessionCommandBytes, maxUploadBytes, readImages, readSessionFiles, searchSessionFiles, searchWorkspaces, storeUpload,
  type WorkspacePlace,
} from '@polyforge/files';
import { permissionsLocked, postedAccess, validId, type Session, type Sessions } from '@polyforge/session/host';
import type { createEventStreams } from '../event-stream.ts';
import { compressedJson, HttpError, json, readBody, readJson, refused } from '../http.ts';
import type { createWorkspaces } from './accounts.ts';
import { sessionImageRoute } from './history-images.ts';
import type { PageBindings, PageCall } from './page.ts';

export const removedSession = '工作空间已注销，此会话只读：可以查看、复制，或另起新会话继续。';

export function sessionPages({ sessions, automations, events, workspaces, workspacePlaces, filePlace, readRoot, writeRoot, readHost }: {
  sessions: Sessions;
  automations?: Automations;
  events: ReturnType<typeof createEventStreams>;
  workspaces: ReturnType<typeof createWorkspaces>;
  workspacePlaces(): WorkspacePlace[];
  filePlace(id: string): { cwd: string } | undefined;
  readRoot(cwd: string): string;
  writeRoot(cwd: string): string;
  readHost(session: Session): ReturnType<Sessions['hostFor']> | undefined;
}) {
  const { store, hostFor } = sessions;
  const image = sessionImageRoute((id, name) => store.imagePath(id, name));

  function removeSession(call: PageCall): void {
    if (call.url.search) throw refused(400, '删除会话不接受查询参数。');
    json(call.res, 200, sessions.removeUnused(call.principal, { id: store.latestStretch(call.params.id) }));
  }

  async function changeSession(call: PageCall): Promise<void> {
    const { req, url, verify } = call;
    if (url.search) throw refused(400, '会话设置不接受查询参数。');
    const input = await readJson(req, 2048).catch((error: unknown) => {
      throw error instanceof HttpError ? refused(error.status, error.message) : error;
    });
    try { verify(); } catch (error) {
      throw error instanceof HttpError ? new HttpError(error.status, error.message, { ...error.extra, ok: false, outcome: 'refused' }) : error;
    }
    json(call.res, 200, await sessions.patch(call.principal, { ...input, id: store.latestStretch(call.params.id) }));
  }

  async function deleteWithHistory(call: PageCall): Promise<void> {
    const { url } = call;
    const removeWorktrees = url.search === '?worktrees=remove';
    if (url.search && !removeWorktrees) throw refused(400, '删除会话不接受查询参数。');
    json(call.res, 200, await sessions.erase(call.principal, { id: store.latestStretch(call.params.id), removeWorktrees }));
  }

  async function streamAction({ req, res, url, token, params, operation }: PageCall) {
    return events.handle(req, res, url, token, params.id, operation.path.split('/').at(-1)!);
  }

  async function streamOpen(call: PageCall) {
    const { res, url, token, verify } = call;
    if (url.search) throw new HttpError(400, 'The event stream does not accept query parameters.');
    verify();
    return events.open(res, token);
  }

  async function listSessions(call: PageCall) {
    return json(call.res, 200, sessions.rows(call.principal));
  }

  async function newAgent(call: PageCall) {
    const { req, res, verify } = call;
    const input = await readJson(req);
    if (input.type !== 'ensure_session') throw new HttpError(400, 'Expected ensure_session and a supported harness.');
    verify();
    if (input.automation !== undefined && automations) return json(res, 200, await automations.ensure(call.principal, input.automation));
    return json(res, 200, await sessions.ensure(call.principal, input));
  }

  async function permissions(call: PageCall) {
    const { req, res, verify, params } = call;
    const method = call.operation.method;
    const session = store.sessions.get(method === 'POST' ? store.latestStretch(params.id) : params.id);
    if (!session) throw new HttpError(404, 'Session not found.');
    const locked = method === 'POST' ? permissionsLocked(session) : undefined;
    if (locked) throw refused(409, locked, { accepted: false, reason: 'permissions-locked' });
    const host = hostFor(session);
    if (method === 'GET') {
      verify();
      return json(res, 200, await host.permissions(verify));
    }
    const access = postedAccess(await readJson(req, 4096), ['access']);
    await sessions.exited(session.id);
    return json(res, 200, await host.configurePermissions(access, verify));
  }

  async function agentsToName({ res, verify, params }: PageCall) {
    const session = store.sessions.get(params.id);
    if (!session) throw new HttpError(404, 'Session not found.');
    verify();
    return json(res, 200, sessions.agentsToName(session));
  }

  async function background(call: PageCall) {
    const { req, res, url, verify, params, operation } = call;
    const method = call.operation.method;
    const { task: taskId } = params;
    const id = store.stretches(params.id).slice(1).find(at => store.agentTool(at, taskId)) ?? params.id;
    const part = operation.path.split('/').at(-1)!;
    const session = store.sessions.get(id);
    if (!session) throw new HttpError(404, 'Session not found.');
    if (session.harness === 'claude' && (part === 'output' || part === 'transcript' || part === 'stop' || part === 'detach')) {
      if ((part === 'detach' || part === 'stop') && url.search) {
        throw new HttpError(400, part === 'detach' ? 'Moving a sub-agent to the background does not accept query parameters.'
          : 'Stopping a background task does not accept query parameters.');
      }
    } else {
      if (part === 'worktree' && url.search) throw new HttpError(400, 'The worktree route does not accept query parameters.');
      if (part === 'steer' && url.search) throw new HttpError(400, 'Steering a sub-agent does not accept query parameters.');
      if (part === 'stop' && url.search) throw new HttpError(400, 'Stopping a background task does not accept query parameters.');
    }
    const body = async () => readJson(req, part === 'steer' ? 64 * 1024 : 256);
    const result = await sessions.background(call.principal, {
      session, task: taskId, part, method, tail: url.searchParams.get('tail') ?? undefined,
      maxBytes: url.searchParams.get('maxBytes') ?? undefined, before: url.searchParams.get('before') ?? undefined,
      ...(method === 'POST' && { body }), verify,
    });
    return json(res, 200, result);
  }

  async function browse(call: PageCall) {
    const { res, url, verify, params, operation } = call;
    const route = operation.path.split('/').at(-1) as 'files' | 'file-preview' | 'file-image' | 'file-search' | 'file-index' | 'workspace-search';
    const session = route === 'workspace-search' ? store.sessions.get(params.id) : filePlace(params.id);
    if (!session) throw new HttpError(404, 'Session not found.');
    const own = (place: WorkspacePlace) => Number(place.path === workspaces.workspaceOf(session.cwd));
    const root = readRoot(session.cwd);
    const result = route === 'file-search' ? await searchSessionFiles(root, session.cwd, url.search)
      : route === 'file-index' ? await indexSessionFiles(root, session.cwd, url.search)
      : route === 'workspace-search' ? await searchWorkspaces(writeRoot,
        workspacePlaces().sort((a, b) => own(b) - own(a)), url.search, session.cwd)
      : await readSessionFiles(root, session.cwd, url.search, route, Boolean(workspaces.deletedAt(session.cwd)));
    verify();
    return json(res, 200, result);
  }

  async function upload(call: PageCall) {
    const { req, res, url, verify, params } = call;
    try {
      const session = store.sessions.get(params.id);
      if (!session) throw new HttpError(404, 'Session not found.');
      if (workspaces.deletedAt(session.cwd)) throw new HttpError(409, removedSession);
      hostFor(session).authorizeCommand();
      const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
      if (type !== 'application/octet-stream') throw new HttpError(415, 'Expected application/octet-stream.');
      const names = url.searchParams.getAll('name');
      if (names.length !== 1) throw new HttpError(400, 'Expected one attachment filename.');
      const body = await readBody(req, maxUploadBytes, 'Attachment exceeds 10 MiB.', verify);
      verify();
      const savedPath = await storeUpload(writeRoot(session.cwd), session.cwd, names[0], body, () => {
        verify();
        if (workspaces.deletedAt(session.cwd)) throw new HttpError(409, removedSession);
      });
      return json(res, 200, { path: savedPath });
    } catch (error) {
      if (!req.complete && !res.destroyed) res.setHeader('connection', 'close');
      throw error;
    }
  }

  async function worktrees(call: PageCall) {
    const { res, url, verify, params } = call;
    if (url.search) throw new HttpError(400, 'The worktrees route does not accept query parameters.');
    const session = store.sessions.get(params.id);
    if (!session) throw new HttpError(404, 'Session not found.');
    return json(res, 200, await sessions.worktrees(call.principal, { session }, verify));
  }

  async function history(call: PageCall) {
    const { req, res, url, params, operation } = call;
    const id = params.id;
    const contextRoute = operation.path.endsWith('/context');
    if (!store.sessions.has(id)) throw new HttpError(404, 'Session not found.');
    const before = contextRoute ? url.searchParams.get('before') : undefined;
    const from = contextRoute ? url.searchParams.get('from') ?? undefined : undefined;
    const tail = Number(url.searchParams.get('tail') ?? '50');
    if ((contextRoute && !validId(before)) || (from !== undefined && !validId(from)) || !Number.isInteger(tail) || tail < 1 || tail > 200) throw new HttpError(400, 'Invalid history page.');
    const page = contextRoute ? { context: store.history(id, tail, before ?? undefined, from) } : sessions.pageHistory(id, tail);
    return compressedJson(req, res, 200, { sessionId: id, before, ...page });
  }

  async function agent(call: PageCall) {
    const { req, res, verify, params, operation } = call;
    const action = operation.path.endsWith('/lease') ? '/lease' : '';
    const id = action ? params.id : store.latestStretch(params.id);
    const session = store.sessions.get(id);
    if (!session) throw new HttpError(404, 'Session not found.', { accepted: false });
    if (action === '/lease') {
      const host = store.latestStretch(id) === id ? readHost(session) : undefined;
      if (!host) throw new HttpError(409, 'Session is not running.', { code: 'not-running' });
      return json(res, 200, { success: true, ...host.status(), running: sessions.running(id) });
    }
    const input = await readJson(req, maxSessionCommandBytes).catch((error: unknown) => {
      if (error instanceof HttpError) throw new HttpError(error.status, error.status === 413 ? '消息太大，请减少图片后再发。' : error.message, { accepted: false });
      throw error;
    });
    verify();
    if (id !== params.id) delete input.stops;
    const images = readImages(input.images);
    const header = req.headers['idempotency-key'];
    const sendId = typeof header === 'string' && validId(header) ? header : undefined;
    return json(res, 200, await sessions.command(call.principal, {
      session, input, images, ...(sendId && { sendId }),
      verify, admitWrite: call.admitWrite,
    }));
  }

  const pages: PageBindings = {
    'GET /api/sessions/{id}/images/{name}': image,
    'HEAD /api/sessions/{id}/images/{name}': image,
    'GET /api/stream': streamOpen,
    'GET /api/sessions': listSessions,
    'GET /api/sessions/{id}': history,
    'GET /api/sessions/{id}/context': history,
    'DELETE /api/sessions/{id}': removeSession,
    'PATCH /api/sessions/{id}': changeSession,
    'POST /api/sessions/{id}/delete': deleteWithHistory,
    'POST /api/agent/new': newAgent,
    'POST /api/agent/{id}': agent,
    'POST /api/agent/{id}/lease': agent,
    'POST /api/stream/{id}/watch': streamAction,
    'POST /api/stream/{id}/shell': streamAction,
    'POST /api/stream/{id}/close': streamAction,
    'GET /api/sessions/{id}/agents': agentsToName,
    'GET /api/sessions/{id}/permissions': permissions,
    'POST /api/sessions/{id}/permissions': permissions,
    'GET /api/sessions/{id}/background/{task}/output': background,
    'GET /api/sessions/{id}/background/{task}/transcript': background,
    'POST /api/sessions/{id}/background/{task}/stop': background,
    'POST /api/sessions/{id}/background/{task}/detach': background,
    'POST /api/sessions/{id}/background/{task}/steer': background,
    'GET /api/sessions/{id}/background/{task}/worktree': background,
    'POST /api/sessions/{id}/background/{task}/worktree': background,
    'GET /api/sessions/{id}/files': browse,
    'GET /api/sessions/{id}/file-preview': browse,
    'GET /api/sessions/{id}/file-image': browse,
    'GET /api/sessions/{id}/file-search': browse,
    'GET /api/sessions/{id}/file-index': browse,
    'GET /api/sessions/{id}/workspace-search': browse,
    'POST /api/sessions/{id}/uploads': upload,
    'GET /api/sessions/{id}/worktrees': worktrees,
  };
  return { pages, agent, streamAction };
}
