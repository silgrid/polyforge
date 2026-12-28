import { api, jsonOf, PfRefusal, settled, wire, type Pf } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { alertsList, projectsGet, whoami } from '@polyforge/hub';
import { msgAck, msgContacts, msgConversations, msgGroupAdd, msgGroupCreate, msgGroupDelete, msgGroupLeave, msgGroupRemove, msgMessages, msgSend } from '@polyforge/messaging';
import { hubRows, readRegistry, whoamiOf } from '@polyforge/hub/host';
import { issue, preview } from '@polyforge/host';
import { resolveHost } from '@polyforge/settings';
import { createFeedback, createGitIdentity, debug, resources, type createGitHub, type createHostHealth,
  type DebugSources, type FeedbackOps, type HostUpdate, type startResourceSampler } from '@polyforge/host/station';
import { createAlerts, createTeam, type TeamHub, type TeamPorts } from '@polyforge/messaging/station';
import { cellOutOfScope, cellsOf, isProfile, scopePairs, scopeUnavailable, workspaceParam, type WorkspaceScope } from '@polyforge/workspace';
import { join } from 'node:path';
import { maxWorkspaceShells } from '@polyforge/files';
import { heartbeatMs, maxBufferedBytes, maxStreams } from '../event-stream.ts';
import { HttpError, pfHttpError, queryKeys, readJson, requestAborted, verifyRefusal, writeError } from '../http.ts';
import type { LocalPagePorts } from './local.ts';
import { page, type PageBindings, type PageCall, type PageHandler } from './page.ts';

// A chat's images: a message with four of them is up to 4 MB, a third more as base64, and a slow AIHub is waited for longer.
const imageBodyBytes = 8 * 1024 * 1024;
const imageTimeoutMs = 60_000;

export function teamHub(pf: Pf, profile: string): TeamHub {
  function call({ cwd, signal }: Parameters<TeamHub['who']>[0], op: string, run: Parameters<Pf['hub']>[2], timeoutMs = 5000) {
    return settled(pf.hub(op, { cwd, profile }, run, { timeoutMs, signal }));
  }
  return {
    async who(target) {
      const result = whoamiOf(await call(target, 'whoami', async ctx => jsonOf(await whoami(ctx))));
      return 'me' in result ? { owner: result.me.id } : {};
    },
    contacts: target => call(target, 'msg contacts', async (ctx, cli) =>
      wire(api.ProjectMemberContacts, await msgContacts(ctx, { projects: target.projects.length > 0
        ? [...target.projects] : (await cli.routedCellMapping()).plan.projects() }))),
    conversations: target => call(target, 'msg list', async ctx => jsonOf(await msgConversations(ctx))),
    project: (target, project) => call(target, 'projects get', async ctx => jsonOf(await projectsGet(ctx, { project }))),
    history: (target, conversation, limit) => call(target, 'msg history', async ctx =>
      jsonOf(await msgMessages(ctx, { conversation, before: 9223372036854775807n, limit })), limit === 1 ? 3000 : 5000),
    ack: (target, conversation, seq) => call(target, 'msg ack', async ctx => jsonOf((await msgAck(ctx, { conversation, seq })).payload)),
    send: (target, input) => call(target, 'msg send', async ctx => jsonOf(await msgSend(ctx, { ...input, about_wi: '' })), input.images ? imageTimeoutMs : 8000),
    // The call's own signal takes it out of the queue only: the read under way ends by the client's.
    image: (target, message, image) => settled(pf.hub('msg image', { cwd: target.cwd, profile }, ({ hub }) =>
      hub.getMessageImage(message, image, { signal: target.signal }), { timeoutMs: imageTimeoutMs, signal: target.signal })),
    deleteImage: (target, message, image) => call(target, 'msg image delete', async ({ hub }) => jsonOf(await hub.deleteMessageImage(message, image)), 8000),
    create: (target, input) => call(target, 'msg group create', async ctx => jsonOf(await msgGroupCreate(ctx, input)), 8000),
    remove: (target, conversation) => call(target, 'msg group delete', async ctx => jsonOf(await msgGroupDelete(ctx, { conversation })), 8000),
    addMembers: (target, conversation, members) => call(target, 'msg group add', async ctx => jsonOf(await msgGroupAdd(ctx, { conversation, members })), 8000),
    removeMember: (target, conversation, user) => call(target, 'msg group remove', async ctx => jsonOf(await msgGroupRemove(ctx, { conversation, user })), 8000),
    leave: (target, conversation) => call(target, 'msg group leave', async ctx => jsonOf(await msgGroupLeave(ctx, { conversation })), 8000),
  };
}

