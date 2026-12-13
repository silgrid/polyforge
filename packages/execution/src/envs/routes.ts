// routes.ts — the Cell's environment routes behind `pf ops envs`: GET /ops/envs (the declared environments and which
// of their values this host holds), GET /ops/envs/show, POST /ops/envs/set (a variable), POST /ops/envs/credential (a
// credential) and POST /ops/envs/deploy (one deploy, answered when it ended).
//
// These rows are user-only. Answers report presence, never a credential's value.

import { socket } from '@polyforge/contract';
import { bindSocket } from '@polyforge/contract/host';
import { ERROR_CODES, go, type GoType } from '../../../contract/index.ts';
import { decodeBody } from '../../../pf-station/src/jobs/body.ts';
import { answerError, answerErrorOf, answerJSON, type Route, type RouteHandler, type RouteRequest } from '@polyforge/contract/host';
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

function query(req: RouteRequest, key: string): string {
  return new URLSearchParams(req.rawQuery).get(key) ?? '';
}

const json = (v: unknown): string => JSON.stringify(v);

function listRoute(deps: EnvsRoutesDeps): RouteHandler {
  return async (req) => {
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
  bindSocket<EnvsRoutesDeps>(socket.getOpsEnvs, 'cell', listRoute),
  bindSocket<EnvsRoutesDeps>(socket.getOpsEnvsShow, 'cell', showRoute),
  bindSocket<EnvsRoutesDeps>(socket.postOpsEnvsSet, 'cell', (d: EnvsRoutesDeps) => valueRoute(d, 'vars')),
  bindSocket<EnvsRoutesDeps>(socket.postOpsEnvsCredential, 'cell', (d: EnvsRoutesDeps) => valueRoute(d, 'credentials')),
  bindSocket<EnvsRoutesDeps>(socket.postOpsEnvsDeploy, 'cell', deployRoute),
]);
