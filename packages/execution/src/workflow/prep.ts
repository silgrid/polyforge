import { trimSpace } from '../request.ts';
import type { LaneHeader } from '@polyforge/contract';
import type { ChangeScope, WaitingEntry } from '../../../contract/index.ts';

/** Whether path lies inside a declared path (the path itself, or anything under it). */
function under(path: string, declared: string): boolean {
  const d = declared.replace(/\/+$/, '');
  return path === d || path.startsWith(d + '/');
}

/**
 * LaneFitProblems: why the expected change does not fit a lane's fits ([] = it fits). confPaths answers a repository's
 * paths declared under the conf key (null = the repository is not here to read: it is not judged).
 */
export function laneFitProblems(fits: LaneHeader['fits'], paths: ChangeScope['paths'], confPaths: (repo: string, key: string) => string[] | null): string[] {
  if (!fits) return [];
  const key = fits.conf_paths;
  return paths.filter(p => confPaths(p.repo, key)?.some(d => under(p.path, d)) === false)
    .map(p => `${p.repo}:${p.path} 不在仓库 ${p.repo} 用 ${key} 声明的路径里`);
}

/** ConfDeclared: the values a verify-scope conf text declares under key (one per line; comments and blanks skipped). */
export function confDeclared(conf: string, key: string): string[] {
  const out: string[] = [];
  for (const line of conf.split('\n')) {
    const t = trimSpace(line);
    if (t === '' || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0 || trimSpace(t.slice(0, eq)) !== key) continue;
    const v = trimSpace(t.slice(eq + 1));
    if (v !== '') out.push(v);
  }
  return out;
}

/** Every replan block's reason opens with it: the runtime closes such a blocked workflow to draft, not parked. */
export const ReplanReasonPrefix = 'replan: ';

/** Whether a blocked workflow's reason is a replan. */
export function isReplanBlock(reason: string | null | undefined): boolean {
  return (reason ?? '').startsWith(ReplanReasonPrefix);
}

/** A dependency edge's blocker that has failed or was canceled and cannot finish: the downstream needs a person. */
export function deadPredecessors(waiting: readonly WaitingEntry[] | null | undefined): WaitingEntry[] {
  return (waiting ?? []).filter((w) => (w.via ?? '') === '' && (w.status === 'failed' || w.status === 'canceled'));
}
