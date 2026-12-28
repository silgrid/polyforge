import { MaxTaskBlobBytes } from './layout.ts';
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
  git: GitFn;
  gitTimedCtx: GitTimedFn;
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
