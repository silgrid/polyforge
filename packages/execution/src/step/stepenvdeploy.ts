// stepenvdeploy.ts — `pf step env deploy <env>`'s station side, the env.deploy verb of POST /step/call: the station
// deploys a declared environment at the calling work item's commits (each capsule clone's HEAD; a repository the
// capsule does not hold deploys its default branch's head) and records the outcome on that work item (attrs
// env_deploy). The work item is the one the caller's step token names, never anything the request says.
//
// Reach: step agents only (a step token; the route refuses the user face). The step names an environment and gets
// the outcome and the redacted tail of its output — never a variable's or a credential's value, an address or a host
// path: the values stay in this host's files and reach only the deploy's own processes. A production environment is
// refused; a shared one runs under the project's AIHub lease of kind env.

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type GoRawJSON } from '../../../kernel/src/index.ts';
import { ERROR_CODES, compact } from '@polyforge/contract/host';
import { command, env as gitEnv } from '../taskrepo/index.ts';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { answerError, answerJSON } from '@polyforge/contract/host';
import { stepInput } from '../request.ts';
import type { StepCall } from './stepcall.ts';

/** The step verb. */
export const VerbEnvDeploy = 'env.deploy';


/** The HEAD of every clone under the capsule's repos/, by repository name. */
export async function capsuleCommits(capsuleDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const root = join(capsuleDir, 'repos');
  const names = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const e of names) {
    if (!e.isDirectory()) continue;
    const r = await command(AbortSignal.timeout(30_000), gitEnv(null), join(root, e.name), 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}').run();
    const sha = r.err ? '' : r.stdout.trim();
    if (sha !== '') out[e.name] = sha;
  }
  return out;
}

/** envVerb serves env.<sub>. */
export async function envVerb(sc: StepCall, sub: string, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  if (sub !== 'deploy') return answerError(ERROR_CODES.ErrDaemonBadInput, `no pf step verb env.${sub} (the env verb: env.deploy)`);
  const deploy = sc.cell.envDeploy ?? null;
  if (deploy === null) return answerError(ERROR_CODES.ErrDaemonInternal, 'env deploy: this station has no environment deploys bound');
  const env = (stepInput(raw, ['env']).env ?? '').trim();
  if (env === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'env deploy: the environment is required: pf step env deploy <env>');
  const ans = await deploy({ wi: sc.j.wi, env, commits: await capsuleCommits(sc.j.capsuleDir) });
  const { env: name, kind, repo, commit, result, step, exit, detail, log_tail, evidence } = ans;
  return answerJSON(200, compact(JSON.stringify({ env: name, kind, repo, commit, result, step, exit, detail, log_tail, evidence })));
}