/** One page of an AIHub's agent directory; an AIHub without it is refused as `HTTP-404`. */
export const searchAgents = (pf: Pf): LocalPagePorts['searchAgents'] => ({ profile, cwd, signal }, { q, after, limit, notMachine }) =>
  settled(pf.hub('agents list', { cwd, profile }, ({ hub }) =>
    hub.listAgents({ ...(q && { q }), ...(after && { after }), limit: String(limit), not_machine: notMachine }), { timeoutMs: 5000, signal }));

export function teamPages(pf: Pf, scope: WorkspaceScope, ports: TeamPorts): PageBindings {
  const team = createTeam(profile => teamHub(pf, profile), ports);
  function input({ url: { searchParams: query }, verify }: PageCall) {
    queryKeys(query, ['profile', 'workspace']);
    const profile = query.get('profile');
    if (!isProfile(profile)) throw new HttpError(400, '请指定有效的 AIHub。');
    const workspace = workspaceParam(query.get('workspace'));
    return {
      profile,
      verify() { verifyRefusal(verify); },
      async resolve() {
        const pairs = await scopePairs(scope, workspace);
        if (!pairs) throw new PfError('HTTP-503', scopeUnavailable);
        const cell = cellsOf(pairs).find(cell => cell.profile === profile);
        if (!cell) throw new PfError('HTTP-403', cellOutOfScope);
        return cell;
      },
    };
  }
  const conversation = (call: PageCall) => ({ ...input(call), id: call.params.id });
  const image = (call: PageCall) => ({ ...input(call), message: call.params.message!, image: call.params.image! });
  return {
    'GET /api/team-messages': page(team.list, input),
    'POST /api/team-messages': page(team.send, async call => ({ ...input(call), session: call.token,
      key: call.req.headers['idempotency-key'] as string | undefined, body: await readJson(call.req, imageBodyBytes) })),
    'GET /api/team-messages/{id}': page(team.show, conversation),
    'POST /api/team-messages/{id}/read': page(team.markRead, async call => ({ ...conversation(call), body: await readJson(call.req, 1024) })),
    async 'GET /api/team-message-images/{message}/{image}'(call) {
      const { mime, data } = await team.readImage(call.principal, image(call), requestAborted(call.res));
      call.res.writeHead(200, { 'content-type': mime, 'content-length': String(data.length),
        'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' });
      call.res.end(data);
    },
    'DELETE /api/team-message-images/{message}/{image}': page(team.deleteImage, image),
    'POST /api/team-groups': page(team.createGroup, async call => ({ ...input(call), body: await readJson(call.req, 16 * 1024) })),
    'DELETE /api/team-groups/{id}': page(team.deleteGroup, conversation),
    'POST /api/team-groups/{id}/members': page(team.addMembers, async call => ({ ...conversation(call), body: await readJson(call.req, 16 * 1024) })),
    'DELETE /api/team-groups/{id}/members/{user}': page(team.removeMember, call => ({ ...conversation(call), user: call.params.user })),
    'POST /api/team-groups/{id}/leave': page(team.leaveGroup, conversation),
  };
}

export function alertPages(pf: Pf, cwd: string): PageBindings {
  const alerts = createAlerts(async () => hubRows(await readRegistry(pf, cwd)) ?? [], async profile => {
    const result = await settled(pf.hub('fleet alerts', { profile, cwd }, async ctx => (await alertsList(ctx, { all: false })).list,
      { timeoutMs: 5000 }));
    if (result instanceof PfRefusal) throw new PfError(result.code, result.detail);
    return result.alerts ?? [];
  });
  return { 'GET /api/alerts': page(alerts.list, call => noQuery(call, '查询参数无效。')) };
}

function noQuery({ url, verify }: PageCall, message: string) {
  if (url.search) throw new HttpError(400, message);
  return { verify };
}

export function feedbackOps(pf: Pf, cwd: string): FeedbackOps {
  return {
    async preview(at, input) {
      const options = { timeoutMs: 20_000 };
      let draft = await settled(pf.hub('feedback preview', at, (ctx, cli) =>
        preview(cli.previewSource(ctx), resolveHost(cli.config.host, cli.env).container_engine, input, cli.env, cli.cwd, null, cli.version), options));
      if (draft instanceof PfRefusal && !input.wi) {
        const unreachable = new Error(draft.detail);
        draft = await settled(pf.local('feedback preview', { cwd: at.cwd }, cli => preview(null, '', input, cli.env, cli.cwd, unreachable, cli.version), options));
      }
      if (draft instanceof PfRefusal) throw pfHttpError(draft, '无法生成反馈预览。', { extra: { detail: draft.detail } });
      return draft;
    },
    async issue(draft) {
      const result = await settled(pf.local('feedback issue', { cwd }, async () => issue(draft), { timeoutMs: 10_000 }));
      if (result instanceof PfRefusal) throw pfHttpError(result, '无法生成 GitHub 链接。', { extra: { detail: result.detail } });
      return result;
    },
  };
}

