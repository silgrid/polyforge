// No step or task token reaches these routes; only the proxy also serves ticket butlers. The Cell lifecycle is the
// owner's: an agent never moves a Cell to another AIHub address. No handler answers a Cell's AIHub key: verify-key
// never echoes the key it takes, and the proxy forwards on the Cell's own client inside the station.

import type { EngineResponse } from '@polyforge/contract/host';
import { DefaultProfile } from '@polyforge/settings';
import { cli, go, marshal, decode, ERROR_CODES, trimSpace, type GoType } from '@polyforge/contract/host';
import { PfError, errorText } from '@polyforge/kernel';
import { answerJSON, type RouteHandler, type RouteRequest } from '@polyforge/contract/host';
import type { HubsDeps } from './index.ts';
import { applyProfile, prepareHubServer, verifyHubKey } from './lifecycle.ts';
import { profilesResponse } from './profiles.ts';
import { serveProxy } from './proxy.ts';
import { checkMappingProposal, reloadConfig } from './reload.ts';

function decodeBody<T>(type: GoType<T>, body: Uint8Array): T {
  const text = Buffer.from(body.subarray(0, 8 << 20)).toString();
  try {
    return decode(type, trimSpace(text) === '' ? '{}' : text) ?? {} as T;
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, `body: ${errorText(err)}`);
  }
}

const profileBody: GoType<{ profile?: string }> = go.struct('daemon.addProfileBody', () => [go.field('profile', go.string)]);
const apiKeyBody: GoType<{ api_key?: string }> = go.struct('daemon.verifyKeyBody', () => [go.field('api_key', go.string)]);
const serverBody: GoType<{ server?: string }> = go.struct('daemon.prepareServerBody', () => [go.field('server', go.string)]);
const serverAnswer: GoType<{ profile: string; server: string; user: string }> = go.struct('daemon.prepareServerResponse', () => [
  go.field('profile', go.string),
  go.field('server', go.string),
  go.field('user', go.string),
]);
const mappingEntry: GoType<{ workspace?: string; projects?: string[] | null }> = go.struct('cli.ConfigMappingEntry', () => [
  go.field('workspace', go.string),
  go.field('projects', go.slice(go.string)),
]);
const checkBody: GoType<{ mapping?: { workspace?: string; projects?: string[] | null }[] | null }> = go.struct('daemon.configCheckBody', () => [
  go.field('mapping', go.slice(mappingEntry)),
]);

function ok<T>(t: GoType<T>, v: T): EngineResponse {
  return answerJSON(200, marshal(t, v));
}

/** "" = the default Cell. */
function namedProfile(req: RouteRequest): string {
  return req.identity.kind === 'user' ? req.identity.profile : req.identity.claims.cell;
}

export function profilesRoute(deps: HubsDeps): RouteHandler {
  return async () => ok(cli.ProfilesResponse, profilesResponse(deps.registry));
}

/** Adds or repairs a Cell from its file. */
export function addProfileRoute(deps: HubsDeps): RouteHandler {
  return async (req) => {
    const body = decodeBody(profileBody, req.body);
    return ok(cli.ConfigReloadResponse, await applyProfile(deps.registry, body.profile ?? ''));
  };
}

/** The key comes in the body and is never echoed. */
export function verifyKeyRoute(deps: HubsDeps): RouteHandler {
  return async (req) => {
    const body = decodeBody(apiKeyBody, req.body);
    return ok(cli.KeyVerifyResponse, await verifyHubKey(deps.registry, req.params['profile'] ?? '', body.api_key ?? ''));
  };
}

/** Checks and registers the address before the file is written. */
export function prepareServerRoute(deps: HubsDeps): RouteHandler {
  return async (req) => {
    const body = decodeBody(serverBody, req.body);
    return ok(serverAnswer, await prepareHubServer(deps.registry, req.params['profile'] ?? '', body.server ?? ''));
  };
}

/**
 * A named profile may add or repair the Cell from its file; default (or none) reloads the default Cell and is
 * DAEMON-404 when it has no live runtime.
 */
export function configReloadRoute(deps: HubsDeps): RouteHandler {
  return async (req) => {
    const p = namedProfile(req);
    if (p === '' || p === DefaultProfile) return ok(cli.ConfigReloadResponse, await reloadConfig(deps.registry.coreOf(deps.registry.resolve(DefaultProfile))));
    return ok(cli.ConfigReloadResponse, await applyProfile(deps.registry, p));
  };
}

export function proxyRoute(deps: HubsDeps): RouteHandler {
  return async (req) => {
    const named = namedProfile(req);
    const profile = named === '' ? DefaultProfile : named;
    const core = deps.registry.coreOf(deps.registry.resolve(profile));
    return serveProxy(
      core,
      {
        method: req.method,
        escapedPath: req.path.startsWith('/aihub') ? req.path.slice('/aihub'.length) : req.path,
        path: '/' + (req.params['path'] ?? ''),
        rawQuery: req.rawQuery,
        contentType: req.headers['content-type'] ?? '',
        body: req.body,
        signal: req.signal,
      },
      profile,
      deps.stampSessionWriter,
    );
  };
}

/** Body: {"mapping": [{workspace, projects}]}. */
export function configCheckRoute(deps: HubsDeps): RouteHandler {
  return async (req) => {
    const body = decodeBody(checkBody, req.body);
    const entries = (body.mapping ?? []).map((e) => ({ workspace: e.workspace ?? '', projects: e.projects ?? null }));
    checkMappingProposal(deps.registry.coreOf(req.hub!), entries);
    return ok(cli.ConfigCheckResponse, { ok: true });
  };
}
