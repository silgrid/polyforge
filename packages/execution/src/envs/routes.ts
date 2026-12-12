// routes.ts — the Cell's environment routes behind `pf ops envs`: GET /ops/envs (the declared environments and which
// of their values this host holds), GET /ops/envs/show, POST /ops/envs/set (a variable), POST /ops/envs/credential (a
// credential) and POST /ops/envs/deploy (one deploy, answered when it ended).
//
// Reach: the user face only — the POST rows are refused to a step or task token by the guard (DAEMON-403) before
// these handlers, and the GET rows refuse one here: setting a value, deploying a commit and even reading which values
// are set are an operator's acts. An answer never carries a credential's value; the list shows only whether it is set.

import { ERROR_CODES, go, type GoType } from '../../../contract/index.ts';
import { decodeBody } from '../../../pf-station/src/jobs/body.ts';
import { answerError, answerErrorOf, answerJSON, type Route, type RouteHandler, type RouteRequest } from '../../../../apps/station/src/routes/index.ts';
import { deployEnv, listEnvs, projectOf, showEnv, type EnvsContext } from './deploy.ts';
import { checkTarget, setHostValue } from './hostconfig.ts';

/** What the routes reach of the routed Cell. */
export interface EnvsRoutesDeps {
  context(cell: unknown): EnvsContext;
}

const ValueBody: GoType<{ project?: string; env?: string; name?: string; value?: string }> = go.struct('', () => [
  go.field('project', go.string), go.field('env', go.string), go.field('name', go.string), go.field('value', go.string),
]);
const DeployBody: GoType<{ project?: string; env?: string; commit?: string; wi?: string }> = go.struct('', () => [
  go.field('project', go.string), go.field('env', go.string), go.field('commit', go.string), go.field('wi', go.string),
]);

function agentRefused(req: RouteRequest): string {
  return req.identity.kind === 'user' ? '' : `${req.method} ${req.path} refused: an agent neither reads nor drives this host's environments; only a human session may`;
}

function query(req: RouteRequest, key: string): string {
  return new URLSearchParams(req.rawQuery).get(key) ?? '';
}

const json = (v: unknown): string => JSON.stringify(v);

function listRoute(deps: EnvsRoutesDeps): RouteHandler {
  return async (req) => {
    const why = agentRefused(req);
    if (why !== '') return answerError(ERROR_CODES.ErrDaemonForbidden, why);
    try {
      const c = deps.context(req.hub);
      const project = projectOf(c, query(req, 'project'));
      return answerJSON(200, json({ project, envs: await listEnvs(c, project) }));
    } catch (err) {
      return answerErrorOf(err);
    }
  };
}

function showRoute(deps: EnvsRoutesDeps): RouteHandler {
  return async (req) => {
    const why = agentRefused(req);
    if (why !== '') return answerError(ERROR_CODES.ErrDaemonForbidden, why);
    try {
      const c = deps.context(req.hub);
      const project = projectOf(c, query(req, 'project'));
      return answerJSON(200, json({ project, env: await showEnv(c, project, query(req, 'env')) }));
    } catch (err) {
      return answerErrorOf(err);
    }
  };
}

function valueRoute(deps: EnvsRoutesDeps, kind: 'vars' | 'credentials'): RouteHandler {
  return async (req) => {
    try {
      const body = decodeBody(ValueBody, req.body);
      const c = deps.context(req.hub);
      const project = projectOf(c, body.project ?? '');
      const env = body.env ?? '';
      const name = body.name ?? '';
      checkTarget(project, env);
      await setHostValue(c.configDir, project, env, kind, name, body.value ?? '');
      const what = kind === 'vars' ? 'variable' : 'credential';
      return answerJSON(200, json({ project, env, name, kind, detail: `${what} ${name} of ${project}/${env} ${body.value ? 'set' : 'removed'} on this host` }));
    } catch (err) {
      return answerErrorOf(err);
    }
  };
}

function deployRoute(deps: EnvsRoutesDeps): RouteHandler {
  return async (req) => {
    try {
      const body = decodeBody(DeployBody, req.body);
      const ans = await deployEnv(deps.context(req.hub), { project: body.project ?? '', env: body.env ?? '', commit: body.commit ?? '', wi: body.wi ?? '' });
      return answerJSON(200, json(ans));
    } catch (err) {
      return answerErrorOf(err);
    }
  };
}

export const ENVS_ROUTES: readonly Route<EnvsRoutesDeps>[] = Object.freeze([
  { scope: 'cell', method: 'GET', path: '/ops/envs', handler: listRoute },
  { scope: 'cell', method: 'GET', path: '/ops/envs/show', handler: showRoute },
  { scope: 'cell', method: 'POST', path: '/ops/envs/set', handler: (d: EnvsRoutesDeps) => valueRoute(d, 'vars') },
  { scope: 'cell', method: 'POST', path: '/ops/envs/credential', handler: (d: EnvsRoutesDeps) => valueRoute(d, 'credentials') },
  { scope: 'cell', method: 'POST', path: '/ops/envs/deploy', handler: deployRoute },
]);