export function feedbackPages(cwd: string, scope: WorkspaceScope, ops: FeedbackOps): PageBindings {
  const feedback = createFeedback(cwd, scope, ops);
  function submit(service: typeof feedback.preview | typeof feedback.issue): PageHandler {
    const handle = page(service, async call => {
      call.verify();
      if (call.url.searchParams.size) throw new HttpError(400, '查询参数无效。');
      return { verify: call.verify, body: await readJson(call.req, 512 * 1024) };
    });
    return async call => {
      try { await handle(call); } catch (error) {
        if (error instanceof PfError) throw writeError(new HttpError(error.httpStatus, error.detail,
          error.extra ? JSON.parse(error.extra.text) : {}));
        throw writeError(error);
      }
    };
  }
  return {
    'POST /api/feedback/preview': submit(feedback.preview),
    'POST /api/feedback/issue': submit(feedback.issue),
  };
}

export function identityPages(identity: ReturnType<typeof createGitIdentity>): PageBindings {
  const input = (call: PageCall) => noQuery(call, 'Settings routes do not accept query parameters.');
  return {
    'GET /api/settings/git-identity': page(identity.read, input),
    'POST /api/settings/git-identity': page(identity.change, async call => ({ ...input(call), body: await readJson(call.req, 4096) })),
  };
}

export function githubPages(github: ReturnType<typeof createGitHub>): PageBindings {
  return {
    'GET /api/settings/github': page(github.read, ({ url: { searchParams: query }, verify }) => {
      const fresh = query.get('fresh');
      if ([...query.keys()].some(key => key !== 'fresh') || (fresh !== null && fresh !== '1')) {
        throw new HttpError(400, 'GitHub status accepts only fresh=1.');
      }
      return { fresh: fresh === '1', verify };
    }),
    'POST /api/settings/github': page(github.change, async call => ({
      ...noQuery(call, 'GitHub actions do not accept query parameters.'), body: await readJson(call.req, 1024),
    })),
  };
}

/** Without `update` (a station that runs outside a host package) there is no version to update to and no update. */
export function updatePages(update?: HostUpdate): PageBindings {
  const input = (call: PageCall) => noQuery(call, '查询参数无效。');
  return {
    'GET /api/host/update/candidate': page(async () => await update?.candidate() ?? null, input),
    'GET /api/host/update': page(() => update?.progress() ?? null, input),
    'POST /api/host/update': page(async () => {
      if (!update) throw new HttpError(409, '没有可更新的版本，请刷新页面。');
      await update.start();
      return { ok: true };
    }, input),
  };
}

export function host(pf: Pf, cwd: string, scope: WorkspaceScope, state: string, github: ReturnType<typeof createGitHub>,
  health: ReturnType<typeof createHostHealth>, sources: DebugSources, sampler: ReturnType<typeof startResourceSampler>,
  team: TeamPorts, update?: HostUpdate, roots?: { proc: string; cgroup: string }): PageBindings {
  const check = (call: PageCall) => noQuery(call, 'The health check route does not accept query parameters.');
  const limits = { max: maxStreams, heartbeatMs, maxQueuedBytes: maxBufferedBytes, maxTerminals: maxWorkspaceShells };
  return {
    ...teamPages(pf, scope, team), ...alertPages(pf, cwd), ...feedbackPages(cwd, scope, feedbackOps(pf, cwd)),
    // The managed include files live in the host's own config directory, never the account's ~/.config/polyforge.
    ...identityPages(createGitIdentity({ configDir: join(state, 'config') })), ...githubPages(github), ...updatePages(update),
    'GET /api/workstation/debug': page(debug, ({ url, token }) => ({ query: url.searchParams, sources, token, limits })),
    'GET /api/workstation/resources': page(resources, ({ url }) => ({ query: url.searchParams, history: sampler.history, roots })),
    'GET /api/host/health': page(health.read, check),
    'POST /api/host/health': page(health.change, async call => {
      const input = check(call);
      if (call.req.headers.origin !== call.origin.origin) throw new HttpError(403, 'Workstation Origin required.');
      return { ...input, body: await readJson(call.req, 256) };
    }),
  };
}
