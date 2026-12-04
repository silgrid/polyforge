// The gitops module's test seams (polyforge#286 dev.29 D3b): Go's package
// vars the tests replace (git, gitTimedCtx, carrierHealCut, the lane
// timeouts and the WIP caps). Not part of the frozen surface (F10); the
// module reads them at call time.

import { MaxTaskBlobBytes } from '@polyforge/pf-core/capsule';
import { runGit, runGitCtx, type GitResult } from './exec.ts';

export type GitFn = (env: readonly string[] | null, dir: string, ...args: string[]) => Promise<GitResult>;
export type GitTimedFn = (
  signal: AbortSignal | null,
  timeoutMs: number,
  env: readonly string[] | null,
  dir: string,
  ...args: string[]
) => Promise<GitResult>;

export const seams: {
  /** git runs git once with the given environment (null = inherit) and dir */
  git: GitFn;
  /** gitTimedCtx is git bounded by timeoutMs (0 = none) and signal, killing the process group */
  gitTimedCtx: GitTimedFn;
  /** runs between cutting a borrowed store and the connectivity check */
  carrierHealCut: ((dir: string) => void | Promise<void>) | null;
  carrierCheckTimeoutMs: number;
  carrierPushTimeoutMs: number;
  chainRemoteTimeoutMs: number;
  wipTotalCap: number;
  wipBlobCap: number;
} = {
  git: (env, dir, ...args) => runGit(0, env, dir, ...args),
  gitTimedCtx: (signal, timeoutMs, env, dir, ...args) => runGitCtx(signal, timeoutMs, env, dir, ...args),
  carrierHealCut: null,
  carrierCheckTimeoutMs: 60_000,
  carrierPushTimeoutMs: 600_000,
  chainRemoteTimeoutMs: 600_000,
  wipTotalCap: MaxTaskBlobBytes,
  wipBlobCap: MaxTaskBlobBytes,
};
