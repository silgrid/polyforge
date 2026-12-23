import { trimSpace } from '../request.ts';
import type { ChangeScope, WaitingEntry } from '../../../contract/index.ts';

/** A lane's `fits` as the check reads it (pf-core workflow LaneFits). */
export interface FitsSpec {
  confPaths: string;
  paths: string[] | null;
  maxFiles: number | bigint;
}

/** A glob over repository-relative paths: ** crosses directories, * and ? do not. */
function globRe(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

/** Whether path lies inside a declared path (the path itself, or anything under it). */
function under(path: string, declared: string): boolean {
  const d = declared.replace(/\/+$/, '');
  return path === d || path.startsWith(d + '/');
}

/**
 * LaneFitProblems: why the expected change does not fit a lane's fits ([] = it fits). confPaths answers a repository's
 * paths declared under the conf key (null = the repository is not here to read: it is not judged).
 */
export function laneFitProblems(fits: FitsSpec | null, r: Pick<ChangeScope, 'paths' | 'files'>, confPaths: (repo: string, key: string) => string[] | null): string[] {
  if (fits === null) return [];
  const out: string[] = [];
  const most = Number(fits.maxFiles);
  if (most > 0 && r.files > most) out.push(`改动 ${r.files} 个文件，超过车道的上限 ${most}`);
  for (const p of r.paths) {
    if (fits.paths !== null && fits.paths.length > 0 && !fits.paths.some((g) => globRe(g).test(p.path))) {
      out.push(`${p.repo}:${p.path} 不在车道声明的路径（${fits.paths.join('、')}）里`);
      continue;
    }
    if (fits.confPaths !== '') {
      const declared = confPaths(p.repo, fits.confPaths);
      if (declared === null) continue;
      if (!declared.some((d) => under(p.path, d))) out.push(`${p.repo}:${p.path} 不在仓库 ${p.repo} 用 ${fits.confPaths} 声明的路径里`);
    }
  }
  return out;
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
