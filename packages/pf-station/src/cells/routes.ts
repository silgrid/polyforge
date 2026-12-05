// routes.ts — the Cell face's route handlers (polyforge#286 dev.29 E5). Go: cells.go profilesRoute, proxyRoute;
// lifecycle.go addProfileRoute, verifyKeyRoute, configReloadRoute; routes.go configReloadRoute, configCheckRoute
// (dev.30 ROUTES: the Host's and the Cell's POST /config/reload are one Host row).
//
// Reach (project rule: every entry states whether a step agent reaches it):
//   - Host GET /profiles, POST /profiles, POST /profiles/{profile}/verify-key, POST /config/reload and
//     ANY /aihub/{path...}: the user face only — E0's guard refuses a step or task token DAEMON-403 before the
//     handler (userOnly rows; /aihub adds "agents hold no AIHub access");
//   - Cell POST /config/check: a write — the guard refuses a step or task token DAEMON-403.
// No handler hands an agent the Cell's AIHub key: verify-key takes a key in and never echoes it; the proxy forwards
// on the Cell's own client inside the station.

import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import { DefaultProfile } from '@polyforge/pf-core/config';
import * as gostd from '@polyforge/pf-core/gostd';
import { ERROR_CODES, cli, decode, go, marshal, type GoType } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import { answerJSON, type RouteHandler, type RouteRequest } from '../routes/index.ts';
import type { CellsDeps } from './index.ts';
import { applyProfile, verifyCellKey } from './lifecycle.ts';
import { profilesResponse } from './profiles.ts';
import { serveProxy, sessionWriterStamp } from './proxy.ts';
import { checkMappingProposal, reloadConfig } from './reload.ts';

/** Go decodeBody's read bound (io.LimitReader 8 MiB). */
const DecodeLimit = 8 << 20;

/** Go decodeBody: an empty (all-space) body decodes to nothing (null); a refusal is PfError DAEMON-400 "body: …". */
function decodeBody<T>(t: GoType<T>, body: Uint8Array): T | null {
  const text = gostd.decodeGoString(body.length > DecodeLimit ? body.subarray(0, DecodeLimit) : body);
  if (gostd.trimSpace(text) === '') return null;
  try {
    return decode(t, text);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'body: ' + (err as Error).message);
  }
}

const profileBody: GoType<{ profile?: string }> = go.struct('daemon.addProfileBody', () => [go.field('profile', go.string)]);
const apiKeyBody: GoType<{ api_key?: string }> = go.struct('daemon.verifyKeyBody', () => [go.field('api_key', go.string)]);
const mappingEntry: GoType<{ workspace?: string; projects?: string[] | null }> = go.struct('cli.ConfigMappingEntry', () => [
  go.field('workspace', go.string),
  go.field('projects', go.slice(go.string)),
]);
const checkBody: GoType<{ mapping?: { workspace?: string; projects?: string[] | null }[] | null }> = go.struct('daemon.configCheckBody', () => [
  go.field('mapping', go.slice(mappingEntry)),
]);

/** Go writeJSON(200, v). */
function ok<T>(t: GoType<T>, v: T): EngineResponse {
  return answerJSON(200, marshal(t, v));
}

/** The profile the user face names ("" = the default Cell). */
function namedProfile(req: RouteRequest): string {
  return req.identity.kind === 'user' ? req.identity.profile : req.identity.claims.cell;
}

/** Host GET /profiles. */
export function profilesRoute(deps: CellsDeps): RouteHandler {
  return async () => ok(cli.ProfilesResponse, profilesResponse(deps.registry));
}

/** Host POST /profiles {"profile"}: add or repair a Cell from its file. */
export function addProfileRoute(deps: CellsDeps): RouteHandler {
  return async (req) => {
    const body = decodeBody(profileBody, req.body);
    return ok(cli.ConfigReloadResponse, await applyProfile(deps.registry, body?.profile ?? ''));
  };
}

/** Host POST /profiles/{profile}/verify-key {"api_key"}: the key rides the body in and is never echoed. */
export function verifyKeyRoute(deps: CellsDeps): RouteHandler {
  return async (req) => {
    const body = decodeBody(apiKeyBody, req.body);
    return ok(cli.KeyVerifyResponse, await verifyCellKey(deps.registry, req.params['profile'] ?? '', body?.api_key ?? ''));
  };
}

/**
 * Host POST /config/reload: a named profile is the Host's to apply (it may add or repair the Cell from its file);
 * default (or none) is the default Cell's own reload (DAEMON-404 when it has no live runtime).
 */
export function configReloadRoute(deps: CellsDeps): RouteHandler {
  return async (req) => {
    const p = namedProfile(req);
    if (p === '' || p === DefaultProfile) return ok(cli.ConfigReloadResponse, await reloadConfig(deps.registry.coreOf(deps.registry.resolve(DefaultProfile))));
    return ok(cli.ConfigReloadResponse, await applyProfile(deps.registry, p));
  };
}

/** Host ANY /aihub/{path...}. */
export function proxyRoute(deps: CellsDeps): RouteHandler {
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
      deps.stampSessionWriter === undefined ? sessionWriterStamp : deps.stampSessionWriter,
    );
  };
}

/** Cell POST /config/check {"mapping": [{workspace, projects}]}. */
export function configCheckRoute(deps: CellsDeps): RouteHandler {
  return async (req) => {
    const body = decodeBody(checkBody, req.body);
    const entries = (body?.mapping ?? []).map((e) => ({ workspace: e.workspace ?? '', projects: e.projects ?? null }));
    checkMappingProposal(deps.registry.coreOf(req.cell!), entries);
    return ok(cli.ConfigCheckResponse, { ok: true });
  };
}
