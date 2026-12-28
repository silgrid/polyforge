// `pf step env deploy <env>`, for step agents only. The work item is the one the caller's step token names, and it deploys
// at each capsule clone's HEAD (a repository the capsule does not hold: its default branch). The step gets the outcome and
// the redacted tail, never a variable's or a credential's value, an address or a host path. A production environment is
// refused; a shared one runs under the project's AIHub lease.

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type GoRawJSON } from '@polyforge/kernel';
import { ERROR_CODES, compact } from '@polyforge/contract/host';
import { command, env as gitEnv } from '../taskrepo/index.ts';
import type { EngineResponse } from '@polyforge/contract/host';
import { answerError, answerJSON } from '@polyforge/contract/host';
import { stepArgs } from '../request.ts';
import type { StepCall } from './stepcall.ts';

/** By repository name. */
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

export async function envVerb(sc: StepCall, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const deploy = sc.cell.envDeploy ?? null;
  if (deploy === null) return answerError(ERROR_CODES.ErrDaemonInternal, 'env deploy: this station has no environment deploys bound');
  const env = (stepArgs(raw, { env: 'string' }) as { env?: string }).env?.trim() ?? '';
  if (env === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'env deploy: the environment is required: pf step env deploy <env>');
  const ans = await deploy({ wi: sc.j.wi, env, commits: await capsuleCommits(sc.j.capsuleDir) });
  const { env: name, kind, repo, commit, result, step, exit, detail, log_tail, evidence } = ans;
  return answerJSON(200, compact(JSON.stringify({ env: name, kind, repo, commit, result, step, exit, detail, log_tail, evidence })));
}
