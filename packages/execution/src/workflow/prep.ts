import { trimSpace } from '@polyforge/contract/host';
import type { LaneHeader } from '@polyforge/contract';
import type { ChangeScope } from '../../../contract/index.ts';

/** The declared path itself, or anything under it. */
function under(path: string, declared: string): boolean {
  const d = declared.replace(/\/+$/, '');
  return path === d || path.startsWith(d + '/');
}

/** [] = it fits. confPaths answers null when the repository is not here to read: it is not judged. */
export function laneFitProblems(fits: LaneHeader['fits'], paths: ChangeScope['paths'], confPaths: (repo: string, key: string) => string[] | null): string[] {
  if (!fits) return [];
  const key = fits.conf_paths;
  return paths.filter(p => confPaths(p.repo, key)?.some(d => under(p.path, d)) === false)
    .map(p => `${p.repo}:${p.path} 不在仓库 ${p.repo} 用 ${key} 声明的路径里`);
}

/** One value per line; comments and blanks are skipped. */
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

export function isReplanBlock(reason: string | null | undefined): boolean {
  return (reason ?? '').startsWith(ReplanReasonPrefix);
}
